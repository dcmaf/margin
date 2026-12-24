"""Writing preferences reach every prompt that writes prose, for endpoints, harnesses and the bridge."""
import json
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

import margin_mcp_server as mcp
from api.main import app
from api.routers import assist, review, review_threads
from api.services import writing_preferences as wp
from api.services.file_storage import FileStorageService

RULE = "Never call the lamp a beacon."
CHAPTER = "# One\n\nMara saw the lighthouse.\n\nShe went in.\n"


@pytest.fixture
def st(tmp_path):
    ws = tmp_path / "ws"
    (ws / "chapters").mkdir(parents=True)
    (ws / "prompts").mkdir()
    (ws / "chapters" / "chapter-1.md").write_text(CHAPTER, encoding="utf-8")
    (ws / wp.PREFERENCES_REL).write_text(f"# Writing preferences\n\n- {RULE}\n", encoding="utf-8")
    storage = FileStorageService.__new__(FileStorageService)
    storage.base_dir, storage.workspace_dir, storage.outputs_dir = tmp_path, ws, ws / "outputs"
    storage.settings_path = tmp_path / "settings.json"
    storage.settings_path.write_text("{}", encoding="utf-8")
    return storage


def write(st, text):
    (st.workspace_dir / wp.PREFERENCES_REL).write_text(text, encoding="utf-8")


def test_appended_after_the_prompt(st):
    out = wp.with_preferences("Write well.\n", st.workspace_dir, {})
    assert out.startswith("Write well.\n\nUSER PREFERENCES") and out.endswith(f"- {RULE}")


@pytest.mark.parametrize("text", ["", "# Writing preferences\n\n", "# Title\n<!-- - not yet -->\n"])
def test_nothing_is_added_without_rules(st, text):
    write(st, text)
    assert wp.with_preferences("Write well.\n", st.workspace_dir, {}) == "Write well.\n"


def test_missing_blocked_or_unreadable_file_adds_nothing(st):
    assert wp.load_preferences(st.workspace_dir, {"ignored_ref_files": [wp.PREFERENCES_REL]}) == ""
    (st.workspace_dir / wp.PREFERENCES_REL).write_bytes(b"\xff\xfe\xfa")
    assert wp.load_preferences(st.workspace_dir, {}) == ""
    (st.workspace_dir / wp.PREFERENCES_REL).unlink()
    assert wp.load_preferences(st.workspace_dir, {}) == ""


def test_long_file_is_cut_at_a_line_end(st):
    write(st, "\n".join(f"- rule {i:04d}" for i in range(2000)))
    text = wp.load_preferences(st.workspace_dir, {})
    assert wp.MAX_CHARS - 20 < len(text) <= wp.MAX_CHARS
    assert len(text.splitlines()[-1]) == len("- rule 0000")


def test_endpoint_chat_and_writer(st):
    payload = assist.SimpleAssistRequest(message="Thoughts?", content=CHAPTER)
    with patch("api.routers.assist.storage", st):
        chat, _, _ = assist._compose_chat_prompts(payload, "Thoughts?", include_history=False)
        writer, _ = assist.build_generator_prompts("", "She went in.", "", "Shorten", [], [])
    assert RULE in chat and RULE in writer


@pytest.mark.parametrize("mode", ["chat", "edit"])
def test_harness_chat_and_edit_carry_it_once(st, mode):
    seen = {}

    async def fake_run(argv, cwd, stop_event, queue, extra_env=None):
        seen["prompt"] = (argv.stdin_data or b"").decode("utf-8")
        await queue.put(("chunk", '{"type":"result","result":"Done."}\n'))
        await queue.put(("done", 0))

    with patch("api.routers.assist.storage", st), patch("api.routers.assist.run_harness", side_effect=fake_run), \
         patch("api.services.harness_env.which_harness", return_value="/bin/claude"), \
         patch("api.routers.assist.is_endpoint_configured", return_value=False):
        res = TestClient(app).post("/api/assist/simple", json={
            "message": "Go on", "mode": mode, "harness": "claude-code", "session_id": f"prefs-{mode}",
            "active_file_path": "chapters/chapter-1.md", "content": CHAPTER})
    assert res.status_code == 200
    assert seen["prompt"].count(RULE) == 1


@pytest.mark.parametrize("name", ["review-suggest-endpoint.md", "review-regenerate.md", "harness-review.md"])
def test_review_prompts_that_write_suggestions(st, name):
    with patch("api.routers.review.storage", st):
        assert RULE in review._load_writing_prompt(name)


def test_a_suggestion_prompt_carries_the_preferences_through_the_thread_briefing(st):
    from api.services import review_runs, review_threads as threads
    with patch("api.services.review_threads.storage", st), patch("api.services.review_runs.storage", st):
        review_runs.create_run({"run_id": "rev_pref", "target": "chapters/chapter-1.md"})
        review_runs.save_issues("rev_pref", [{"id": "issue_1", "exact_quote": "She went in."}], [])
        assert threads.harness_briefing("rev_pref", review_runs.get_run("rev_pref"), "issue_1").count(RULE) == 1


def test_review_thread_prompts(st):
    with patch("api.routers.review_threads.storage", st):
        assert RULE in review_threads._with_preferences("Revise the passage.")


def test_bridge_edit_and_draft(st):
    prompts = []

    def fake_llm(messages, **_):
        prompts.append(messages[0]["content"])
        return "She stepped inside."

    with patch.object(mcp, "get_workspace_dir", return_value=st.workspace_dir), \
         patch.object(mcp, "get_margin_settings", return_value={}), \
         patch.object(mcp, "get_active_endpoint_info", return_value=("", "m")), \
         patch.object(mcp, "log_mcp_delegation_event"), patch.object(mcp, "call_llm", side_effect=fake_llm):
        mcp.margin_edit_scene("chapters/chapter-1.md", "She went in.", "Vary it")
        mcp.margin_edit_scene("chapters/chapter-1.md", "FULL_DOCUMENT", "Vary it")
        mcp.margin_draft_scene("chapters/chapter-1.md", "END", "She climbs")
    assert len(prompts) == 3 and all(RULE in p for p in prompts)
