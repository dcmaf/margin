"""Image generation: storage, validation matrix, styles, providers."""
import base64
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import requests
from fastapi.testclient import TestClient

from api.services.file_storage import FileStorageService, _migrate_image_endpoints
from api.services import image_providers as ip

PNG = bytes.fromhex("89504e470d0a1a0a") + b"\x00" * 64

COMFY_WF = {
    "4": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "model.safetensors"}},
    "6": {"class_type": "CLIPTextEncode", "inputs": {"text": "old prompt", "clip": ["4", 1]}},
    "7": {"class_type": "CLIPTextEncode", "inputs": {"text": "negative", "clip": ["4", 1]}},
    "9": {"class_type": "SaveImage", "inputs": {"filename_prefix": "out"}},
}

COMFY_WF_EDIT = {
    **COMFY_WF,
    "13": {"class_type": "SamplerCustom",
           "inputs": {"noise_seed": 0, "cfg": 1, "add_noise": True,
                      "steps": 2.5, "model": ["20", 0]}},
    "30": {"class_type": "LoadImage", "inputs": {"image": "old.png", "upload": "image"}},
}

EDIT_IMAGE_MAP = {"nodeId": "30", "input": "image"}
EDIT_SEED_MAP = {"nodeId": "13", "input": "noise_seed"}
PROMPT_MAP = {"nodeId": "6", "input": "text"}


def _entry(provider, base_url="", api_key="", model=""):
    return {
        "image_endpoints": {
            "test": {"provider": provider, "base_url": base_url, "api_key": api_key, "model": model}
        },
        "active_image_endpoint": "test",
    }


def _text_settings(**over):
    s = {
        **_entry("comfyui", base_url="http://127.0.0.1:8188"),
        "image_comfy_text_workflow": COMFY_WF,
        "image_comfy_text_prompt_map": dict(PROMPT_MAP),
    }
    s.update(over)
    return s


def _edit_settings(**over):
    s = {
        "image_comfy_edit_workflow": COMFY_WF_EDIT,
        "image_comfy_edit_prompt_map": dict(PROMPT_MAP),
        "image_comfy_edit_image_map": dict(EDIT_IMAGE_MAP),
    }
    s.update(over)
    return s


def _storage():
    tmp = tempfile.mkdtemp()
    svc = FileStorageService(base_dir=tmp)
    svc.workspace_dir = Path(tmp)
    svc.outputs_dir = Path(tmp) / "outputs"
    return svc


class TestGeneratedStorage(unittest.TestCase):
    def test_opaque_names_in_generated_dir(self):
        svc = _storage()
        r = svc.save_generated_bytes(PNG, "image/png")
        self.assertTrue(r["path"].startswith("assets/generated/"))
        self.assertRegex(r["path"], r"^assets/generated/[0-9a-f]{32}\.png$")
        full, mime = svc.read_media(r["path"])
        self.assertTrue(full.exists())
        self.assertEqual(mime, "image/png")

    def test_never_overwrites(self):
        svc = _storage()
        paths = {svc.save_generated_bytes(PNG)["path"] for _ in range(5)}
        self.assertEqual(len(paths), 5)

    def test_invalid_bytes_rejected(self):
        svc = _storage()
        with self.assertRaises(ValueError):
            svc.save_generated_bytes(b"not an image")

    def test_generated_served_through_media_boundary(self):
        svc = _storage()
        r = svc.save_generated_bytes(PNG)
        full, _ = svc.read_media(r["path"])
        self.assertTrue(full.exists())
        with self.assertRaises((ValueError, FileNotFoundError)):
            svc.read_media("../settings.json")


class TestStyles(unittest.TestCase):
    def test_default_none_when_unset(self):
        self.assertIsNone(ip.resolve_style_prompt(None, {}))

    def test_builtin_case_insensitive(self):
        self.assertIsNotNone(ip.resolve_style_prompt("cinematic", {}))

    def test_custom_style_resolves(self):
        s = {"image_custom_styles": [{"name": "Fantasy", "prompt": "dragons"}]}
        self.assertEqual(ip.resolve_style_prompt("fantasy", s), "dragons")

    def test_unknown_style_raises(self):
        with self.assertRaises(ValueError):
            ip.resolve_style_prompt("Nope", {})

    def test_compose_appends_style(self):
        self.assertEqual(ip.compose_final_prompt("cabin", None), "cabin")
        self.assertIn("Style:", ip.compose_final_prompt("cabin", "moody"))

    def test_builtin_override_resolves(self):
        s = {"image_style_overrides": {"Cinematic": "my noir"}}
        self.assertEqual(ip.resolve_style_prompt("Cinematic", s), "my noir")
        self.assertEqual(ip.resolve_style_prompt("cinematic", s), "my noir")

    def test_none_override_is_ignored(self):
        # "None" must always mean no style, even with a hostile override.
        s = {"image_style_overrides": {"None": "evil"}}
        self.assertIsNone(ip.resolve_style_prompt("None", s))
        self.assertIsNone(ip.resolve_style_prompt(None, s))

    def test_custom_beats_builtin(self):
        s = {"image_custom_styles": [{"name": "Cinematic", "prompt": "custom wins"}]}
        self.assertEqual(ip.resolve_style_prompt("Cinematic", s), "custom wins")

    def test_list_styles_flags_overrides(self):
        styles = {s["name"]: s for s in ip.list_styles(
            {"image_style_overrides": {"Cinematic": "my noir"}})}
        self.assertTrue(styles["Cinematic"]["builtin"])
        self.assertTrue(styles["Cinematic"]["overridden"])
        self.assertEqual(styles["Cinematic"]["prompt"], "my noir")
        self.assertIn("cinematic", styles["Cinematic"]["default_prompt"].lower())
        self.assertFalse(styles["Illustration"]["overridden"])


class FakeProvider:
    def __init__(self, *a, **k):
        self.calls = []

    def generate(self, prompt, reference_bytes=None):
        self.calls.append((prompt, reference_bytes))
        return ip.GeneratedImage(data=PNG, mime_type="image/png")


def _client():
    from api.main import app

    return TestClient(app)


def _patched_post(client, svc, payload, provider=None):
    import api.routers.images as images_router

    provider = provider or FakeProvider()
    with patch.object(images_router, "storage", svc):
        with patch.object(images_router, "get_image_provider", return_value=provider):
            return client.post("/api/images/generate", json=payload)


class TestGenerateEndpoint(unittest.TestCase):
    def test_empty_prompt_no_reference_400(self):
        svc = _storage()
        c = _client()
        import api.routers.images as images_router

        with patch.object(images_router, "storage", svc):
            r = c.post("/api/images/generate", json={"prompt": ""})
        self.assertEqual(r.status_code, 400)

    def test_prompt_no_reference_success(self):
        svc = _storage()
        c = _client()
        r = _patched_post(c, svc, {"prompt": "a cabin"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["path"].startswith("assets/generated/"))

    def test_empty_prompt_with_reference_400(self):
        svc = _storage()
        ref = svc.save_generated_bytes(PNG)["path"]
        c = _client()
        import api.routers.images as images_router

        with patch.object(images_router, "storage", svc):
            r = c.post("/api/images/generate",
                       json={"prompt": "", "reference_path": ref})
        self.assertEqual(r.status_code, 400)

    def test_unknown_style_400(self):
        svc = _storage()
        c = _client()
        import api.routers.images as images_router

        with patch.object(images_router, "storage", svc):
            r = c.post("/api/images/generate",
                       json={"prompt": "x", "style_name": "Nope"})
        self.assertEqual(r.status_code, 400)
    def test_invalid_reference_400(self):
        svc = _storage()
        c = _client()
        import api.routers.images as images_router

        with patch.object(images_router, "storage", svc):
            r = c.post("/api/images/generate",
                       json={"prompt": "x", "reference_path": "../settings.json"})
            self.assertEqual(r.status_code, 400)
            r = c.post("/api/images/generate",
                       json={"prompt": "x", "reference_path": "assets/missing.png"})
            self.assertEqual(r.status_code, 400)

    def test_backend_never_touches_markdown(self):
        svc = _storage()
        c = _client()
        r = _patched_post(c, svc, {"prompt": "x"})
        body = r.json()
        self.assertIn("path", body)
        self.assertNotIn("markdown", body)


class TestGenerationTimeouts(unittest.TestCase):
    """Local providers (ComfyUI, OpenAI-compatible servers) can take minutes."""

    def test_defaults_and_aliases(self):
        self.assertEqual(ip.generation_timeout({"provider": "comfyui"}), 600)
        self.assertEqual(ip.generation_timeout({"provider": "lmstudio"}), 300)
        self.assertEqual(ip.generation_timeout({}), 300)  # openai-compatible default

    def test_configured_value_is_clamped(self):
        self.assertEqual(ip.generation_timeout({"provider": "comfyui", "timeout_seconds": 1200}), 1200)
        self.assertEqual(ip.generation_timeout({"provider": "comfyui", "timeout_seconds": 5}),
                         ip.MIN_GENERATION_TIMEOUT_S)
        self.assertEqual(ip.generation_timeout({"provider": "comfyui", "timeout_seconds": 99999}),
                         ip.MAX_GENERATION_TIMEOUT_S)
        for empty in (None, "", "abc", 0, -3):
            self.assertEqual(ip.generation_timeout({"provider": "comfyui", "timeout_seconds": empty}), 600)

    def test_factory_passes_entry_timeout(self):
        settings = _text_settings()
        entry = settings["image_endpoints"][settings["active_image_endpoint"]]
        entry["timeout_seconds"] = 900
        self.assertEqual(ip.get_image_provider(settings).timeout_s, 900)
        oa = ip.get_image_provider(_entry("openai-compatible", base_url="http://x", model="m"))
        self.assertEqual(oa.timeout_s, 300)

    def test_comfy_poll_honours_timeout(self):
        bundle = ip.ComfyUIBundle(workflow=dict(COMFY_WF), prompt_map=dict(PROMPT_MAP))
        p = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188", text=bundle, timeout_s=0)
        with patch("requests.post", return_value=_Resp({"prompt_id": "pid-1", "node_errors": {}})),                 patch("requests.get", side_effect=AssertionError("deadline already passed")):
            with self.assertRaisesRegex(ValueError, "timed out after 0 s"):
                p.generate("x")

    def test_openai_compatible_uses_read_timeout(self):
        import requests

        p = ip.OpenAICompatibleProvider(base_url="http://127.0.0.1:1234", api_key="", model="m", timeout_s=420)
        seen = {}

        def slow_post(url, **kw):
            seen["timeout"] = kw["timeout"]
            raise requests.ReadTimeout("slow")

        with patch("requests.post", side_effect=slow_post):
            with self.assertRaisesRegex(ValueError, "timed out after 420 s"):
                p.generate("x")
        self.assertEqual(seen["timeout"], (10, 420))

    def test_timeout_is_504_at_endpoint(self):
        class SlowProvider(FakeProvider):
            def generate(self, prompt, reference_bytes=None):
                raise ValueError("ComfyUI generation timed out after 600 s — it may still finish in ComfyUI.")

        r = _patched_post(_client(), _storage(), {"prompt": "a cabin"}, provider=SlowProvider())
        self.assertEqual(r.status_code, 504, r.text)
        self.assertIn("timed out after 600 s", r.json()["detail"])


class TestImageEndpointMigration(unittest.TestCase):
    def test_configured_singleton_becomes_entry(self):
        data = {
            "image_provider": "gemini",
            "image_base_url": "",
            "image_api_key": "k",
            "image_model": "m",
        }
        _migrate_image_endpoints(data)
        self.assertEqual(data["active_image_endpoint"], "gemini")
        self.assertEqual(data["image_endpoints"], {
            "gemini": {"provider": "gemini", "base_url": "", "api_key": "k", "model": "m"},
        })
        for k in ("image_provider", "image_base_url", "image_api_key", "image_model"):
            self.assertNotIn(k, data)

    def test_pristine_defaults_become_empty_list(self):
        data = {
            "image_provider": "openai-compatible",
            "image_base_url": "",
            "image_api_key": "",
            "image_model": "",
        }
        _migrate_image_endpoints(data)
        self.assertEqual(data["image_endpoints"], {})
        self.assertIsNone(data["active_image_endpoint"])

    def test_new_keys_win_and_legacy_stripped(self):
        data = {
            "image_endpoints": {"g": {"provider": "gemini", "base_url": "", "api_key": "k", "model": "m"}},
            "active_image_endpoint": "g",
            "image_provider": "stability",
            "image_api_key": "stale",
        }
        _migrate_image_endpoints(data)
        self.assertEqual(data["active_image_endpoint"], "g")
        self.assertNotIn("image_provider", data)
        self.assertNotIn("image_api_key", data)
        p = ip.get_image_provider(data)
        self.assertIsInstance(p, ip.GeminiProvider)


class TestProviders(unittest.TestCase):
    def test_unknown_provider_error(self):
        with self.assertRaises(ValueError):
            ip.get_image_provider(_entry("nope"))

    def test_no_entries_configured(self):
        with self.assertRaisesRegex(ValueError, "No image provider is configured"):
            ip.get_image_provider({"image_endpoints": {}, "active_image_endpoint": None})

    def test_no_entry_selected(self):
        with self.assertRaisesRegex(ValueError, "No image provider is selected"):
            ip.get_image_provider({
                "image_endpoints": {"a": {"provider": "gemini", "base_url": "", "api_key": "k", "model": "m"}},
                "active_image_endpoint": "missing",
            })

    def test_comfyui_unconfigured(self):
        with self.assertRaisesRegex(ValueError, "No ComfyUI workflow"):
            ip.get_image_provider(_entry("comfyui", base_url="http://127.0.0.1:8188"))

    def test_comfyui_dual_slots(self):
        p = ip.get_image_provider({**_text_settings(), **_edit_settings()})
        self.assertIsInstance(p, ip.ComfyUIProvider)
        self.assertIsNotNone(p.text)
        self.assertIsNotNone(p.edit)

    def test_comfyui_text_only_provider(self):
        p = ip.get_image_provider(_text_settings())
        self.assertIsNotNone(p.text)
        self.assertIsNone(p.edit)

    def test_comfyui_missing_slot_routing(self):
        text_only = ip.get_image_provider(_text_settings())
        with self.assertRaisesRegex(ValueError, "needs an edit workflow"):
            text_only.generate("x", PNG)
        edit_only = ip.get_image_provider({
            **_entry("comfyui", base_url="http://127.0.0.1:8188"),
            **_edit_settings(),
        })
        with self.assertRaisesRegex(ValueError, "needs a text-to-image workflow"):
            edit_only.generate("x")

    def test_openai_missing_config(self):
        p = ip.OpenAICompatibleProvider(base_url="", api_key="", model="")
        with self.assertRaises(ValueError):
            p.generate("x")

    def test_openai_decodes_b64(self):
        p = ip.OpenAICompatibleProvider(base_url="http://x", api_key="", model="m")
        img = p._decode_image_payload(
            {"data": [{"b64_json": base64.b64encode(PNG).decode()}]})
        self.assertEqual(img.data, PNG)

    def _capture(self, responder):
        calls = []

        def fake_post(url, **kw):
            calls.append((url, kw))
            return responder(url)
        return calls, patch("requests.post", side_effect=fake_post)

    def test_venice_edit_uses_its_own_route_unblurred(self):
        # Venice has no /v1/images/edits; it edits at /v1/image/edit (JSON,
        # base64 image) and answers with the image bytes, not JSON.
        p = ip.OpenAICompatibleProvider(base_url="https://api.venice.ai/api",
                                        api_key="k", model="qwen-image-2-1-turbo-edit")
        calls, patcher = self._capture(lambda url: _Resp(content=PNG, content_type="image/png"))
        with patcher:
            img = p.generate("make it night", reference_bytes=PNG)
        self.assertEqual((img.data, img.mime_type), (PNG, "image/png"))
        self.assertEqual([u for u, _ in calls], ["https://api.venice.ai/api/v1/image/edit"])
        body = calls[0][1]["json"]
        self.assertEqual(body["model"], "qwen-image-2-1-turbo-edit")
        self.assertEqual(body["prompt"], "make it night")
        self.assertEqual(base64.b64decode(body["image"]), PNG)
        self.assertIs(body["safe_mode"], False)

    def test_venice_generation_sets_moderation_low(self):
        p = ip.OpenAICompatibleProvider(base_url="https://api.venice.ai/api",
                                        api_key="k", model="lustify-v8")
        ok = {"data": [{"b64_json": base64.b64encode(PNG).decode()}]}
        calls, patcher = self._capture(lambda url: _Resp(ok, content_type="application/json"))
        with patcher:
            p.generate("x")
        self.assertEqual(calls[0][1]["json"]["moderation"], "low")

    def test_openai_gpt_image_sets_moderation_low_others_do_not(self):
        ok = {"data": [{"b64_json": base64.b64encode(PNG).decode()}]}
        cases = [("https://api.openai.com", "gpt-image-1", "low"),
                 ("https://api.openai.com", "dall-e-3", None),
                 ("http://127.0.0.1:1234", "gpt-image-1", None)]
        for base, model, expected in cases:
            p = ip.OpenAICompatibleProvider(base_url=base, api_key="k", model=model)
            calls, patcher = self._capture(lambda url: _Resp(ok, content_type="application/json"))
            with patcher:
                p.generate("x")
            self.assertEqual(calls[0][1]["json"].get("moderation"), expected, (base, model))

    def test_openai_gpt_image_is_not_sent_response_format(self):
        ok = {"data": [{"b64_json": base64.b64encode(PNG).decode()}]}
        cases = [("https://api.openai.com", "gpt-image-1", None),
                 ("https://api.openai.com", "dall-e-3", "b64_json"),
                 ("http://127.0.0.1:1234", "m", "b64_json")]
        for base, model, expected in cases:
            p = ip.OpenAICompatibleProvider(base_url=base, api_key="k", model=model)
            calls, patcher = self._capture(lambda url: _Resp(ok, content_type="application/json"))
            with patcher:
                p.generate("x")
            self.assertEqual(calls[0][1]["json"].get("response_format"), expected, (base, model))

    def test_unreachable_server_is_not_reported_as_slow(self):
        p = ip.OpenAICompatibleProvider(base_url="http://x", api_key="", model="m", timeout_s=300)
        with patch("requests.post", side_effect=requests.ConnectTimeout("no route")):
            with self.assertRaisesRegex(ValueError, "Could not reach the image provider"):
                p.generate("x")

    def test_edit_404_on_both_routes_returns_the_first_answer(self):
        p = ip.OpenAICompatibleProvider(base_url="http://x", api_key="", model="m")
        first = _Resp({"error": "no such model"}, ok=False, status=404, content_type="application/json")
        second = _Resp({"error": "no such route"}, ok=False, status=404, content_type="application/json")
        with patch("requests.post", side_effect=[first, second]):
            self.assertIs(p._post_edit("x", PNG), first)

    def test_unknown_server_edit_404_tries_venice_style_route(self):
        p = ip.OpenAICompatibleProvider(base_url="http://x", api_key="", model="m")

        def respond(url):
            if url.endswith("/v1/images/edits"):
                return _Resp({"error": "Not found"}, ok=False, status=404,
                             content_type="application/json")
            return _Resp(content=PNG, content_type="image/png")
        calls, patcher = self._capture(respond)
        with patcher:
            img = p.generate("x", reference_bytes=PNG)
        self.assertEqual(img.data, PNG)
        self.assertEqual([u for u, _ in calls], ["http://x/v1/images/edits", "http://x/v1/image/edit"])
        self.assertNotIn("moderation", calls[0][1]["data"])

    def test_openai_edit_without_any_edit_route_reports_not_found(self):
        p = ip.OpenAICompatibleProvider(base_url="http://x", api_key="", model="m")
        nf = _Resp({"error": "Not found"}, ok=False, status=404,
                   content_type="application/json")
        with patch("requests.post", return_value=nf):
            with self.assertRaisesRegex(ValueError, "not found"):
                p.generate("x", reference_bytes=PNG)

    def test_openai_rejects_empty_data(self):
        p = ip.OpenAICompatibleProvider(base_url="http://x", api_key="", model="m")
        with self.assertRaises(ValueError):
            p._decode_image_payload({"data": []})


class TestGeminiProvider(unittest.TestCase):
    def _provider(self):
        return ip.GeminiProvider(api_key="test-key",
                                 model="gemini-3.1-flash-lite-image")

    def test_factory(self):
        p = ip.get_image_provider(_entry(
            "gemini",
            api_key="k",
            model="gemini-3.1-flash-lite-image",
        ))
        self.assertIsInstance(p, ip.GeminiProvider)

    def test_api_root_defaults_to_google(self):
        p = self._provider()
        self.assertEqual(p.api_root, ip.GeminiProvider.API_ROOT)

    def test_api_root_override(self):
        p = ip.GeminiProvider(api_key="k", model="m",
                              base_url="http://proxy:8080/v1beta/")
        self.assertEqual(p.api_root, "http://proxy:8080/v1beta")
        seen = {}

        def fake_post(url, **kw):
            seen["url"] = url
            b64 = base64.b64encode(PNG).decode()
            return _Resp({"output_image": {"data": b64}})

        with patch("requests.post", side_effect=fake_post):
            p.generate("x")
        self.assertTrue(seen["url"].startswith("http://proxy:8080/v1beta/interactions"))

    def test_factory_passes_base_url_through(self):
        p = ip.get_image_provider(_entry(
            "gemini",
            api_key="k",
            model="m",
            base_url="http://proxy:8080",
        ))
        self.assertIsInstance(p, ip.GeminiProvider)
        self.assertEqual(p.api_root, "http://proxy:8080")

    def test_missing_config(self):
        with self.assertRaisesRegex(ValueError, "API key is not configured"):
            ip.GeminiProvider(api_key="", model="m").generate("x")
        with self.assertRaisesRegex(ValueError, "model is not configured"):
            ip.GeminiProvider(api_key="k", model="").generate("x")

    def test_text_request_shape(self):
        p = self._provider()
        seen = {}

        def fake_post(url, **kw):
            seen["url"] = url
            seen.update(kw)
            b64 = base64.b64encode(PNG).decode()
            return _Resp({"output_image": {"data": b64, "mime_type": "image/png"}})

        with patch("requests.post", side_effect=fake_post):
            img = p.generate("a cabin")
        self.assertTrue(seen["url"].endswith("/interactions"))
        self.assertEqual(seen["headers"]["x-goog-api-key"], "test-key")
        body = seen["json"]
        self.assertEqual(body["model"], "gemini-3.1-flash-lite-image")
        self.assertEqual(body["input"],
                         [{"type": "text", "text": "a cabin"}])
        # Adjustable content filters all off.
        self.assertEqual({s["type"]: s["threshold"] for s in body["safety_settings"]},
                         {"sexually_explicit": "off", "harassment": "off",
                          "hate_speech": "off", "dangerous_content": "off"})
        self.assertEqual(img.data, PNG)
        self.assertEqual(img.mime_type, "image/png")
        self.assertIsNone(img.seed)

    def test_fal_disables_safety_checker(self):
        p = ip.FalProvider(api_key="k", model="fal-ai/flux/dev")
        seen = {}

        def fake_post(url, **kw):
            seen.update(kw)
            return _Resp({"detail": "stop here"}, ok=False, status=500,
                         content_type="application/json")

        with patch("requests.post", side_effect=fake_post):
            with self.assertRaises(ValueError):
                p.generate("a cabin")
        self.assertIs(seen["json"]["enable_safety_checker"], False)

    def test_reference_appended_as_image_input(self):
        p = self._provider()
        seen = {}

        def fake_post(url, **kw):
            seen.update(kw)
            b64 = base64.b64encode(PNG).decode()
            return _Resp({"steps": [{"output": [{"data": b64}]}]})

        with patch("requests.post", side_effect=fake_post):
            img = p.generate("edit it", PNG)
        inputs = seen["json"]["input"]
        self.assertEqual(len(inputs), 2)
        self.assertEqual(inputs[0], {"type": "text", "text": "edit it"})
        self.assertEqual(inputs[1]["type"], "image")
        self.assertEqual(inputs[1]["mime_type"], "image/png")
        self.assertEqual(base64.b64decode(inputs[1]["data"]), PNG)
        self.assertEqual(img.data, PNG)

    def test_fallback_scan_finds_nested_block(self):
        p = self._provider()
        b64 = base64.b64encode(PNG).decode()
        body = {"steps": [{"model_output": {"blocks": [
            {"type": "text", "text": "here you go"},
            {"type": "image", "mime_type": "image/png", "data": b64},
        ]}}]}
        with patch("requests.post", return_value=_Resp(body)):
            self.assertEqual(p.generate("x").data, PNG)

    def test_no_image_is_502_class(self):
        p = self._provider()
        with patch("requests.post",
                   return_value=_Resp({"steps": [{"model_output": {"blocks": []}}]})):
            with self.assertRaisesRegex(ValueError, "no image"):
                p.generate("x")

    def test_auth_failure_maps_to_401_403_message(self):
        p = self._provider()
        resp = _Resp(None, ok=False, status=401)
        resp.text = "forbidden"
        with patch("requests.post", return_value=resp):
            with self.assertRaisesRegex(ValueError, "rejected the API key"):
                p.generate("x")

    def test_safety_refusal_surfaced(self):
        p = self._provider()
        err = {"error": {"message": "SAFETY: blocked", "code": 400}}
        with patch("requests.post", return_value=_Resp(err, ok=False, status=400)):
            with self.assertRaisesRegex(ValueError, "safety"):
                p.generate("x")

    def test_check_model(self):
        p = self._provider()
        with patch("requests.get", return_value=_Resp({"name": "models/x"})):
            p.check_model()  # no raise
        bad = _Resp({"error": {"message": "not found"}}, ok=False, status=404)
        with patch("requests.get", return_value=bad):
            with self.assertRaisesRegex(ValueError, "not found"):
                p.check_model()

    def test_endpoint_returns_path_and_null_seed(self):
        import api.routers.images as images_router

        svc = _storage()
        c = _client()
        provider = self._provider()
        b64 = base64.b64encode(PNG).decode()
        with patch("requests.post",
                   return_value=_Resp({"output_image": {"data": b64}})), \
                patch.object(images_router, "storage", svc), \
                patch.object(images_router, "get_image_provider",
                             return_value=provider):
            r = c.post("/api/images/generate", json={"prompt": "x"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["path"].startswith("assets/generated/"))
        self.assertIsNone(r.json()["seed"])


class TestComfyWorkflow(unittest.TestCase):
    def test_graph_format_rejected_with_guidance(self):
        with self.assertRaisesRegex(ValueError, "API format"):
            ip.validate_comfy_workflow({"nodes": [], "links": []})

    def test_empty_and_malformed_rejected(self):
        with self.assertRaises(ValueError):
            ip.validate_comfy_workflow({})
        with self.assertRaises(ValueError):
            ip.validate_comfy_workflow({"6": {"nope": True}})

    def test_candidates_rank_clip_first(self):
        cands = ip.extract_comfy_text_candidates(COMFY_WF)
        self.assertGreaterEqual(len(cands), 2)
        self.assertEqual(cands[0]["nodeId"], "6")
        self.assertEqual(cands[0]["kind"], "positive-prompt")
        self.assertEqual(cands[0]["score"], 100)
        # Non-text connections (lists) are never candidates.
        for c in cands:
            self.assertNotEqual(c["input"], "clip")

    def test_stale_map_detected(self):
        with self.assertRaisesRegex(ValueError, "no longer matches"):
            ip.validate_comfy_prompt_map(COMFY_WF, {"nodeId": "99", "input": "text"})
        with self.assertRaisesRegex(ValueError, "no longer matches"):
            ip.validate_comfy_prompt_map(COMFY_WF, {"nodeId": "6", "input": "missing"})
        with self.assertRaisesRegex(ValueError, "not a text field"):
            ip.validate_comfy_prompt_map(COMFY_WF, {"nodeId": "6", "input": "clip"})
        # Valid map passes silently.
        ip.validate_comfy_prompt_map(COMFY_WF, {"nodeId": "6", "input": "text"})


class _Resp:
    def __init__(self, payload=None, content=b"", ok=True, status=200,
                 content_type="image/png"):
        self._payload = payload
        self.content = content
        self.ok = ok
        self.status_code = status
        self.headers = {"Content-Type": content_type}
        self.text = "" if payload is not None else content[:100].decode("utf-8", "replace")

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload

    def raise_for_status(self):
        if not self.ok:
            raise ValueError(f"http {self.status_code}")


def _comfy_history(outputs):
    return {"pid-1": {"status": {"status_str": "success", "completed": True,
                                 "messages": []},
                      "outputs": outputs}}


class TestComfyProvider(unittest.TestCase):
    def _text_bundle(self, workflow=None):
        import copy

        return ip.ComfyUIBundle(
            workflow=copy.deepcopy(workflow or COMFY_WF),
            prompt_map=dict(PROMPT_MAP))

    def _edit_bundle(self):
        import copy

        return ip.ComfyUIBundle(
            workflow=copy.deepcopy(COMFY_WF_EDIT),
            prompt_map=dict(PROMPT_MAP),
            image_map=dict(EDIT_IMAGE_MAP))

    def _provider(self, **kw):
        args = {"base_url": "http://127.0.0.1:8188",
                "text": self._text_bundle()}
        args.update(kw)
        return ip.ComfyUIProvider(**args)

    def test_happy_path_uses_first_image_and_preserves_saved_workflow(self):
        text = self._text_bundle()
        saved = text.workflow
        p = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188", text=text)
        sent = {}

        def fake_post(url, **kw):
            if url.endswith("/prompt"):
                sent.update(kw["json"]["prompt"])
                return _Resp({"prompt_id": "pid-1", "node_errors": {}})
            raise AssertionError(url)

        def fake_get(url, **kw):
            if "/history/" in url:
                return _Resp(_comfy_history({
                    "9": {"images": [{"filename": "a.png", "subfolder": "",
                                      "type": "output"}]},
                    "10": {"images": [{"filename": "b.png", "subfolder": "",
                                       "type": "output"}]},
                }))
            if url.endswith("/view"):
                self.assertEqual(kw["params"]["filename"], "a.png")
                return _Resp(content=PNG)
            raise AssertionError(url)

        with patch("requests.post", side_effect=fake_post), \
                patch("requests.get", side_effect=fake_get):
            img = p.generate("a golden retriever")
        self.assertEqual(img.data, PNG)
        # Prompt overlaid on the submitted copy...
        self.assertEqual(sent["6"]["inputs"]["text"], "a golden retriever")
        # ...while the saved workflow is immutable configuration.
        self.assertEqual(saved, COMFY_WF)

    def test_node_errors_name_node_and_hint_missing_model(self):
        import copy

        wf = copy.deepcopy(COMFY_WF)
        wf["6"]["_meta"] = {"title": "CLIP Text Encode (Prompt)"}
        text = ip.ComfyUIBundle(workflow=wf, prompt_map=dict(PROMPT_MAP))
        p = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188", text=text)
        err = {"type": "value_not_in_list", "message": "Value not in list",
               "details": "unet_name: 'z_image_turbo_bf16.safetensors' not in []"}
        with patch("requests.post",
                   return_value=_Resp({"prompt_id": "x", "node_errors": {"6": {"errors": [err]}}})):
            with self.assertRaisesRegex(ValueError, "node 6") as ctx:
                p.generate("x")
        msg = str(ctx.exception)
        self.assertIn("CLIP Text Encode (Prompt)", msg)
        self.assertIn("isn't installed", msg)
        with patch("requests.post",
                   return_value=_Resp({"prompt_id": "pid-1", "node_errors": {}})), \
                patch("requests.get", return_value=_Resp(_comfy_history({}))):
            with self.assertRaisesRegex(ValueError, "no output images"):
                p.generate("x")

    def test_reference_without_edit_slot_400s_at_endpoint(self):
        import api.routers.images as images_router

        svc = _storage()
        ref = svc.save_generated_bytes(PNG)["path"]
        c = _client()
        with patch.object(images_router, "storage", svc):
            with patch.object(images_router, "get_image_provider",
                              return_value=self._provider()):
                r = c.post("/api/images/generate",
                           json={"prompt": "edit", "reference_path": ref})
        self.assertEqual(r.status_code, 400)
        self.assertIn("edit workflow", r.json()["detail"])

    def test_plain_generate_without_text_slot_400s_at_endpoint(self):
        import api.routers.images as images_router

        svc = _storage()
        c = _client()
        edit_only = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188",
                                       edit=self._edit_bundle())
        with patch.object(images_router, "storage", svc):
            with patch.object(images_router, "get_image_provider",
                              return_value=edit_only):
                r = c.post("/api/images/generate", json={"prompt": "x"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("text-to-image workflow", r.json()["detail"])

    def test_stale_edit_slot_does_not_break_text_generation(self):
        import copy

        stale_edit = ip.ComfyUIBundle(
            workflow=copy.deepcopy(COMFY_WF_EDIT),
            prompt_map=dict(PROMPT_MAP),
            image_map={"nodeId": "99", "input": "image"})
        p = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188",
                               text=self._text_bundle(), edit=stale_edit)
        with patch("requests.post",
                   return_value=_Resp({"prompt_id": "pid-1", "node_errors": {}})), \
                patch("requests.get") as mock_get:
            mock_get.side_effect = lambda url, **kw: (
                _Resp(_comfy_history({"9": {"images": [{"filename": "a.png",
                                                        "subfolder": "", "type": "output"}]}}))
                if "/history/" in url else _Resp(content=PNG))
            img = p.generate("plain text gen")
        self.assertEqual(img.data, PNG)

    def test_reference_upload_inject_and_saved_workflow_immutable(self):
        edit = self._edit_bundle()
        saved = edit.workflow
        p = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188",
                               text=self._text_bundle(), edit=edit)
        sent_prompt = {}
        sent_files = {}

        def fake_post(url, **kw):
            if url.endswith("/upload/image"):
                sent_files.update(kw.get("files", {}))
                self.assertEqual(kw["data"], {"overwrite": "true", "type": "input"})
                return _Resp({"name": "margin-abc123.png", "subfolder": "",
                              "type": "input"})
            if url.endswith("/prompt"):
                sent_prompt.update(kw["json"]["prompt"])
                return _Resp({"prompt_id": "pid-1", "node_errors": {}})
            raise AssertionError(url)

        def fake_get(url, **kw):
            if "/history/" in url:
                return _Resp(_comfy_history({
                    "9": {"images": [{"filename": "out.png", "subfolder": "",
                                      "type": "output"}]},
                }))
            if url.endswith("/view"):
                return _Resp(content=PNG)
            raise AssertionError(url)

        with patch("requests.post", side_effect=fake_post), \
                patch("requests.get", side_effect=fake_get):
            img = p.generate("make it blue", PNG)
        self.assertEqual(img.data, PNG)
        # Upload used a unique margin- filename with inferred png type...
        fname, bio, mime = sent_files["image"]
        self.assertTrue(fname.startswith("margin-") and fname.endswith(".png"))
        self.assertEqual(mime, "image/png")
        self.assertEqual(bio.read(), PNG)
        # ...prompt overlaid and server filename injected on the copy...
        self.assertEqual(sent_prompt["6"]["inputs"]["text"], "make it blue")
        self.assertEqual(sent_prompt["30"]["inputs"]["image"], "margin-abc123.png")
        self.assertEqual(sent_prompt["30"]["inputs"]["upload"], "image")
        # ...while the saved workflow still holds the user's original values.
        self.assertEqual(saved, COMFY_WF_EDIT)
        self.assertEqual(p.edit.workflow, COMFY_WF_EDIT)
        self.assertEqual(p.text.workflow, COMFY_WF)

    def test_reference_regeneration_200_at_endpoint_with_map(self):
        import api.routers.images as images_router

        edit = self._edit_bundle()
        saved = edit.workflow
        provider = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188",
                                      text=self._text_bundle(), edit=edit)
        svc = _storage()
        ref = svc.save_generated_bytes(PNG)["path"]
        c = _client()
        with patch("requests.post") as mock_post, \
                patch("requests.get") as mock_get, \
                patch.object(images_router, "storage", svc), \
                patch.object(images_router, "get_image_provider", return_value=provider):
            mock_post.side_effect = [
                _Resp({"name": "margin-x.png", "subfolder": "", "type": "input"}),
                _Resp({"prompt_id": "pid-1", "node_errors": {}}),
            ]

            def route_get(url, **kw):
                if "/history/" in url:
                    return _Resp(_comfy_history({
                        "9": {"images": [{"filename": "o.png", "subfolder": "",
                                          "type": "output"}]},
                    }))
                return _Resp(content=PNG)

            mock_get.side_effect = route_get
            r = c.post("/api/images/generate",
                       json={"prompt": "edit", "reference_path": ref})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["path"].startswith("assets/generated/"))
        self.assertEqual(saved, COMFY_WF_EDIT)

    def test_upload_ext_inferred_from_bytes(self):
        self.assertEqual(ip._infer_upload_ext(PNG), "png")
        self.assertEqual(ip._infer_upload_ext(bytes.fromhex("ffd8ffe0") + b"\x00" * 16), "jpg")
        self.assertEqual(ip._infer_upload_ext(b"RIFF\x00\x00\x00\x00WEBP" + b"\x00" * 16), "webp")
        with self.assertRaisesRegex(ValueError, "not supported"):
            ip._infer_upload_ext(b"GIF89a" + b"\x00" * 16)

    def test_image_candidates_rank_loadimage_first(self):
        cands = ip.extract_comfy_image_candidates(COMFY_WF_EDIT)
        self.assertEqual(cands[0]["nodeId"], "30")
        self.assertEqual(cands[0]["input"], "image")
        self.assertEqual(cands[0]["kind"], "reference-image")
        # The LoadImage mode selector is never an injection target.
        self.assertFalse(any(c["nodeId"] == "30" and c["input"] == "upload" for c in cands))
        # Connections (lists) are never candidates.
        self.assertFalse(any(c["input"] == "clip" for c in cands))

    def test_stale_reference_map_detected(self):
        # The edit image mapping is required: absence is a config error.
        with self.assertRaisesRegex(ValueError, "needs a reference image input"):
            ip.validate_comfy_edit_image_map(COMFY_WF_EDIT, None)
        ip.validate_comfy_edit_image_map(COMFY_WF_EDIT, dict(EDIT_IMAGE_MAP))
        with self.assertRaisesRegex(ValueError, "no longer matches"):
            ip.validate_comfy_edit_image_map(COMFY_WF_EDIT, {"nodeId": "99", "input": "image"})
        with self.assertRaisesRegex(ValueError, "no longer matches"):
            ip.validate_comfy_edit_image_map(COMFY_WF_EDIT, {"nodeId": "30", "input": "missing"})
        with self.assertRaisesRegex(ValueError, "not an image field"):
            ip.validate_comfy_edit_image_map(COMFY_WF_EDIT, {"nodeId": "6", "input": "clip"})


class TestComfySeedMap(unittest.TestCase):
    def test_absent_is_valid(self):
        ip.validate_comfy_seed_map(COMFY_WF_EDIT, None)
        ip.validate_comfy_seed_map(COMFY_WF_EDIT, dict(EDIT_SEED_MAP))

    def test_stale_and_wrong_types_rejected(self):
        with self.assertRaisesRegex(ValueError, "no longer matches"):
            ip.validate_comfy_seed_map(COMFY_WF_EDIT, {"nodeId": "99", "input": "noise_seed"})
        with self.assertRaisesRegex(ValueError, "no longer matches"):
            ip.validate_comfy_seed_map(COMFY_WF_EDIT, {"nodeId": "13", "input": "missing"})
        # bool is not a seed, even though bool ⊂ int.
        with self.assertRaisesRegex(ValueError, "not a seed field"):
            ip.validate_comfy_seed_map(COMFY_WF_EDIT, {"nodeId": "13", "input": "add_noise"})
        with self.assertRaisesRegex(ValueError, "not a seed field"):
            ip.validate_comfy_seed_map(COMFY_WF_EDIT, {"nodeId": "13", "input": "steps"})
        with self.assertRaisesRegex(ValueError, "not a seed field"):
            ip.validate_comfy_seed_map(COMFY_WF_EDIT, {"nodeId": "13", "input": "model"})
        with self.assertRaisesRegex(ValueError, "not a seed field"):
            ip.validate_comfy_seed_map(COMFY_WF_EDIT, {"nodeId": "6", "input": "text"})
        with self.assertRaisesRegex(ValueError, "seed mapping is invalid"):
            ip.validate_comfy_seed_map(COMFY_WF_EDIT, "13.noise_seed")

    def test_seed_candidates_ranking(self):
        cands = ip.extract_comfy_seed_candidates(COMFY_WF_EDIT)
        self.assertEqual(cands[0]["nodeId"], "13")
        self.assertEqual(cands[0]["input"], "noise_seed")
        self.assertEqual(cands[0]["kind"], "seed")
        self.assertEqual(cands[0]["score"], 100)
        # bool/float/str/list inputs are never candidates.
        got = {(c["nodeId"], c["input"]) for c in cands}
        self.assertNotIn(("13", "add_noise"), got)
        self.assertNotIn(("13", "steps"), got)
        self.assertNotIn(("13", "model"), got)
        self.assertNotIn(("6", "text"), got)
        # Plain ints are still listed (low rank) for user confirmation.
        self.assertIn(("13", "cfg"), got)

    def test_seed_override_on_copy_only_and_reported(self):
        import copy

        saved = copy.deepcopy(COMFY_WF_EDIT)
        text = ip.ComfyUIBundle(workflow=saved, prompt_map=dict(PROMPT_MAP),
                                seed_map=dict(EDIT_SEED_MAP))
        p = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188", text=text)
        sent = {}

        def fake_post(url, **kw):
            sent.update(kw["json"]["prompt"])
            return _Resp({"prompt_id": "pid-1", "node_errors": {}})

        def fake_get(url, **kw):
            if "/history/" in url:
                return _Resp(_comfy_history({
                    "9": {"images": [{"filename": "a.png", "subfolder": "",
                                      "type": "output"}]},
                }))
            return _Resp(content=PNG)

        with patch("random.randint", return_value=1837291842), \
                patch("requests.post", side_effect=fake_post), \
                patch("requests.get", side_effect=fake_get):
            img = p.generate("seeded run")
        self.assertEqual(img.seed, 1837291842)
        self.assertEqual(sent["13"]["inputs"]["noise_seed"], 1837291842)
        self.assertEqual(sent["6"]["inputs"]["text"], "seeded run")
        # Saved workflow untouched — pinned 0 still there.
        self.assertEqual(saved["13"]["inputs"]["noise_seed"], 0)
        self.assertEqual(saved, COMFY_WF_EDIT)

    def test_seed_in_32_bit_range(self):
        import copy

        text = ip.ComfyUIBundle(workflow=copy.deepcopy(COMFY_WF_EDIT),
                                prompt_map=dict(PROMPT_MAP),
                                seed_map=dict(EDIT_SEED_MAP))
        p = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188", text=text)
        seen = []

        def fake_post(url, **kw):
            seen.append(kw["json"]["prompt"]["13"]["inputs"]["noise_seed"])
            return _Resp({"prompt_id": "pid-1", "node_errors": {}})

        def fake_get(url, **kw):
            if "/history/" in url:
                return _Resp(_comfy_history({
                    "9": {"images": [{"filename": "a.png", "subfolder": "",
                                      "type": "output"}]},
                }))
            return _Resp(content=PNG)

        with patch("requests.post", side_effect=fake_post), \
                patch("requests.get", side_effect=fake_get):
            for _ in range(3):
                p.generate("x")
        for s in seen:
            self.assertIsInstance(s, int)
            self.assertGreaterEqual(s, 0)
            self.assertLessEqual(s, 2**32 - 1)

    def test_unmapped_slot_leaves_seed_and_reports_none(self):
        import copy

        saved = copy.deepcopy(COMFY_WF)
        text = ip.ComfyUIBundle(workflow=saved, prompt_map=dict(PROMPT_MAP))
        p = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188", text=text)
        sent = {}

        def fake_post(url, **kw):
            sent.update(kw["json"]["prompt"])
            return _Resp({"prompt_id": "pid-1", "node_errors": {}})

        def fake_get(url, **kw):
            if "/history/" in url:
                return _Resp(_comfy_history({
                    "9": {"images": [{"filename": "a.png", "subfolder": "",
                                      "type": "output"}]},
                }))
            return _Resp(content=PNG)

        with patch("requests.post", side_effect=fake_post), \
                patch("requests.get", side_effect=fake_get):
            img = p.generate("plain")
        self.assertIsNone(img.seed)
        self.assertNotIn("13", sent)

    def test_stale_seed_map_400s_without_breaking_other_slot(self):
        import copy

        stale_text = ip.ComfyUIBundle(
            workflow=copy.deepcopy(COMFY_WF_EDIT),
            prompt_map=dict(PROMPT_MAP),
            seed_map={"nodeId": "99", "input": "noise_seed"})
        edit = ip.ComfyUIBundle(
            workflow=copy.deepcopy(COMFY_WF_EDIT),
            prompt_map=dict(PROMPT_MAP),
            image_map=dict(EDIT_IMAGE_MAP))
        p = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188",
                               text=stale_text, edit=edit)
        with patch("requests.post",
                   return_value=_Resp({"prompt_id": "pid-1", "node_errors": {}})), \
                patch("requests.get") as mock_get:
            mock_get.side_effect = lambda url, **kw: (
                _Resp(_comfy_history({"9": {"images": [{"filename": "a.png",
                                                        "subfolder": "", "type": "output"}]}}))
                if "/history/" in url else _Resp(content=PNG))
            with self.assertRaisesRegex(ValueError, "no longer matches"):
                p.generate("text path")
        # Edit path (no seed map here) still works.
        with patch("requests.post") as mock_post, \
                patch("requests.get") as mock_get:
            mock_post.side_effect = [
                _Resp({"name": "margin-x.png", "subfolder": "", "type": "input"}),
                _Resp({"prompt_id": "pid-1", "node_errors": {}}),
            ]

            def route_get(url, **kw):
                if "/history/" in url:
                    return _Resp(_comfy_history({
                        "9": {"images": [{"filename": "o.png", "subfolder": "",
                                          "type": "output"}]},
                    }))
                return _Resp(content=PNG)

            mock_get.side_effect = route_get
            img = p.generate("edit path", PNG)
        self.assertIsNone(img.seed)

    def test_endpoint_response_carries_seed(self):
        import copy
        import api.routers.images as images_router

        text = ip.ComfyUIBundle(workflow=copy.deepcopy(COMFY_WF_EDIT),
                                prompt_map=dict(PROMPT_MAP),
                                seed_map=dict(EDIT_SEED_MAP))
        provider = ip.ComfyUIProvider(base_url="http://127.0.0.1:8188", text=text)
        svc = _storage()
        c = _client()
        with patch("random.randint", return_value=42), \
                patch("requests.post",
                      return_value=_Resp({"prompt_id": "pid-1", "node_errors": {}})), \
                patch("requests.get") as mock_get, \
                patch.object(images_router, "storage", svc), \
                patch.object(images_router, "get_image_provider", return_value=provider):
            def route_get(url, **kw):
                if "/history/" in url:
                    return _Resp(_comfy_history({
                        "9": {"images": [{"filename": "o.png", "subfolder": "",
                                          "type": "output"}]},
                    }))
                return _Resp(content=PNG)

            mock_get.side_effect = route_get
            r = c.post("/api/images/generate", json={"prompt": "x"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["seed"], 42)
        self.assertTrue(r.json()["path"].startswith("assets/generated/"))

    def test_analyze_endpoint(self):
        c = _client()
        r = c.post("/api/images/comfy/analyze", json={"workflow": COMFY_WF_EDIT})
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["node_count"], 6)
        self.assertEqual(body["candidates"][0]["nodeId"], "6")
        self.assertEqual(body["image_candidates"][0]["nodeId"], "30")
        self.assertEqual(body["image_candidates"][0]["input"], "image")
        self.assertEqual(body["seed_candidates"][0]["nodeId"], "13")
        self.assertEqual(body["seed_candidates"][0]["input"], "noise_seed")
        r = c.post("/api/images/comfy/analyze", json={"workflow": {"nodes": []}})
        self.assertEqual(r.status_code, 400)


class TestImageLogs(unittest.TestCase):
    def test_round_trip_and_cap(self):
        svc = _storage()
        self.assertEqual(svc.get_image_logs(), [])
        for i in range(105):
            svc.save_image_log({"timestamp": f"2026-01-01T00:00:{i:03d}+00:00",
                                "prompt": f"p{i}", "seed": i,
                                "path": f"assets/generated/{i}.png"})
        logs = svc.get_image_logs()
        self.assertEqual(len(logs), 100)
        self.assertEqual(logs[0]["prompt"], "p5")
        self.assertEqual(logs[-1]["prompt"], "p104")

    def test_generate_writes_log_entry(self):
        import api.routers.images as images_router

        svc = _storage()
        c = _client()
        with patch.object(images_router, "storage", svc):
            with patch.object(images_router, "get_image_provider",
                              return_value=FakeProvider()):
                r = c.post("/api/images/generate",
                           json={"prompt": "a cabin", "style_name": None})
        self.assertEqual(r.status_code, 200, r.text)
        logs = svc.get_image_logs()
        self.assertEqual(len(logs), 1)
        entry = logs[0]
        self.assertEqual(entry["prompt"], "a cabin")
        self.assertEqual(entry["path"], r.json()["path"])
        self.assertIn("timestamp", entry)
        # Provider comes from ambient settings (patched storage still reads
        # the global settings file) — assert presence, not a fixed value.
        self.assertTrue(entry["provider"])
        self.assertIsNone(entry["reference_path"])
        # ...and the logs endpoint serves it.
        with patch.object(images_router, "storage", svc):
            lr = c.get("/api/images/logs")
        self.assertEqual(lr.status_code, 200)
        self.assertEqual(len(lr.json()["logs"]), 1)

    def test_failed_generate_writes_nothing(self):
        import api.routers.images as images_router

        svc = _storage()
        c = _client()
        with patch.object(images_router, "storage", svc):
            r = c.post("/api/images/generate", json={"prompt": ""})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(svc.get_image_logs(), [])

    def test_reveal_opens_generated_folder(self):
        import api.routers.images as images_router

        svc = _storage()
        c = _client()
        opened = []
        with patch.object(images_router, "storage", svc):
            with patch("subprocess.Popen", side_effect=lambda cmd: opened.append(cmd) or object()):
                r = c.post("/api/images/reveal")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["success"])
        self.assertEqual(r.json()["path"], "assets/generated")
        self.assertEqual(len(opened), 1)
        self.assertIn("generated", opened[0][-1])

    def test_save_assigns_ids(self):
        svc = _storage()
        svc.save_image_log({"timestamp": "2026-01-01T00:00:00+00:00",
                            "prompt": "x", "path": "assets/generated/x.png"})
        logs = svc.get_image_logs()
        self.assertEqual(len(logs), 1)
        self.assertTrue(logs[0]["id"])

    def test_delete_by_id(self):
        svc = _storage()
        svc.save_image_log({"timestamp": "2026-01-01T00:00:00+00:00",
                            "prompt": "keep", "path": "assets/generated/a.png"})
        svc.save_image_log({"timestamp": "2026-01-01T00:00:01+00:00",
                            "prompt": "drop", "path": "assets/generated/b.png"})
        target = svc.get_image_logs()[1]["id"]
        self.assertTrue(svc.delete_image_log(target))
        remaining = svc.get_image_logs()
        self.assertEqual(len(remaining), 1)
        self.assertEqual(remaining[0]["prompt"], "keep")
        self.assertFalse(svc.delete_image_log(target))
        self.assertFalse(svc.delete_image_log("nope"))

    def test_delete_endpoint(self):
        import api.routers.images as images_router

        svc = _storage()
        c = _client()
        svc.save_image_log({"timestamp": "2026-01-01T00:00:00+00:00",
                            "prompt": "x", "path": "assets/generated/x.png"})
        log_id = svc.get_image_logs()[0]["id"]
        with patch.object(images_router, "storage", svc):
            r = c.delete(f"/api/images/logs/{log_id}")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["success"])
        self.assertEqual(svc.get_image_logs(), [])
        with patch.object(images_router, "storage", svc):
            r = c.delete("/api/images/logs/does-not-exist")
        self.assertEqual(r.status_code, 404)


if __name__ == "__main__":
    unittest.main()


class TestSeparateEditModel(unittest.TestCase):
    """Entries may pair a generation model with an optional edit model,
    each with its own prompt limit; edits fall back to the generation model."""

    def _store(self):
        # Settings live in the user's config dir; never write the real file.
        # (update_settings also reloads the linked workspace from it, so the
        # real path would point this storage at the user's manuscript.)
        svc = _storage()
        svc.settings_path = Path(tempfile.mkdtemp()) / "settings.json"
        return svc

    def _settings(self, **entry):
        base = {"provider": "openai-compatible", "base_url": "http://x", "api_key": "k", "model": "gen-m"}
        return {"image_endpoints": {"t": {**base, **entry}}, "active_image_endpoint": "t"}

    def test_provider_model_per_request_kind(self):
        s = self._settings(edit_model="edit-m")
        self.assertEqual(ip.get_image_provider(s).model, "gen-m")
        self.assertEqual(ip.get_image_provider(s, for_edit=True).model, "edit-m")

    def test_edit_falls_back_to_generation_model(self):
        for s in (self._settings(), self._settings(edit_model="  ")):
            self.assertEqual(ip.get_image_provider(s, for_edit=True).model, "gen-m")

    def test_other_providers_use_edit_model(self):
        for provider, cls in (("gemini", ip.GeminiProvider), ("fal", ip.FalProvider),
                              ("stability", ip.StabilityProvider)):
            s = self._settings(provider=provider, edit_model="edit-m")
            p = ip.get_image_provider(s, for_edit=True)
            self.assertIsInstance(p, cls)
            self.assertEqual(p.model, "edit-m")

    def test_limits_per_model(self):
        from api.services import image_prompt as ipr

        e = {"provider": "openai-compatible", "model": "dall-e-3", "max_prompt_chars": None,
             "edit_model": "dall-e-2", "edit_max_prompt_chars": None}
        self.assertEqual(ipr.prompt_char_limit(e), 4000)
        self.assertEqual(ipr.prompt_char_limit(e, for_edit=True), 1000)
        e["edit_max_prompt_chars"] = 500
        self.assertEqual(ipr.prompt_char_limit(e, for_edit=True), 500)
        # No edit model: edits use the generation model's limit, and a
        # leftover edit limit is ignored.
        e2 = {"provider": "openai-compatible", "model": "x", "max_prompt_chars": 700,
              "edit_model": "", "edit_max_prompt_chars": 50}
        self.assertEqual(ipr.prompt_char_limit(e2, for_edit=True), 700)

    def _post(self, svc, payload, provider):
        import api.routers.images as images_router

        calls = []

        def fake_get(settings, for_edit=False):
            calls.append(for_edit)
            return provider

        with patch.object(images_router, "storage", svc), \
                patch.object(images_router, "get_image_provider", side_effect=fake_get):
            return _client().post("/api/images/generate", json=payload), calls

    def test_generate_routes_edits_to_edit_model_and_logs_it(self):
        svc = self._store()
        svc.update_settings(self._settings(edit_model="edit-m"))
        ref = svc.save_generated_bytes(PNG)["path"]
        r, calls = self._post(svc, {"prompt": "make it night", "reference_path": ref}, FakeProvider())
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(calls, [True])
        self.assertEqual(svc.get_image_logs()[-1]["model"], "edit-m")
        r, calls = self._post(svc, {"prompt": "a cabin"}, FakeProvider())
        self.assertEqual(calls, [False])
        self.assertEqual(svc.get_image_logs()[-1]["model"], "gen-m")

    def test_generate_enforces_the_matching_limit(self):
        svc = self._store()
        svc.update_settings(self._settings(max_prompt_chars=1000, edit_model="edit-m",
                                           edit_max_prompt_chars=20))
        ref = svc.save_generated_bytes(PNG)["path"]
        long_prompt = "a lighthouse on a cliff at dusk"
        r, calls = self._post(svc, {"prompt": long_prompt}, FakeProvider())
        self.assertEqual(r.status_code, 200, r.text)
        r, calls = self._post(svc, {"prompt": long_prompt, "reference_path": ref}, FakeProvider())
        self.assertEqual(r.status_code, 400)
        self.assertIn("edit model accepts 20", r.json()["detail"])
        self.assertEqual(calls, [])


class TestProviderOverride(unittest.TestCase):
    """The Imagine dialog may pick a provider per request; the saved
    default is never changed."""

    def _store(self):
        svc = _storage()
        svc.settings_path = Path(tempfile.mkdtemp()) / "settings.json"
        svc.update_settings({
            "image_endpoints": {
                "a": {"provider": "openai-compatible", "base_url": "http://a", "api_key": "k", "model": "model-a"},
                "b": {"provider": "openai-compatible", "base_url": "http://b", "api_key": "k", "model": "model-b",
                      "max_prompt_chars": 10},
            },
            "active_image_endpoint": "a",
        })
        return svc

    def _post(self, svc, payload):
        import api.routers.images as images_router

        seen = []

        def fake_get(settings, for_edit=False):
            seen.append(ip.get_image_provider(settings, for_edit).model)
            return FakeProvider()

        with patch.object(images_router, "storage", svc), \
                patch.object(images_router, "get_image_provider", side_effect=fake_get):
            return _client().post("/api/images/generate", json=payload), seen

    def test_override_uses_picked_entry_and_keeps_default(self):
        svc = self._store()
        r, seen = self._post(svc, {"prompt": "a cabin", "endpoint_id": "b"})
        # "a cabin" is 7 chars, within b's 10-char limit.
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(seen, ["model-b"])
        self.assertEqual(svc.get_image_logs()[-1]["provider"], "b")
        self.assertEqual(svc.get_settings()["active_image_endpoint"], "a")

    def test_override_applies_its_limit(self):
        svc = self._store()
        r, _ = self._post(svc, {"prompt": "a long lighthouse prompt", "endpoint_id": "b"})
        self.assertEqual(r.status_code, 400)
        r, seen = self._post(svc, {"prompt": "a long lighthouse prompt"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(seen, ["model-a"])

    def test_unknown_override_400(self):
        svc = self._store()
        r, seen = self._post(svc, {"prompt": "x", "endpoint_id": "gone"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("no longer exists", r.json()["detail"])
        self.assertEqual(seen, [])
