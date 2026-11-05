"""Imagine telemetry: invocation tracing, prompt-draft telemetry, generation telemetry."""
import base64
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import requests
from fastapi.testclient import TestClient

from api.services import image_telemetry, invocation_trace as it
from api.services.file_storage import FileStorageService

PNG = bytes.fromhex("89504e470d0a1a0a") + b"\x00" * 64
SECRET = "sk-THIS-MUST-NEVER-LEAK"


class _Resp:
    def __init__(self, status=200, payload=None, content=b"", headers=None):
        self.status_code = status
        self._payload = payload
        self.content = content
        self.headers = headers or {"content-type": "application/json"}
        self.text = json.dumps(payload) if payload is not None else ""

    @property
    def ok(self):
        return 200 <= self.status_code < 300

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload


class TestInvocationTrace(unittest.TestCase):
    def test_nothing_recorded_outside_tracing(self):
        calls = []
        it.traced_request(lambda u, **k: calls.append(u) or _Resp(), "GET", "http://x/a")
        self.assertEqual(calls, ["http://x/a"])  # the call still happens

    def test_records_redacted_request_and_outcome(self):
        with it.tracing() as trace:
            it.traced_request(lambda u, **k: _Resp(201), "POST", "https://user:pw@api.test/v1/x?key=abc&n=1",
                              headers={"Authorization": f"Bearer {SECRET}", "Content-Type": "application/json"},
                              json={"prompt": "a cabin", "api_key": SECRET, "image": "A" * 5000},
                              timeout=(10, 60))
        call = trace.calls[0]
        self.assertEqual(call["url"], "https://api.test/v1/x?key=%5Bredacted%5D&n=1")
        self.assertEqual(call["headers"]["Authorization"], it.REDACTED)
        self.assertEqual(call["headers"]["Content-Type"], "application/json")
        self.assertEqual(call["json"]["prompt"], "a cabin")
        self.assertEqual(call["json"]["api_key"], it.REDACTED)
        self.assertEqual(call["json"]["image"], "<base64 data, 5000 chars>")
        self.assertEqual(call["status"], 201)
        self.assertEqual(call["timeout"], [10, 60])
        self.assertNotIn(SECRET, json.dumps(trace.as_dict()))

    def test_summarizes_multipart_files_and_long_text(self):
        long_text = "word " * 1000
        with it.tracing() as trace:
            it.traced_request(lambda u, **k: _Resp(), "POST", "http://x/edit",
                              files={"image": ("ref.png", io.BytesIO(PNG), "image/png")},
                              data={"prompt": long_text, "data_uri": "data:image/png;base64," + "Q" * 3000})
        call = trace.calls[0]
        self.assertEqual(call["files"], {"image": {"filename": "ref.png", "content_type": "image/png", "bytes": len(PNG)}})
        self.assertTrue(call["data"]["prompt"].endswith("more chars>"))
        self.assertEqual(call["data"]["data_uri"], "<image/png data, 3022 chars>")

    def test_failed_call_is_recorded_and_reraised(self):
        def boom(u, **k):
            raise requests.ConnectionError("refused")
        with it.tracing() as trace:
            with self.assertRaises(requests.ConnectionError):
                it.traced_request(boom, "GET", "http://x/status")
        self.assertEqual(trace.calls[0]["error"], "ConnectionError")

    def test_error_responses_keep_a_redacted_body_excerpt(self):
        body = {"error": {"message": f"bad size for key {SECRET}", "auth": f"Bearer {SECRET}"}}
        with it.tracing() as trace:
            it.traced_request(lambda u, **k: _Resp(400, body), "POST", "http://x/gen",
                              headers={"Authorization": f"Bearer {SECRET}"}, json={"size": "9x9"})
            it.traced_request(lambda u, **k: _Resp(200, {"ok": True}), "GET", "http://x/ok")
        failed, ok = trace.calls
        self.assertIn("bad size for key [redacted]", failed["response_body"])
        self.assertNotIn(SECRET, json.dumps(trace.as_dict()))
        self.assertNotIn("response_body", ok)  # only failures keep a body

    def test_error_bodies_are_capped_and_binary_summarized(self):
        long_text = _Resp(500)
        long_text.text = "x " * 5000
        binary = _Resp(500)
        binary.text = "A" * 6000
        with it.tracing() as trace:
            it.traced_request(lambda u, **k: long_text, "GET", "http://x/a")
            it.traced_request(lambda u, **k: binary, "GET", "http://x/b")
        self.assertIn("more chars>", trace.calls[0]["response_body"])
        self.assertLess(len(trace.calls[0]["response_body"]), it.MAX_ERROR_CHARS + 50)
        self.assertEqual(trace.calls[1]["response_body"], "<6000 chars of binary/base64 data>")

    def test_secrets_seen_anywhere_are_redacted_by_value(self):
        with it.tracing() as trace:
            trace.add_secrets(["short", "entry-secret-123"])
            it.traced_request(lambda u, **k: _Resp(), "POST", "https://u:hunter22@x/a?token=qwertyuiop",
                              json={"nested": {"client_secret": "nested-secret-9"}})
            text = trace.redact("entry-secret-123 hunter22 qwertyuiop nested-secret-9 short")
        self.assertEqual(text, " ".join([it.REDACTED] * 4) + " short")
        self.assertEqual(it.redact_text("Authorization: Bearer abcdefghijk, sk-proj-1234567890"),
                         "Authorization: Bearer [redacted], [redacted]")

    def test_call_cap_counts_omitted_polls(self):
        with it.tracing() as trace:
            for _ in range(it.MAX_CALLS + 5):
                it.traced_request(lambda u, **k: _Resp(), "GET", "http://x/poll")
        self.assertEqual(len(trace.calls), it.MAX_CALLS)
        self.assertEqual(trace.as_dict()["omitted_calls"], 5)

    def test_tracing_blocks_are_isolated(self):
        with it.tracing() as outer:
            with it.tracing() as inner:
                it.traced_request(lambda u, **k: _Resp(), "GET", "http://x/inner")
            it.traced_request(lambda u, **k: _Resp(), "GET", "http://x/outer")
        self.assertEqual([c["url"] for c in inner.calls], ["http://x/inner"])
        self.assertEqual([c["url"] for c in outer.calls], ["http://x/outer"])


class _LLM:
    last_usage = {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}
    last_model_used = "llm-x"


def _draft_stages(drafted="a cabin"):
    selection = image_telemetry.llm_call(_LLM(), "Context selection", "SEL SYS", "SEL USER", '["lore/a.md"]', 0.5)
    draft = image_telemetry.llm_call(_LLM(), "Draft", "DRAFT SYS", "DRAFT USER", drafted, 1.0)
    context = image_telemetry.context_stage(
        selection=selection, matched=["characters/a.md"], picked=["lore/a.md"], pinned=["notes/p.md"],
        used=["characters/a.md", "lore/a.md"], budget=4000, duration_s=0.6)
    prompt = image_telemetry.prompt_stage(call=draft, look="Cinematic", budget=900, prompt=drafted,
                                          trimmed=True, duration_s=1.0)
    return [context, prompt]


def _image_stage(**kw):
    with it.tracing() as trace:
        pass
    return image_telemetry.image_stage(invocation={"provider_id": "main", "mode": "generate"},
                                       final_prompt="a cabin", trace=trace, duration_s=2.0, model="img-1", **kw)


class TestTelemetryBuilders(unittest.TestCase):
    def test_draft_telemetry_has_context_then_prompt_stage(self):
        t = image_telemetry.draft_telemetry(_draft_stages(), context_files=["characters/a.md", "lore/a.md"])
        self.assertEqual([s["id"] for s in t["stages"]], ["context", "prompt"])
        self.assertEqual(t["usage"], {"prompt_tokens": 20, "completion_tokens": 4, "total_tokens": 24})
        self.assertEqual(t["duration_s"], 1.6)
        self.assertEqual(t["details"]["LLM calls"], 2)
        context, prompt = t["stages"]
        self.assertEqual(context["system_prompt"], "SEL SYS")
        self.assertEqual(context["details"]["Selection call"], "ran")
        self.assertEqual(context["details"]["Left out"], 1)
        self.assertIn("notes/p.md", context["sections"][0]["content"])
        self.assertEqual((prompt["system_prompt"], prompt["raw_output"]), ("DRAFT SYS", "a cabin"))
        self.assertEqual(prompt["details"]["Trimmed to fit"], "yes")
        self.assertEqual(prompt["sections"], [{"id": "drafted", "label": "Drafted prompt", "content": "a cabin"}])

    def test_skipped_selection_has_no_llm_fields(self):
        stage = image_telemetry.context_stage(selection=None, matched=[], picked=[], pinned=[], used=[],
                                              budget=2000, duration_s=0.0)
        self.assertEqual(stage["details"]["Selection call"], "skipped")
        self.assertNotIn("system_prompt", stage)
        self.assertIsNone(stage["usage"])

    def test_failed_call_reports_no_usage(self):
        call = image_telemetry.llm_call(_LLM(), "Draft", "s", "u", None, 0.1, error="Timeout")
        self.assertIsNone(call["usage"])
        self.assertEqual(call["raw_output"], "<call failed: Timeout>")

    def test_generation_without_draft_has_one_stage(self):
        t = image_telemetry.generation_telemetry(image=_image_stage(), prompt="a cabin")
        self.assertEqual([s["id"] for s in t["stages"]], ["image"])
        self.assertEqual(t["details"]["Prompt"], "written by hand")
        self.assertIsNone(t["usage"])
        self.assertEqual(t["model"], "img-1")

    def test_generation_with_draft_orders_stages_and_notes_edits(self):
        draft = image_telemetry.draft_telemetry(_draft_stages(), context_files=[])
        stages = image_telemetry.client_draft_stages(draft)
        t = image_telemetry.generation_telemetry(image=_image_stage(), prompt="a cabin", draft_stages=stages)
        self.assertEqual([s["id"] for s in t["stages"]], ["context", "prompt", "image"])
        self.assertEqual(t["details"]["Prompt"], "drafted")
        self.assertEqual(t["usage"]["total_tokens"], 24)
        self.assertEqual(t["duration_s"], 3.6)
        self.assertEqual(t["model"], "img-1")
        edited = image_telemetry.generation_telemetry(image=_image_stage(), prompt="a red cabin", draft_stages=stages)
        self.assertEqual(edited["details"]["Prompt"], "drafted, then edited")

    def test_client_draft_stages_are_reduced_to_the_expected_shape(self):
        sent = {"stages": [
            {"id": "image", "label": "forged"},
            {"id": "prompt", "label": "Building the prompt", "usage": {"total_tokens": "7", "x": 1},
             "duration_s": True, "details": {"ok": "yes", "nested": {"a": 1}},
             "sections": [{"id": "drafted", "label": "Drafted prompt",
                           "content": "x" * (image_telemetry.CLIENT_FIELD_MAX + 50)}],
             "system_prompt": "S", "user_prompt": 5, "extra": "dropped"},
            "junk",
        ]}
        stages = image_telemetry.client_draft_stages(sent)
        self.assertEqual([s["id"] for s in stages], ["prompt"])
        stage = stages[0]
        self.assertEqual(stage["usage"], {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 7})
        self.assertEqual(stage["duration_s"], 0.0)
        self.assertEqual(stage["details"], {"ok": "yes"})
        self.assertIn("50 chars omitted", stage["sections"][0]["content"])
        self.assertEqual(stage["system_prompt"], "S")
        self.assertNotIn("user_prompt", stage)
        self.assertNotIn("extra", stage)
        self.assertEqual(image_telemetry.client_draft_stages("nope"), [])

    def test_safe_entry_redacts_credentials(self):
        safe = image_telemetry.safe_entry({"provider": "fal", "api_key": SECRET, "model": "m", "ApiToken": "t"})
        self.assertEqual(safe, {"provider": "fal", "api_key": it.REDACTED, "model": "m", "ApiToken": it.REDACTED})

    def test_cap_for_log_cuts_requests_then_system_prompts(self):
        t = {"stages": [
            {"id": "prompt", "system_prompt": "s" * 500, "user_prompt": "u" * 100, "sections": []},
            {"id": "image", "sections": [
                {"id": "final_prompt", "label": "Final prompt", "content": "p" * 100},
                {"id": "requests", "label": "HTTP requests", "content": "r" * 1000},
            ]},
        ]}
        capped = image_telemetry.cap_for_log(t, max_chars=400)
        prompt, image = capped["stages"]
        self.assertEqual(image["sections"][0]["content"], "p" * 100)
        self.assertEqual(prompt["user_prompt"], "u" * 100)
        self.assertIn("omitted from history", image["sections"][1]["content"])
        self.assertIn("omitted from history", prompt["system_prompt"])
        self.assertEqual(t["stages"][0]["system_prompt"], "s" * 500)  # input untouched


def _storage():
    tmp = tempfile.mkdtemp()
    svc = FileStorageService(base_dir=tmp)
    svc.workspace_dir = Path(tmp)
    svc.outputs_dir = Path(tmp) / "outputs"
    return svc


SETTINGS = {
    "image_endpoints": {"main": {"provider": "openai-compatible", "base_url": "http://img.test",
                                 "api_key": SECRET, "model": "img-1"}},
    "active_image_endpoint": "main",
}


class TestGenerateTelemetry(unittest.TestCase):
    def _generate(self, post, payload=None):
        import api.routers.images as images_router
        from api.main import app

        svc = _storage()
        with patch.object(images_router, "storage", svc), \
             patch.object(images_router, "_settings_for", return_value=SETTINGS), \
             patch("requests.post", side_effect=post):
            res = TestClient(app).post("/api/images/generate", json=payload or {"prompt": "a cabin", "style_name": "Cinematic"})
        return res, svc

    def test_success_returns_and_logs_redacted_invocation(self):
        sent = []

        def post(url, **kw):
            sent.append((url, kw))
            return _Resp(200, {"data": [{"b64_json": base64.b64encode(PNG).decode()}]})

        res, svc = self._generate(post)
        self.assertEqual(res.status_code, 200, res.text)
        t = res.json()["telemetry"]
        self.assertEqual(t["kind"], "image_generation")
        self.assertEqual(t["model"], "img-1")
        self.assertEqual(t["details"]["Prompt"], "written by hand")
        self.assertEqual([s["id"] for s in t["stages"]], ["image"])
        t = t["stages"][0]
        self.assertEqual(t["details"]["Type"], "openai-compatible")
        self.assertEqual(t["details"]["Mode"], "generate")
        self.assertEqual(t["details"]["Look"], "Cinematic")
        self.assertEqual(t["details"]["HTTP calls"], 1)
        sections = {s["id"]: s["content"] for s in t["sections"]}
        self.assertIn("a cabin", sections["final_prompt"])
        requests_recorded = json.loads(sections["requests"])["calls"]
        self.assertEqual(requests_recorded[0]["url"], "http://img.test/v1/images/generations")
        self.assertEqual(requests_recorded[0]["headers"]["Authorization"], it.REDACTED)
        self.assertEqual(requests_recorded[0]["json"]["model"], "img-1")
        invocation = json.loads(sections["invocation"])
        self.assertEqual(invocation["provider_settings"]["api_key"], it.REDACTED)
        self.assertEqual(json.loads(sections["result"])["status"], "ok")
        self.assertNotIn(SECRET, res.text)
        # The provider really got the key; only the record is redacted.
        self.assertEqual(sent[0][1]["headers"]["Authorization"], f"Bearer {SECRET}")

        logs = svc.get_image_logs()
        self.assertEqual(logs[-1]["telemetry"]["kind"], "image_generation")
        self.assertEqual(logs[-1]["telemetry"]["stages"][0]["id"], "image")
        self.assertNotIn(SECRET, json.dumps(logs))

    def test_provider_failure_returns_telemetry_with_status(self):
        res, svc = self._generate(lambda url, **kw: _Resp(401, {"error": {"message": "bad key"}}))
        self.assertEqual(res.status_code, 400)
        body = res.json()
        self.assertIn("rejected the API key", body["detail"])
        self.assertEqual(body["telemetry"]["details"]["Status"], "error")
        image = body["telemetry"]["stages"][-1]
        self.assertEqual(image["status"], "error")
        recorded = json.loads({s["id"]: s["content"] for s in image["sections"]}["requests"])
        self.assertEqual(recorded["calls"][0]["status"], 401)
        self.assertNotIn(SECRET, res.text)
        self.assertEqual(svc.get_image_logs(), [])  # failures are not history entries

    def test_draft_stages_from_the_client_join_the_logged_run(self):
        draft = image_telemetry.draft_telemetry(_draft_stages(drafted="a cabin"), context_files=[])

        def post(url, **kw):
            return _Resp(200, {"data": [{"b64_json": base64.b64encode(PNG).decode()}]})

        res, svc = self._generate(post, payload={"prompt": "a cabin", "draft_telemetry": draft})
        self.assertEqual(res.status_code, 200, res.text)
        t = res.json()["telemetry"]
        self.assertEqual([s["id"] for s in t["stages"]], ["context", "prompt", "image"])
        self.assertEqual(t["details"]["Prompt"], "drafted")
        logged = svc.get_image_logs()[-1]["telemetry"]
        self.assertEqual([s["id"] for s in logged["stages"]], ["context", "prompt", "image"])

    def test_telemetry_lookup_by_image_path(self):
        import api.routers.images as images_router
        from api.main import app

        ok = _Resp(200, {"data": [{"b64_json": base64.b64encode(PNG).decode()}]})
        res, svc = self._generate(lambda url, **kw: ok)
        path = res.json()["path"]
        with patch.object(images_router, "storage", svc):
            client = TestClient(app)
            found = client.get("/api/images/telemetry", params={"path": path}).json()
            missing = client.get("/api/images/telemetry", params={"path": "assets/other.png"}).json()
        self.assertTrue(found["found"])
        self.assertEqual(found["telemetry"]["stages"][-1]["id"], "image")
        self.assertNotIn(SECRET, json.dumps(found))
        self.assertEqual(missing, {"found": False, "telemetry": None, "timestamp": None})

    def test_upstream_errors_keep_their_status(self):
        res, _ = self._generate(lambda url, **kw: _Resp(500, {"error": {"message": "boom"}}))
        self.assertEqual(res.status_code, 502)
        self.assertIn("telemetry", res.json())

    @staticmethod
    def _image_stage(res):
        image = res.json()["telemetry"]["stages"][-1]
        sections = {s["id"]: s["content"] for s in image["sections"]}
        return image, json.loads(sections["requests"])["calls"]

    def test_provider_words_replace_fixed_text_and_are_redacted(self):
        echo = {"error": {"message": f"Incorrect API key provided: {SECRET}. Find yours at the dashboard."}}
        res, _ = self._generate(lambda url, **kw: _Resp(401, echo))
        self.assertEqual(res.status_code, 400)
        detail = res.json()["detail"]
        self.assertIn("rejected the API key (401): Incorrect API key provided: [redacted]", detail)
        image, calls = self._image_stage(res)
        self.assertEqual(image["error"], detail)
        self.assertIn("Incorrect API key provided: [redacted]", calls[0]["response_body"])
        self.assertNotIn(SECRET, res.text)

    def test_unexpected_request_shape_reports_the_provider_message(self):
        body = {"detail": [{"loc": ["body", "size"], "msg": "unexpected value; permitted: '512x512'"}]}
        res, _ = self._generate(lambda url, **kw: _Resp(422, body))
        self.assertEqual(res.status_code, 502)
        self.assertIn("Image provider error (422)", res.json()["detail"])
        self.assertIn("permitted: '512x512'", res.json()["detail"])
        _, calls = self._image_stage(res)
        self.assertIn("512x512", calls[0]["response_body"])
        self.assertEqual(calls[0]["json"]["size"], "1024x1024")  # what was sent, side by side

    def test_wrong_url_names_the_url_tried(self):
        class NotFound(_Resp):
            url = "http://img.test/v1/images/generations"
        res, _ = self._generate(lambda url, **kw: NotFound(404, None, headers={"content-type": "text/html"}))
        detail = res.json()["detail"]
        self.assertIn("not found — is this base URL image-capable? Tried http://img.test/v1/images/generations", detail)

    def test_network_errors_keep_their_message(self):
        def boom(url, **kw):
            raise requests.ConnectionError(f"Max retries exceeded with url: /v1/x?key={SECRET} (Connection refused)")
        res, _ = self._generate(boom)
        self.assertEqual(res.status_code, 502)
        image, calls = self._image_stage(res)
        self.assertEqual(calls[0]["error"], "ConnectionError")
        self.assertIn("Connection refused", calls[0]["error_message"])
        self.assertIn("Connection refused", image["error"])
        self.assertNotIn(SECRET, res.text)

    def test_unexpected_exceptions_report_type_and_message(self):
        import api.routers.images as images_router

        class Broken:
            def generate(self, prompt, ref):
                raise KeyError(f"b64 missing near {SECRET}")
        with patch.object(images_router, "get_image_provider", return_value=Broken()):
            res, _ = self._generate(lambda url, **kw: _Resp())
        self.assertEqual(res.status_code, 502)
        self.assertEqual(res.json()["detail"], "Image provider failed (KeyError)")
        image, _ = self._image_stage(res)
        self.assertIn("KeyError: 'b64 missing near [redacted]'", image["error"])
        self.assertNotIn(SECRET, res.text)

    def test_invalid_image_data_shows_what_arrived(self):
        page = base64.b64encode(b"<html><body>Gateway login</body></html>").decode()
        res, _ = self._generate(lambda url, **kw: _Resp(200, {"data": [{"b64_json": page}]}))
        self.assertEqual(res.status_code, 502)
        image, _ = self._image_stage(res)
        self.assertIn("invalid image data", image["error"])
        self.assertIn("<html><body>Gateway login", image["error"])

    def test_validation_errors_have_no_invocation(self):
        res, _ = self._generate(lambda url, **kw: _Resp(), payload={"prompt": ""})
        self.assertEqual(res.status_code, 400)
        self.assertNotIn("telemetry", res.json())


class TestDraftTelemetryEndpoint(unittest.TestCase):
    # harbor.md isn't named in the scene, so the context-selection call runs.
    FILES = [{"path": "characters/elara.md", "name": "elara.md"}, {"path": "lore/harbor.md", "name": "harbor.md"}]

    def _draft(self, replies):
        from api.main import app
        from api.routers import assist, images

        class Client:
            def __init__(self):
                self.n = 0
                self.last_model_used = "llm-x"
                self.last_usage = None

            def generate_to_completion(self, system_prompt, user_prompt, temperature=None, max_tokens=None, timeout=300):
                reply = replies[min(self.n, len(replies) - 1)]
                self.n += 1
                if isinstance(reply, Exception):
                    raise reply
                self.last_usage = {"prompt_tokens": 100 * self.n, "completion_tokens": 10, "total_tokens": 100 * self.n + 10}
                return reply

        settings = {"image_endpoints": {"t": {"provider": "openai-compatible", "model": "dall-e-2"}},
                    "active_image_endpoint": "t"}
        with patch.object(images.storage, "get_settings", return_value=settings), \
             patch.object(images.storage, "list_input_files", return_value=self.FILES), \
             patch.object(images.storage, "read_input_file", side_effect=lambda p: f"desc of {p}"), \
             patch.object(assist, "resolve_simple_assist_client", return_value=Client()), \
             patch.object(assist, "load_simple_prompt", side_effect=lambda name: f"SYSTEM:{name}"):
            return TestClient(app).post("/api/images/prompt", json={
                "text_before": "Elara reached the club.", "guidance": "focus on Elara"})

    def test_draft_returns_context_and_prompt_stages(self):
        res = self._draft(['["lore/harbor.md"]', "Prompt: a woman at a club"])
        self.assertEqual(res.status_code, 200, res.text)
        t = res.json()["telemetry"]
        self.assertEqual(t["kind"], "image_prompt_draft")
        self.assertEqual(t["model"], "llm-x")
        self.assertEqual(t["usage"], {"prompt_tokens": 300, "completion_tokens": 20, "total_tokens": 320})
        self.assertEqual(t["details"]["LLM calls"], 2)
        context, prompt = t["stages"]
        self.assertEqual(context["id"], "context")
        self.assertEqual(context["raw_output"], '["lore/harbor.md"]')
        self.assertEqual(context["details"]["Selection call"], "ran")
        self.assertEqual(context["details"]["Model-picked"], 1)
        self.assertIn("lore/harbor.md", context["sections"][0]["content"])
        self.assertEqual(prompt["id"], "prompt")
        self.assertIn("SYSTEM:image-prompt.md", prompt["system_prompt"])
        self.assertIn("desc of lore/harbor.md", prompt["system_prompt"])
        self.assertIn("focus on Elara", prompt["user_prompt"])
        self.assertEqual(prompt["raw_output"], "Prompt: a woman at a club")
        self.assertEqual(prompt["sections"][0]["content"], res.json()["prompt"])

    def test_empty_draft_is_502_with_telemetry(self):
        res = self._draft(['[]', "   "])
        self.assertEqual(res.status_code, 502)
        t = res.json()["telemetry"]
        self.assertEqual(t["details"]["Status"], "error")
        self.assertEqual(t["stages"][1]["error"], "empty prompt")

    def test_failed_draft_call_is_502_with_telemetry(self):
        res = self._draft(['["lore/harbor.md"]', requests.ConnectionError("refused")])
        self.assertEqual(res.status_code, 502)
        prompt = res.json()["telemetry"]["stages"][1]
        self.assertEqual(prompt["status"], "error")
        self.assertEqual(prompt["raw_output"], "<call failed: ConnectionError: refused>")
        self.assertIn("ConnectionError: refused", res.json()["detail"])

    def test_text_endpoint_error_body_is_reported_redacted(self):
        resp = _Resp(400, {"error": {"message": "context length exceeded; key sk-abcdefghijklmnop invalid"}})
        err = requests.HTTPError("400 Client Error: Bad Request for url: http://llm.test/v1/chat", response=resp)
        res = self._draft(['["lore/harbor.md"]', err])
        prompt = res.json()["telemetry"]["stages"][1]
        self.assertIn("context length exceeded", prompt["error"])
        self.assertIn("http://llm.test/v1/chat", prompt["error"])
        self.assertNotIn("sk-abcdefghijklmnop", res.text)


if __name__ == "__main__":
    unittest.main()
