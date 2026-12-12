"""Imagine prompt drafting: scene excerpt, context matching, length budget."""
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from api.services import image_prompt as ipr


FILES = [
    {"path": "characters/CHARACTERS.md", "description": ""},
    {"path": "characters/elara_vance.md", "description": "Elara Vance. Protagonist, visual artist."},
    {"path": "characters/lena_hayes.md", "description": "Dr. Lena Hayes. Scientist, calm."},
    {"path": "characters/kaelen_rhys.md", "description": "Kaelen Rhys. Critic."},
    {"path": "lore/beach_club_pool.md", "description": "Beach Club Pool. Olympic pool."},
    {"path": "lore/wine_bar.md", "description": "Wine Bar. Dim, narrow."},
    {"path": "styles/cinematic.md", "description": "Cinematic. Prose style."},
    {"path": "chapters/ch1.md", "description": "Chapter 1."},
]


class TestPromptLimit(unittest.TestCase):
    def test_explicit_limit_wins(self):
        self.assertEqual(ipr.prompt_char_limit({"provider": "stability", "max_prompt_chars": 300}), 300)

    def test_known_model_limits(self):
        self.assertEqual(ipr.prompt_char_limit({"provider": "openai-compatible", "model": "dall-e-3"}), 4000)
        self.assertEqual(ipr.prompt_char_limit({"provider": "openai", "model": "DALL-E-2"}), 1000)
        self.assertEqual(ipr.prompt_char_limit({"provider": "stability", "model": ""}), 10000)

    def test_unknown_or_invalid_is_no_limit(self):
        self.assertIsNone(ipr.prompt_char_limit({"provider": "comfyui"}))
        self.assertIsNone(ipr.prompt_char_limit({"provider": "comfyui", "max_prompt_chars": "abc"}))
        self.assertIsNone(ipr.prompt_char_limit(None))

    def test_budget_reserves_room_for_look(self):
        look = "cinematic lighting"
        self.assertEqual(ipr.prompt_budget(300, look), 300 - len(ipr.LOOK_SEPARATOR) - len(look))
        self.assertEqual(ipr.prompt_budget(300, None), 300)
        self.assertIsNone(ipr.prompt_budget(None, look))

    def test_look_too_long_is_an_error(self):
        with self.assertRaises(ValueError):
            ipr.prompt_budget(100, "x" * 90)

    def test_final_prompt_fits_limit(self):
        look = "watercolor, soft pastel palette"
        limit = 120
        budget = ipr.prompt_budget(limit, look)
        long = ", ".join(f"detail number {i}" for i in range(40))
        fitted, trimmed = ipr.fit_to_budget(long, budget)
        self.assertTrue(trimmed)
        from api.services.image_providers import compose_final_prompt
        self.assertLessEqual(len(compose_final_prompt(fitted, look)), limit)
        self.assertFalse(fitted.endswith(","))


class TestExcerpt(unittest.TestCase):
    def test_scene_starts_after_last_break(self):
        text = "Old scene.\n\n***\n\nNew scene one.\n\nNew scene two."
        immediate, earlier, scene = ipr.build_excerpt(text, 10_000)
        self.assertEqual(scene, ["New scene one.", "New scene two."])
        self.assertIn("New scene two.", immediate)
        self.assertIn("Old scene.", earlier)
        self.assertIn("* * *", earlier)

    def test_closest_paragraphs_survive_budget(self):
        paras = [f"Paragraph {i} " + "x" * 50 for i in range(20)]
        immediate, earlier, _ = ipr.build_excerpt("\n\n".join(paras), 400)
        self.assertIn("Paragraph 19", immediate)
        self.assertNotIn("Paragraph 0 ", earlier)
        if earlier:
            self.assertIn("Paragraph 16", earlier)

    def test_insertion_right_after_break_uses_previous_scene(self):
        _, _, scene = ipr.build_excerpt("Before.\n\n***", 1000)
        self.assertEqual(scene, ["Before."])


class TestContextSelection(unittest.TestCase):
    def test_characters_match_first_name_and_lore_by_words(self):
        scene = "Elara dove into the pool at the beach club while Dr. Hayes watched."
        picked = ipr.select_context_files(FILES, scene)
        self.assertIn("characters/elara_vance.md", picked)
        self.assertIn("characters/lena_hayes.md", picked)
        self.assertIn("lore/beach_club_pool.md", picked)
        self.assertNotIn("characters/kaelen_rhys.md", picked)
        self.assertNotIn("lore/wine_bar.md", picked)

    def test_excluded_folders_and_manifests_never_selected(self):
        scene = "Cinematic chapter characters ch1"
        picked = ipr.select_context_files(FILES, scene)
        for p in picked:
            self.assertFalse(p.startswith(("styles/", "chapters/")))
            self.assertNotIn("CHARACTERS.md", p)

    def test_blocked_files_and_folders_skipped(self):
        scene = "Elara and Kaelen at the wine bar."
        picked = ipr.select_context_files(FILES, scene, blocked={"characters/elara_vance.md", "lore/LORE.md"})
        self.assertEqual(picked, ["characters/kaelen_rhys.md"])

    def test_word_boundaries(self):
        self.assertEqual(ipr.select_context_files(FILES, "Elaraine smiled."), [])

    def test_later_mentions_rank_higher(self):
        scene = "Kaelen left. " + "filler " * 50 + "Elara stayed."
        picked = ipr.select_context_files(FILES, scene)
        self.assertEqual(picked[0], "characters/elara_vance.md")


class TestCleanup(unittest.TestCase):
    def test_strips_labels_quotes_and_fences(self):
        self.assertEqual(ipr.clean_model_output('```\nPrompt: "a red door"\n```'), "a red door")
        self.assertEqual(ipr.clean_model_output("**Image Prompt:** a  red\n door"), "a red door")


class TestLookEcho(unittest.TestCase):
    LOOK = "cinematic lighting, dramatic composition, 35mm film look, rich color grade"

    def test_trailing_echo_removed(self):
        p = "A woman on a beach, low angle, cinematic lighting, dramatic composition, 35mm film look, rich color grade"
        self.assertEqual(ipr.strip_look_echo(p, self.LOOK), "A woman on a beach, low angle")

    def test_partial_and_mid_echo_removed_after_sentence(self):
        p = "Two women by a pool. Cinematic lighting, warm dusk sky"
        self.assertEqual(ipr.strip_look_echo(p, self.LOOK), "Two women by a pool. warm dusk sky")

    def test_own_wording_untouched(self):
        p = "dramatic composition of waves, golden light"
        self.assertEqual(ipr.strip_look_echo(p, self.LOOK), p)
        self.assertEqual(ipr.strip_look_echo(p, None), p)


class FakeClient:
    """Replies in order; a single string (or the last reply) repeats."""
    def __init__(self, reply):
        self.replies = list(reply) if isinstance(reply, list) else [reply]
        self.calls = []
        self.timeouts = []

    def generate_to_completion(self, system_prompt, user_prompt, temperature=None, max_tokens=None, timeout=300):
        self.calls.append((system_prompt, user_prompt))
        self.timeouts.append(timeout)
        idx = min(len(self.calls) - 1, len(self.replies) - 1)
        reply = self.replies[idx]
        if isinstance(reply, BaseException):
            raise reply
        return reply


class TestDraftEndpoint(unittest.TestCase):
    def setUp(self):
        from api.main import app
        self.client = TestClient(app)

    def _post(self, settings, reply, body, files=FILES, contents=None):
        from api.routers import assist, images
        fake = FakeClient(reply)
        contents = contents or {}
        with patch.object(images.storage, "get_settings", return_value=settings), \
             patch.object(images.storage, "list_input_files", return_value=files), \
             patch.object(images.storage, "read_input_file", side_effect=lambda p: contents.get(p, f"desc of {p}")), \
             patch.object(assist, "resolve_simple_assist_client", return_value=fake), \
             patch.object(assist, "load_simple_prompt", side_effect=lambda name: f"SYSTEM:{name}"):
            return self.client.post("/api/images/prompt", json=body), fake

    def test_draft_uses_override_provider_limit(self):
        settings = {
            "image_endpoints": {
                "a": {"provider": "openai-compatible", "model": "gpt-image-1"},
                "b": {"provider": "openai-compatible", "model": "dall-e-2"},
            },
            "active_image_endpoint": "a",
        }
        res, _ = self._post(settings, "a quiet room", {"text_before": "A room.", "endpoint_id": "b"})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["limit"], 1000)
        res, _ = self._post(settings, "a quiet room", {"text_before": "A room."})
        self.assertEqual(res.json()["limit"], 32000)
        res, _ = self._post(settings, "x", {"text_before": "A room.", "endpoint_id": "gone"})
        self.assertEqual(res.status_code, 400)

    def test_drafts_with_scene_context_and_look(self):
        settings = {
            "image_endpoints": {"t": {"provider": "openai-compatible", "model": "dall-e-2"}},
            "active_image_endpoint": "t",
        }
        res, fake = self._post(settings, "Prompt: a woman with red hair at a pool, low angle, dusk light",
                               {"text_before": "Earlier.\n\n***\n\nElara reached the pool at the beach club.",
                                "guidance": "focus on Elara", "style_name": "Cinematic"})
        self.assertEqual(res.status_code, 200, res.text)
        data = res.json()
        self.assertEqual(data["prompt"], "a woman with red hair at a pool, low angle, dusk light")
        self.assertEqual(data["limit"], 1000)
        self.assertLess(data["budget"], 1000)
        self.assertIn("characters/elara_vance.md", data["context_files"])
        # Selection step runs first (lore/other candidates remain), then the draft.
        self.assertEqual(len(fake.calls), 2)
        self.assertIn("SYSTEM:image-context.md", fake.calls[0][0])
        system, user = fake.calls[-1]
        self.assertIn("SYSTEM:image-prompt.md", system)
        self.assertIn("ELARA VANCE", system)
        self.assertIn("LOOK", user)
        self.assertIn("cinematic lighting", user)
        self.assertIn("USER_GUIDANCE:\nfocus on Elara", user)
        self.assertIn(f"PROMPT_LIMIT:\n{data['budget']}", user)

    def test_overlong_reply_trimmed_to_budget(self):
        settings = {
            "image_endpoints": {"t": {"provider": "comfyui", "max_prompt_chars": 100}},
            "active_image_endpoint": "t",
        }
        reply = ", ".join(f"phrase {i}" for i in range(60))
        res, _ = self._post(settings, reply, {"text_before": "A room.", "style_name": None})
        data = res.json()
        self.assertTrue(data["trimmed"])
        self.assertLessEqual(len(data["prompt"]), data["budget"])

    def test_look_exceeding_limit_is_400(self):
        settings = {
            "image_endpoints": {"t": {"provider": "comfyui", "max_prompt_chars": 50}},
            "active_image_endpoint": "t",
        }
        res, fake = self._post(settings, "x", {"text_before": "A room.", "style_name": "Cinematic"})
        self.assertEqual(res.status_code, 400)
        self.assertEqual(fake.calls, [])


class TestImageOrigin(unittest.TestCase):
    LOGS = [
        {"timestamp": "1", "path": "assets/generated/a.png", "prompt": "a red door", "style": "Cinematic", "reference_path": None},
        {"timestamp": "2", "path": "assets/generated/b.png", "prompt": "make it night", "style": None, "reference_path": "assets/generated/a.png"},
        {"timestamp": "3", "path": "assets/generated/c.png", "prompt": "add rain", "style": None, "reference_path": "assets/generated/b.png"},
        {"timestamp": "4", "path": "assets/generated/d.png", "prompt": "orphan edit", "style": None, "reference_path": "assets/uploads/gone.png"},
    ]

    def _get(self, path):
        from api.main import app
        from api.routers import images
        with patch.object(images.storage, "get_image_logs", return_value=list(self.LOGS)):
            return TestClient(app).get("/api/images/origin", params={"path": path}).json()

    def test_plain_generation(self):
        data = self._get("assets/generated/a.png")
        self.assertEqual((data["found"], data["prompt"], data["style"], data["edited"]),
                         (True, "a red door", "Cinematic", False))

    def test_follows_imagine_again_chain_to_original(self):
        data = self._get("assets/generated/c.png")
        self.assertEqual((data["prompt"], data["style"], data["edited"]), ("a red door", "Cinematic", True))

    def test_broken_chain_falls_back_to_edit_prompt(self):
        data = self._get("assets/generated/d.png")
        self.assertEqual((data["found"], data["prompt"], data["edited"]), (True, "orphan edit", True))

    def test_unknown_image(self):
        self.assertFalse(self._get("assets/uploads/photo.png")["found"])


class TestSelectionStep(unittest.TestCase):
    FILES = FILES + [
        {"path": "locations/old_mill.md", "description": ""},  # non-standard folder, no manifest
        {"path": "prompts/simple-writer.md", "description": ""},
    ]
    CONTENTS = {
        "locations/old_mill.md": "# The Old Mill\n\nA crumbling stone mill with a moss-green waterwheel.",
        "characters/kaelen_rhys.md": "Kaelen: tall, silver-streaked black hair.",
        "characters/elara_vance.md": "Elara: copper-red waist-length waves.",
    }
    SETTINGS = {"image_endpoints": {}, "active_image_endpoint": None}

    def _post(self, replies, text):
        return TestDraftEndpoint._post(self, self.SETTINGS, replies, {"text_before": text},
                                       files=self.FILES, contents=self.CONTENTS)

    def setUp(self):
        from api.main import app
        self.client = TestClient(app)

    def test_index_covers_any_folder_and_summarizes_manifestless_files(self):
        res, fake = self._post(['[]', 'a prompt'], "Elara pushed open the door.")
        self.assertEqual(res.status_code, 200, res.text)
        index = fake.calls[0][1]
        self.assertIn("locations/old_mill.md — The Old Mill A crumbling stone mill", index)
        self.assertIn("lore/wine_bar.md — Wine Bar. Dim, narrow.", index)
        self.assertIn("ALREADY_SELECTED (named in the scene):\ncharacters/elara_vance.md", index)
        available = index.split("AVAILABLE_FILES:")[1]
        for excluded in ("styles/", "chapters/", "prompts/", "CHARACTERS.md", "elara_vance.md"):
            self.assertNotIn(excluded, available)

    def test_model_picks_unnamed_place_and_pronoun_character(self):
        res, fake = self._post(['["locations/old_mill.md", "kaelen_rhys.md", "made_up.md"]', 'a prompt'],
                               "Elara pushed open the creaking door. He was already inside.")
        files = res.json()["context_files"]
        self.assertEqual(files, ["characters/elara_vance.md", "characters/kaelen_rhys.md", "locations/old_mill.md"])
        system = fake.calls[-1][0]
        self.assertIn("moss-green waterwheel", system)
        self.assertIn("silver-streaked black hair", system)

    def test_unparseable_selection_falls_back_to_name_matches(self):
        res, _ = self._post(['I think the mill is relevant.', 'a prompt'], "Elara pushed open the door.")
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["context_files"], ["characters/elara_vance.md"])

    def test_no_selection_call_when_nothing_left_to_pick(self):
        files = [{"path": "characters/elara_vance.md", "description": "Elara Vance."}]
        res, fake = TestDraftEndpoint._post(self, self.SETTINGS, "a prompt", {"text_before": "Elara smiled."},
                                            files=files, contents=self.CONTENTS)
        self.assertEqual(len(fake.calls), 1)


class TestDefaultPrompt(unittest.TestCase):
    def test_bundled_prompt_is_safe_for_work(self):
        folder = Path(__file__).resolve().parents[1] / "prompts"
        text = (folder / ipr.PROMPT_FILE).read_text(encoding="utf-8")
        self.assertIn("SAFE FOR WORK: This rule overrides every other rule", text)
        for term in ("bra size", "breasts", "nipples", "genitals", "Include ALL visual details from"):
            self.assertNotIn(term, text)


class TestParseSelection(unittest.TestCase):
    PATHS = ["lore/wine_bar.md", "locations/old_mill.md"]

    def test_cap_keeps_all_characters_and_top_other_files(self):
        picked = ["lore/a.md", "characters/x.md", "lore/b.md", "lore/c.md", "lore/d.md", "characters/y.md"]
        self.assertEqual(ipr.cap_selection(picked),
                         ["lore/a.md", "characters/x.md", "lore/b.md", "lore/c.md", "characters/y.md"])

    def test_formats(self):
        self.assertEqual(ipr.parse_selection('```json\n["lore/wine_bar.md"]\n```', self.PATHS), ["lore/wine_bar.md"])
        self.assertEqual(ipr.parse_selection('{"files": ["old_mill"]}', self.PATHS), ["locations/old_mill.md"])
        self.assertEqual(ipr.parse_selection('[]', self.PATHS), [])
        self.assertEqual(ipr.parse_selection('nope', self.PATHS), [])
        self.assertEqual(ipr.parse_selection('["ghost.md", "wine_bar.md", "wine_bar.md"]', self.PATHS), ["lore/wine_bar.md"])


class TestDraftDeadline(TestDraftEndpoint):
    SETTINGS = {
        "image_endpoints": {"t": {"provider": "openai-compatible", "model": "dall-e-2"}},
        "active_image_endpoint": "t",
    }
    BODY = {"text_before": "Elara reached the pool at the beach club."}

    def test_both_calls_share_one_deadline_under_the_browser_timeout(self):
        from api.routers import images
        res, fake = self._post(self.SETTINGS, "a pool at dusk", self.BODY)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(len(fake.timeouts), 2)
        self.assertLessEqual(fake.timeouts[0], images._SELECTION_TIMEOUT_S)
        self.assertLessEqual(fake.timeouts[1], images._DRAFT_DEADLINE_S)
        self.assertLess(images._DRAFT_DEADLINE_S, 300)  # ui/src/lib/media.ts draftImagePrompt

    def test_selection_failure_falls_back_to_name_matches(self):
        import requests
        res, fake = self._post(self.SETTINGS, [requests.ConnectionError("down"), "a pool at dusk"], self.BODY)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["prompt"], "a pool at dusk")

    def test_timeout_of_final_call_is_504(self):
        import requests
        res, _ = self._post(self.SETTINGS, ["[]", requests.Timeout("slow")], self.BODY)
        self.assertEqual(res.status_code, 504, res.text)

    def test_deadline_spent_before_final_call_is_504(self):
        from api.routers import images
        clock = iter([0.0, 0.0, images._DRAFT_DEADLINE_S])
        with patch.object(images, "_clock", side_effect=lambda: next(clock, images._DRAFT_DEADLINE_S)):
            res, fake = self._post(self.SETTINGS, "[]", self.BODY)
        self.assertEqual(res.status_code, 504, res.text)
        self.assertEqual(len(fake.calls), 1)  # only the selection step ran


class TestKnownLimits(unittest.TestCase):
    def test_aliases_share_openai_limits(self):
        self.assertEqual(ipr.known_limit("lmstudio", "gpt-image-1"), 32000)
        self.assertEqual(ipr.known_limit("OpenAI", "DALL-E-2"), 1000)
        self.assertIsNone(ipr.known_limit("gemini", "gemini-image"))

    def test_endpoint_serves_the_single_table(self):
        from api.main import app
        data = TestClient(app).get("/api/images/provider-defaults").json()
        self.assertIn({"provider": "stability", "model_contains": "", "limit": 10000}, data["limits"])
        self.assertEqual(data["aliases"]["local"], "openai-compatible")
        self.assertEqual(data["timeouts"]["defaults"]["comfyui"], 600)
        self.assertLessEqual(data["timeouts"]["max"], 3600)  # ui/src/lib/media.ts GENERATE_TIMEOUT_MS

    def test_split_paragraphs_normalizes_crlf(self):
        self.assertEqual(ipr.split_paragraphs("first\r\nline\r\n\r\nsecond\r\rthird"), ["first\nline", "second", "third"])


if __name__ == "__main__":
    unittest.main()
