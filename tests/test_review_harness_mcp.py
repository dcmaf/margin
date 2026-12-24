import json
import os
import tempfile
from pathlib import Path
from unittest.mock import patch, MagicMock

import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.services.file_storage import storage
from api.services.harness_mcp import (
    create_ephemeral_mcp_config,
    cleanup_ephemeral_mcp_config,
    harness_mcp_env,
    is_endpoint_configured,
)
from api.services.harness_registry import HARNESS_DESCRIPTORS
from api.routers.assist import _resolve_harness_argv, _log_simple_assist
from api.services.review_service import parse_review_issues


@pytest.fixture
def test_workspace(tmp_path):
    orig_ws = storage.workspace_dir
    ws_dir = tmp_path / "test_ws"
    ws_dir.mkdir()
    (ws_dir / "chapters").mkdir()
    (ws_dir / "characters").mkdir()
    (ws_dir / "lore").mkdir()

    ch1 = ws_dir / "chapters" / "01.md"
    ch1.write_text("Marcus wore a blue coat.", encoding="utf-8")
    elena = ws_dir / "characters" / "elena.md"
    elena.write_text("Elena always wears black.", encoding="utf-8")

    storage.workspace_dir = ws_dir
    yield ws_dir
    storage.workspace_dir = orig_ws


class TestHarnessMCPReview:
    def test_ephemeral_mcp_config_lifecycle(self, test_workspace):
        """Verify ephemeral MCP config is created outside the workspace and cleanly cleaned up."""
        session_id = "test-session-123"
        cfg_path = create_ephemeral_mcp_config(session_id)

        assert cfg_path.exists()
        # Verify it is in tempdir and NOT inside workspace
        assert not str(cfg_path).startswith(str(test_workspace))

        # Check content
        data = json.loads(cfg_path.read_text(encoding="utf-8"))
        assert "mcpServers" in data
        assert "margin-nsfw-bridge" in data["mcpServers"]
        server_info = data["mcpServers"]["margin-nsfw-bridge"]
        assert "command" in server_info
        assert "margin_mcp_server.py" in server_info["args"][0]

        # Verify cleanup
        cleanup_ephemeral_mcp_config(cfg_path)
        assert not cfg_path.exists()

    def test_each_harness_gets_the_mcp_bridge_in_the_form_it_accepts(self, test_workspace):
        """Only claude has --mcp-config; codex exec rejects unknown flags and opencode run has none."""
        import tomllib

        cfg_path = create_ephemeral_mcp_config("sess-1", harness_id="claude-code")
        spec = json.loads(cfg_path.read_text(encoding="utf-8"))["mcpServers"]["margin-nsfw-bridge"]

        def argv_for(harness_id):
            with patch("api.services.harness_env.which_harness", return_value=f"/bin/{harness_id}"):
                return _resolve_harness_argv(
                    harness_id=harness_id, prompt="test prompt", cwd=str(test_workspace),
                    mode="review", mcp_config_path=str(cfg_path),
                )

        try:
            argv = argv_for("claude-code")
            assert argv[argv.index("--mcp-config") + 1] == str(cfg_path)
            # -p can't answer a permission prompt, so the bridge's tools are pre-approved
            assert "--allowedTools=mcp__margin-nsfw-bridge" in argv
            assert argv.index("--allowedTools=mcp__margin-nsfw-bridge") < argv.index("-p")
            # its MCP tools must be loaded up front, not deferred behind ToolSearch
            assert harness_mcp_env("claude-code", str(cfg_path)) == {"ENABLE_TOOL_SEARCH": "false"}
            assert harness_mcp_env("claude-code", None) == {}

            # codex: -c overrides whose values codex parses as TOML
            argv = argv_for("codex")
            assert "--mcp-config" not in argv
            assert not any(a.startswith("--allowedTools") for a in argv)
            overrides = [argv[i + 1] for i, a in enumerate(argv) if a == "-c"]
            parsed = {}
            for o in overrides:
                key, _, value = o.partition("=")
                assert key.startswith("mcp_servers.margin-nsfw-bridge.")
                parsed[key.rsplit(".", 1)[1]] = tomllib.loads(f"v = {value}")["v"]
            assert parsed["command"] == spec["command"]
            assert parsed["args"] == spec["args"]
            assert parsed["env"] == spec["env"]
            assert parsed["tool_timeout_sec"] == 900
            assert argv.index("-c") < argv.index("-")  # options before the stdin prompt marker
            assert harness_mcp_env("codex", str(cfg_path)) == {}

            # opencode: no flag, inline config in the environment
            argv = argv_for("opencode")
            assert "--mcp-config" not in argv and "-c" not in argv
            env = harness_mcp_env("opencode", str(cfg_path))
            server = json.loads(env["OPENCODE_CONFIG_CONTENT"])["mcp"]["margin-nsfw-bridge"]
            assert server["type"] == "local"
            assert server["command"] == [spec["command"], *spec["args"]]
            assert server["environment"] == spec["env"]
            assert server["timeout"] == 900_000

            # agy discovers the bridge from the workspace .agents directory instead
            argv = argv_for("agy")
            assert "--mcp-config" not in argv and "-c" not in argv
            assert harness_mcp_env("agy", str(cfg_path)) == {}
        finally:
            cleanup_ephemeral_mcp_config(cfg_path)

    def test_parse_review_issues_with_source_ref_and_aliases(self):
        """Verify parse_review_issues handles target_quote and source_ref structures."""
        raw_output = """Here is the editorial review:
```json
[
  {
    "chapter": "chapters/01.md",
    "category": "continuity",
    "target_quote": "Marcus wore a blue coat.",
    "prefix_context": "At sunrise, ",
    "suffix_context": " He walked away.",
    "diagnosis": "Marcus was established as wearing green in Chapter 0.",
    "suggested_replacement": "Marcus wore a green coat.",
    "source_ref": {
      "file": "characters/marcus.md",
      "excerpt": "Signature green coat with silver buttons.",
      "line_hint": 14
    }
  },
  {
    "chapter": "chapters/02.md",
    "category": "voice",
    "exact_quote": "Yeah, whatever.",
    "diagnosis": "Out of character dialogue.",
    "suggested_replacement": "As you wish.",
    "source_ref": "characters/elena.md:42"
  }
]
```
"""
        issues = parse_review_issues(raw_output, max_issues=10)
        assert len(issues) == 2

        # Check first issue with object source_ref
        assert issues[0]["exact_quote"] == "Marcus wore a blue coat."
        assert issues[0]["prefix"] == "At sunrise, "
        assert issues[0]["suffix"] == " He walked away."
        assert issues[0]["source_ref"]["file"] == "characters/marcus.md"
        assert issues[0]["source_ref"]["excerpt"] == "Signature green coat with silver buttons."
        assert issues[0]["source_ref"]["line_hint"] == 14

        # Check second issue with string source_ref
        assert issues[1]["exact_quote"] == "Yeah, whatever."
        assert issues[1]["source_ref"]["file"] == "characters/elena.md"
        assert issues[1]["source_ref"]["line_hint"] == 42

    def test_graceful_degradation_without_endpoint(self, test_workspace):
        """Verify is_endpoint_configured returns False when no endpoint is configured."""
        with patch.object(storage, "get_settings", return_value={"endpoints": {}, "active_endpoint": None}):
            assert is_endpoint_configured() is False

        with patch.object(storage, "get_settings", return_value={"endpoints": {"lm": {"url": "http://localhost:1234/v1"}}, "active_endpoint": "lm", "nsfw_mcp_enabled": True}):
            assert is_endpoint_configured() is True

    def test_harness_review_telemetry_logging(self, test_workspace):
        """Verify review_harness telemetry captures tool calls and duration."""
        tool_calls = [
            {"tool": "margin_audit_timeline", "detail": "chapters", "summary": "chapters"},
            {"tool": "margin_get_sanitized_document", "detail": "chapters/01.md"},
        ]
        log = _log_simple_assist(
            mode="review_harness",
            session_id="test_telemetry",
            system_prompt="system",
            user_prompt="Review chapter 1",
            response="output",
            instruction="Review chapter 1",
            tool_calls=tool_calls,
            model_used="agy:Antigravity",
            duration_s=3.45,
            prompt_tokens=150,
            completion_tokens=250,
            total_tokens=400,
            success=True,
        )

        assert log["mode"] == "review_harness"
        assert log["tool_calls"] == tool_calls
        assert log["total_tokens"] == 400
        assert log["success"] is True

    def test_harness_review_endpoint_execution(self, test_workspace):
        """Test /api/assist/review SSE endpoint in harness mode."""
        client = TestClient(app)

        # Mock run_harness to simulate a harness emitting tool events and trailing JSON
        async def mock_run_harness(argv, cwd, stop_event, queue, *args, **kwargs):
            await queue.put(("chunk", '{"event":"step_update","tool":{"name":"margin_audit_timeline","input":{"folder":"chapters"}}}\n'))
            await queue.put(("chunk", '```json\n[{"chapter":"chapters/01.md","category":"continuity","target_quote":"Marcus wore a blue coat.","diagnosis":"Wrong coat","suggested_replacement":"Marcus wore a green coat.","source_ref":{"file":"characters/marcus.md","excerpt":"Green coat","line_hint":5}}]\n```\n'))
            await queue.put(("done", 0))

        with patch("api.routers.review.run_harness", side_effect=mock_run_harness), \
             patch("api.services.harness_env.which_harness", return_value="/bin/agy"), \
             patch("api.routers.review.is_endpoint_configured", return_value=True):

            res = client.post(
                "/api/assist/review",
                json={
                    "active_file": "chapters/01.md",
                    "message": "Audit continuity",
                    "max_issues": 5,
                    "harness": "agy",
                    "session_id": "test_rev_sse",
                },
            )
            assert res.status_code == 200
            assert "text/event-stream" in res.headers["content-type"]
            body = res.text
            assert "planning" in body
            assert "issues" in body
            assert "Marcus wore a blue coat." in body
            assert "characters/marcus.md" in body
            assert "complete" in body

    def test_harness_startup_error_is_reported(self, test_workspace):
        """A CLI that exits at startup prints plain text the stream parser drops; the error still shows it."""
        client = TestClient(app)

        async def mock_run_harness(argv, cwd, stop_event, queue, *args, **kwargs):
            await queue.put(("chunk", "error: unknown option '--- MARGIN MCP BRIDGE ACTIVE ---\nThe bridge...'\n"))
            await queue.put(("done", 1))

        with patch("api.routers.review.run_harness", side_effect=mock_run_harness), \
             patch("api.services.harness_env.which_harness", return_value="/bin/claude"), \
             patch("api.routers.review.is_endpoint_configured", return_value=True):
            res = client.post(
                "/api/assist/review",
                json={
                    "active_file": "chapters/01.md",
                    "message": "Audit continuity",
                    "harness": "claude-code",
                    "session_id": "test_rev_startup_error",
                },
            )
            body = res.text
            assert "exited with code 1" in body
            assert "unknown option" in body
            assert "no output captured" not in body

    @pytest.mark.parametrize("bridge", [False, True])
    def test_a_fix_the_harness_recorded_is_kept_as_an_idea(self, test_workspace, bridge):
        """The review only finds problems: a fix it recorded anyway is kept as an idea for the suggestion prompt."""
        client = TestClient(app)
        issue = {
            "chapter": "chapters/01.md", "category": "continuity",
            "exact_quote": "Marcus wore a blue coat.", "diagnosis": "Marcus wears green",
            "suggested_replacement": "Marcus wore a green coat.",
            # duplicate of the pick, empty and placeholder entries are dropped
            "alternatives": [
                "Marcus had on his green coat.", "Marcus wore a green coat.", " ",
                "[Unsanitized replacement prose persisted directly to local session issues file]",
                {"exact_quote": "blue coat", "suggested_replacement": "green coat"},
            ],
        }
        session_id = f"test_rev_alts_{int(bridge)}"

        async def mock_run_harness(argv, cwd, stop_event, queue, *args, **kwargs):
            if bridge:
                sessions = test_workspace / "outputs" / "cache" / "review_sessions"
                sessions.mkdir(parents=True, exist_ok=True)
                (sessions / f"{session_id}_issues.json").write_text(
                    json.dumps({"session_id": session_id, "issues": [issue]}), encoding="utf-8"
                )
                await queue.put(("chunk", "Recorded via the bridge.\n```json\n[]\n```\n"))
            else:
                await queue.put(("chunk", f"```json\n{json.dumps([issue])}\n```\n"))
            await queue.put(("done", 0))

        with patch("api.routers.review.run_harness", side_effect=mock_run_harness), \
             patch("api.services.harness_env.which_harness", return_value="/bin/opencode"), \
             patch("api.routers.review.is_endpoint_configured", return_value=bridge):
            res = client.post("/api/assist/review", json={
                "active_file": "chapters/01.md", "message": "Audit continuity",
                "harness": "opencode", "session_id": session_id,
            })

        events = [json.loads(line[len("data: "):]) for line in res.text.splitlines() if line.startswith("data: ")]
        issues = next(e["issues"] for e in events if e.get("status") == "issues")
        assert len(issues) == 1
        assert not issues[0].get("suggested_replacement") and "alternatives" not in issues[0]
        assert issues[0]["suggestion_idea"] == "Marcus wore a green coat."

    def test_bridge_persists_alternatives_and_redacts_explicit_ones_for_the_harness(self, test_workspace):
        import margin_mcp_server

        (test_workspace / "chapters" / "0010.md").write_text(
            "Diana stood completely naked by the tile bench.\n\nAda grabbed her towel.", encoding="utf-8"
        )
        audit = {"issues": [{
            "chapter": "chapters/0010.md", "category": "style", "severity": "minor",
            "exact_quote": "Diana stood completely naked by the tile bench.", "diagnosis": "Tighten.",
            "suggested_replacement": "Diana stood by the tile bench.",
            "alternatives": ["Diana stood naked beside the bench.", "[INTIMATE SCENE: x]"],
        }]}
        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True), \
             patch.object(margin_mcp_server, "get_current_session_id", return_value="rev_alts"), \
             patch.object(margin_mcp_server, "call_review_llm", return_value=json.dumps(audit)) as mock_llm:
            stdio = margin_mcp_server.margin_audit_style_and_prose(chapter_file="chapters/0010.md")
            assert "alternatives" in mock_llm.call_args.kwargs["messages"][0]["content"]
            rec = json.loads(margin_mcp_server.margin_record_review_issues(
                chapter_file="chapters/0010.md",
                issues=[{
                    "category": "continuity", "exact_quote": "Ada grabbed her towel.", "diagnosis": "Shy.",
                    "suggested_replacement": "Ada reached for her towel.",
                    "alternatives": ["Ada fumbled for her towel."],
                }],
            ))

        # the harness never sees the explicit alternative, only that it was saved
        assert "naked" not in stdio
        assert "persisted directly" in stdio
        assert rec["issues"][0]["alternatives"] == ["Ada fumbled for her towel."]
        disk = json.loads(
            (test_workspace / "outputs" / "cache" / "review_sessions" / "rev_alts_issues.json").read_text(encoding="utf-8")
        )["issues"]
        assert disk[0]["alternatives"] == ["Diana stood naked beside the bench."]
        assert disk[1]["alternatives"] == ["Ada fumbled for her towel."]

    def test_selective_paragraph_sanitization(self, test_workspace):
        """Verify paragraph-level selective sanitization preserves non-NSFW paragraphs and distills NSFW ones."""
        import margin_mcp_server
        
        chapter_text = (
            "Marcus walked along the cobblestone road toward the harbor.\n\n"
            "He felt an intense erotic passion as he stripped off his garments and stroked his ballsack and penis.\n\n"
            "The fog rolled across the bay, obscuring the lighthouse."
        )
        ch_file = test_workspace / "chapters" / "02.md"
        ch_file.write_text(chapter_text, encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True), \
             patch.object(margin_mcp_server, "call_llm", return_value="[INTIMATE SCENE: Marcus undresses.]"):
            
            sanitized = margin_mcp_server.margin_get_sanitized_document("chapters/02.md")
            # Paragraph 1 (non-NSFW) preserved verbatim
            assert "Marcus walked along the cobblestone road toward the harbor." in sanitized
            # Paragraph 2 distilled
            assert "[INTIMATE SCENE: Marcus undresses.]" in sanitized
            # Paragraph 3 (non-NSFW) preserved verbatim
            assert "The fog rolled across the bay, obscuring the lighthouse." in sanitized

    def test_single_chapter_audit_enforcement(self, test_workspace):
        """Verify audit tools enforce single-chapter auditing, reject folder arguments, and audit specific chapters."""
        import margin_mcp_server

        (test_workspace / "chapters" / "01.md").write_text("Chapter 1 content with Elena present.", encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "call_llm", return_value="Elena wears black boots."):
            
            # Missing chapter_file returns error rejecting folder scanning
            err_result = margin_mcp_server.margin_audit_physical_continuity("Elena")
            assert "Whole-folder scanning is disabled" in err_result

            # Specifying chapter_file successfully audits that single chapter
            result = margin_mcp_server.margin_audit_physical_continuity("Elena", chapter_file="chapters/01.md")
            assert "Elena wears black boots." in result

    def test_sanitization_logs_strict_session_filtering(self, test_workspace):
        """Verify get_sanitization_logs returns only entries matching the specified session_id, and [] on empty."""
        from api.routers.review import get_sanitization_logs

        logs_dir = test_workspace / "outputs" / "ai_logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        mcp_logs_file = logs_dir / "mcp_sanitizations.json"

        entries = [
            {"id": "entry-1", "session_id": "session-old", "tool": "margin_audit_timeline"},
            {"id": "entry-2", "session_id": "session-current", "tool": "margin_get_sanitized_document"},
        ]
        mcp_logs_file.write_text(json.dumps(entries), encoding="utf-8")

        # Query for session-current -> returns only entry-2
        res_current = get_sanitization_logs(session_id="session-current")
        assert len(res_current) == 1
        assert res_current[0]["id"] == "entry-2"

        # Query for non-existent session -> returns [] (never falls back to old entries)
        res_nonexistent = get_sanitization_logs(session_id="session-nonexistent")
        assert res_nonexistent == []

        # Query without session_id -> returns all entries
        res_all = get_sanitization_logs(session_id=None)
        assert len(res_all) == 2

    def test_fast_prefilter_bypass_telemetry_clean(self, test_workspace):
        """Verify fast prefilter bypass does not synthesize prompt/response or 303-character snippets."""
        import margin_mcp_server

        clean_text = "Marcus walked along the path enjoying the sunny weather."
        ch_file = test_workspace / "chapters" / "clean_chapter.md"
        ch_file.write_text(clean_text, encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True):

            res = margin_mcp_server.margin_get_sanitized_document("chapters/clean_chapter.md")
            assert res == clean_text

            log_file = test_workspace / "outputs" / "ai_logs" / "mcp_sanitizations.json"
            assert log_file.exists()
            entries = json.loads(log_file.read_text(encoding="utf-8"))
            last_entry = entries[-1]
            assert last_entry["bypassed"] is True
            assert last_entry["request_prompt"] == ""
            assert last_entry["response_text"] == ""
            assert "original_snippet" not in last_entry
            assert "sanitized_snippet" not in last_entry

    def test_active_review_session_marker_resolution(self, test_workspace):
        """Verify get_current_session_id resolves session from .active_review_session marker."""
        import margin_mcp_server

        logs_dir = test_workspace / "outputs" / "ai_logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        marker = logs_dir / ".active_review_session"
        marker.write_text("session-marker-456", encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.dict(os.environ, {}, clear=False):
            if "MARGIN_SESSION_ID" in os.environ:
                del os.environ["MARGIN_SESSION_ID"]
            sid = margin_mcp_server.get_current_session_id()
            assert sid == "session-marker-456"

    def test_diff_normalization_smart_quotes(self):
        """Verify curly quotes vs straight quotes are normalized and do not generate false-positive diff lines."""
        import margin_mcp_server

        orig = '“I didn’t expect to see you here,” she whispered.'
        san = '"I didn\'t expect to see you here," she whispered.'

        diff = margin_mcp_server.extract_sanitization_diff(orig, san)
        assert diff["changed_lines_count"] == 0
        assert diff["diff_preview"] == ""

        # Conversely, genuine differences produce diffs
        real_change = '"I definitely expected to see you here," she shouted.'
        diff_real = margin_mcp_server.extract_sanitization_diff(orig, real_change)
        assert diff_real["changed_lines_count"] > 0
        assert "-" in diff_real["diff_preview"]
        assert "+" in diff_real["diff_preview"]

    def test_full_prompt_and_response_preserved_without_truncation(self, test_workspace):
        """Verify prompts and responses greater than 300 characters are preserved in full without 303-char truncation."""
        import margin_mcp_server

        long_prompt = "INSTRUCTION: " + ("Analyze this chapter very carefully. " * 30)
        long_response = "RESPONSE: " + ("Here are detailed observations about the chapter. " * 30)
        assert len(long_prompt) > 800
        assert len(long_response) > 800

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace):
            margin_mcp_server.log_mcp_delegation_event(
                event_id="test_full_prompt_123",
                tool_name="margin_audit_character_voice",
                file_path="chapter-1.md",
                tier="voice_synthesis",
                status="completed",
                model_used="test-model",
                request_prompt=long_prompt,
                response_text=long_response,
                duration_s=1.5,
            )

            log_file = test_workspace / "outputs" / "ai_logs" / "mcp_sanitizations.json"
            assert log_file.exists()
            entries = json.loads(log_file.read_text(encoding="utf-8"))
            entry = next(e for e in entries if e.get("id") == "test_full_prompt_123")

            # Must preserve the complete strings, never truncated to 300 or 303 chars
            assert entry["request_prompt"] == long_prompt
            assert entry["response_text"] == long_response
            assert entry["original_chars"] == len(long_prompt)
            assert entry["sanitized_chars"] == len(long_response)
            # Snippets / previews are completely removed to prevent truncation artifacts
            assert "original_snippet" not in entry
            assert "sanitized_snippet" not in entry

    def test_timeout_telemetry_captures_full_prompt_and_diagnostics(self, test_workspace):
        """Verify failed/timed-out endpoint calls capture the full prompt and informative timeout diagnostics."""
        import margin_mcp_server

        long_prompt_messages = [
            {"role": "system", "content": "You are an auditor with deep domain knowledge."},
            {"role": "user", "content": "CHAPTER CONTENT:\n" + ("Observed line in text.\n" * 40)},
        ]

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch("urllib.request.urlopen", side_effect=TimeoutError("The read operation timed out")):

            with pytest.raises(Exception):
                margin_mcp_server.call_llm(
                    messages=long_prompt_messages,
                    tool_name="margin_audit_physical_continuity",
                    file_path="01.md",
                    tier="physical_synthesis",
                    timeout=5,
                )

            log_file = test_workspace / "outputs" / "ai_logs" / "mcp_sanitizations.json"
            assert log_file.exists()
            entries = json.loads(log_file.read_text(encoding="utf-8"))
            failed_entry = entries[-1]
            assert failed_entry["status"] == "failed"
            assert "Request timed out" in failed_entry["error"]
            # Complete prompt with system and user messages must be preserved
            assert "[SYSTEM]:" in failed_entry["request_prompt"]
            assert "You are an auditor with deep domain knowledge." in failed_entry["request_prompt"]
            assert "[USER]:" in failed_entry["request_prompt"]

    def test_written_file_content_captured_on_disk_writes(self, test_workspace):
        """Verify tools that write to disk (margin_edit_scene, margin_draft_scene) record written_file_content."""
        import margin_mcp_server

        chapter = test_workspace / "chapters" / "editable.md"
        chapter.write_text("Intro section.\n\nTARGET ANCHOR: The hero stood still.\n\nConclusion section.", encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "call_llm", return_value="The hero leaped forward bravely."):

            res = margin_mcp_server.margin_edit_scene(
                relative_path="chapters/editable.md",
                section_anchor="TARGET ANCHOR: The hero stood still.",
                editorial_instruction="Make the hero active.",
            )
            assert "Successfully updated" in res

            updated_disk = chapter.read_text(encoding="utf-8")
            assert "The hero leaped forward bravely." in updated_disk

            log_file = test_workspace / "outputs" / "ai_logs" / "mcp_sanitizations.json"
            assert log_file.exists()
            entries = json.loads(log_file.read_text(encoding="utf-8"))
            write_entry = next(e for e in entries if e.get("written_file_content") is not None)
            assert write_entry["written_file_content"] == updated_disk

    def test_clear_sanitization_cache_and_endpoint(self, test_workspace):
        """Verify clear_sanitization_cache removes persistent cache files and resets memory state."""
        import margin_mcp_server
        from api.routers.review import clear_sanitization_cache_endpoint

        cache_dir = test_workspace / "outputs" / "cache"
        cache_dir.mkdir(parents=True, exist_ok=True)
        cache_file = cache_dir / "sanitizations.json"
        cache_file.write_text(json.dumps({"key1": "cached_text"}), encoding="utf-8")

        logs_dir = test_workspace / "outputs" / "ai_logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        log_file = logs_dir / "mcp_sanitizations.json"
        log_file.write_text(json.dumps([{"id": "ev1"}]), encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace):
            # Test direct python / MCP function
            res = margin_mcp_server.margin_clear_cache()
            assert "cleared successfully" in res.lower()
            assert not cache_file.exists()

        # Re-create cache file and test API endpoint
        cache_file.write_text(json.dumps({"key2": "cached_text2"}), encoding="utf-8")
        with patch("api.routers.review.storage.workspace_dir", test_workspace):
            api_res = clear_sanitization_cache_endpoint()
            assert api_res["status"] == "ok"
            assert not cache_file.exists()
            assert not log_file.exists()

    def test_one_to_one_document_caching_hierarchy(self, test_workspace):
        """Verify sanitization and audit caching creates individual 1-to-1 files under categorized subfolders."""
        import margin_mcp_server

        ch1 = test_workspace / "chapters" / "ch1_romance.md"
        ch1.write_text("Marcus walked outside into the crisp winter air.\n\nHe pulled his coat tight.", encoding="utf-8")

        ch2 = test_workspace / "chapters" / "ch2_erotic.md"
        ch2.write_text("Lena unbuttoned her silk blouse in the candlelit bedroom.\n\nThey embraced passionately.", encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True), \
             patch.object(margin_mcp_server, "call_llm", return_value="[INTIMATE SCENE: Lena and partner embrace]"):

            # 1. Sanitization creates 1-to-1 cache under outputs/cache/sanitizations/
            res1 = margin_mcp_server.margin_get_sanitized_document("chapters/ch1_romance.md")
            cache1 = test_workspace / "outputs" / "cache" / "sanitizations" / "chapters" / "ch1_romance.json"
            assert cache1.exists(), f"Expected cache file at {cache1}"
            data1 = json.loads(cache1.read_text(encoding="utf-8"))
            assert data1["source_file"] == "chapters/ch1_romance.md"
            assert data1["data"] == res1

            res2 = margin_mcp_server.margin_get_sanitized_document("chapters/ch2_erotic.md")
            cache2 = test_workspace / "outputs" / "cache" / "sanitizations" / "chapters" / "ch2_erotic.json"
            assert cache2.exists(), f"Expected cache file at {cache2}"
            data2 = json.loads(cache2.read_text(encoding="utf-8"))
            assert data2["source_file"] == "chapters/ch2_erotic.md"

            # 2. Audits create 1-to-1 cache under outputs/cache/audits/<audit_type>/
            audit_res = margin_mcp_server.margin_audit_physical_continuity(
                character_name="Lena",
                chapter_file="chapters/ch2_erotic.md",
            )
            audit_json = json.loads(audit_res)
            assert audit_json["audit_type"] == "physical_continuity"
            audit_cache = test_workspace / "outputs" / "cache" / "audits" / "physical_lena" / "chapters" / "ch2_erotic.json"
            assert audit_cache.exists(), f"Expected audit cache file at {audit_cache}"
            audit_data = json.loads(audit_cache.read_text(encoding="utf-8"))
            assert audit_data["source_file"] == "chapters/ch2_erotic.md"

            # 3. Cache hit without calling LLM again
            with patch.object(margin_mcp_server, "call_llm", side_effect=RuntimeError("LLM should not be called on cache hit")):
                cached_audit = margin_mcp_server.margin_audit_physical_continuity(
                    character_name="Lena",
                    chapter_file="chapters/ch2_erotic.md",
                )
                assert json.loads(cached_audit)["audit_type"] == "physical_continuity"

    def test_strict_non_replaced_text_invariance_during_sanitization(self, test_workspace):
        """Verify non-explicit text, dialogue, punctuation, and whitespace are 100% byte-for-byte invariant."""
        import margin_mcp_server

        complex_prefix = 'Prologue.\n  "Wait!" she whispered, pausing at the threshold...\n\tIndented dialogue line.\n\n'
        intimate_block = 'He kissed her passionately, unbuttoning her shirt with trembling hands, pulling her naked against him on the bed.'
        complex_suffix = '\n\nAfterward, the rain tapped steadily against the glass.\n"Did you hear that?" he asked softly.'

        full_raw = complex_prefix + intimate_block + complex_suffix
        ch = test_workspace / "chapters" / "delicate_text.md"
        ch.write_bytes(full_raw.encode("utf-8"))

        mock_sanitized_snippet = "[INTIMATE SCENE: Passionate embrace in bedroom]"

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True), \
             patch.object(margin_mcp_server, "call_llm", return_value=mock_sanitized_snippet):

            sanitized_full = margin_mcp_server.margin_get_sanitized_document("chapters/delicate_text.md")

            # Prefix before the intimate block must match 100% byte-for-byte
            assert sanitized_full.startswith(complex_prefix), "Prefix text or whitespace was mutated!"
            # Suffix after the intimate block must match 100% byte-for-byte
            assert sanitized_full.endswith(complex_suffix), "Suffix text or whitespace was mutated!"
            # The middle contains the sanitized placeholder
            assert mock_sanitized_snippet in sanitized_full
            # The intimate explicit phrase is replaced
            assert intimate_block not in sanitized_full

    def test_audit_tools_return_valid_json_on_all_paths(self, test_workspace):
        """Verify all 8 single-chapter audit tools return valid, well-formed JSON on errors, empty hits, and success."""
        import margin_mcp_server

        chapter = test_workspace / "chapters" / "full_audit_test.md"
        chapter.write_text(
            "Marcus met Lena at the Harbor Office at noon.\n"
            "Marcus handed Lena the brass key.\n"
            '"Keep this safe," Marcus said.\n'
            "Marcus adjusted his wool coat and looked out the south window at the stormy docks.\n"
            "Later that night, the clock struck ten.\n",
            encoding="utf-8",
        )

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "call_llm", return_value=json.dumps({"test_result": "ok"})):

            # 1. Invalid / missing argument errors return JSON
            err1 = margin_mcp_server.margin_audit_physical_continuity(character_name="", chapter_file="chapters/full_audit_test.md")
            assert json.loads(err1)["status"] == "failed"
            assert "error" in json.loads(err1)

            err2 = margin_mcp_server.margin_audit_character_voice(character_name="all", chapter_file="chapters/full_audit_test.md")
            assert json.loads(err2)["status"] == "failed"

            # 2. Character / entity not present returns JSON
            absent_phys = margin_mcp_server.margin_audit_physical_continuity(character_name="Zulthor", chapter_file="chapters/full_audit_test.md")
            phys_json = json.loads(absent_phys)
            assert phys_json["present"] is False
            assert phys_json["audit_type"] == "physical_continuity"

            absent_voice = margin_mcp_server.margin_audit_character_voice(character_name="Zulthor", chapter_file="chapters/full_audit_test.md")
            voice_json = json.loads(absent_voice)
            assert voice_json["dialogue_found"] is False

            absent_props = margin_mcp_server.margin_audit_inventory_and_props(character_name="Marcus", prop_name="Excalibur", chapter_file="chapters/full_audit_test.md")
            props_json = json.loads(absent_props)
            assert props_json["found"] is False

            absent_spatial = margin_mcp_server.margin_audit_spatial_logic(location_name="Underground Vault", chapter_file="chapters/full_audit_test.md")
            spatial_json = json.loads(absent_spatial)
            assert spatial_json["location_found"] is False

            # 3. Successful runs of all 8 audit tools return valid JSON
            audit_calls = [
                margin_mcp_server.margin_audit_physical_continuity(character_name="Marcus", chapter_file="chapters/full_audit_test.md"),
                margin_mcp_server.margin_audit_timeline(chapter_file="chapters/full_audit_test.md"),
                margin_mcp_server.margin_audit_knowledge_state(character_name="Marcus", target_topic="key", chapter_file="chapters/full_audit_test.md"),
                margin_mcp_server.margin_audit_character_voice(character_name="Marcus", chapter_file="chapters/full_audit_test.md"),
                margin_mcp_server.margin_audit_inventory_and_props(character_name="Marcus", prop_name="brass key", chapter_file="chapters/full_audit_test.md"),
                margin_mcp_server.margin_audit_relationship_dynamics(character_a="Marcus", character_b="Lena", chapter_file="chapters/full_audit_test.md"),
                margin_mcp_server.margin_audit_spatial_logic(location_name="Harbor Office", chapter_file="chapters/full_audit_test.md"),
                margin_mcp_server.margin_audit_pacing_curve(chapter_file="chapters/full_audit_test.md"),
            ]

            for raw_res in audit_calls:
                parsed = json.loads(raw_res)
                assert isinstance(parsed, dict)
                assert "audit_type" in parsed or "test_result" in parsed

    def test_sanitization_non_sanitized_blocks_strictly_identical(self, test_workspace):
        """Verify that blocks of text that are not sanitized remain 100% byte-for-byte identical,
        preserving punctuation, dialogue quotes (smart/curly quotes), em-dashes, and whitespace."""
        import margin_mcp_server

        paragraph_1 = '“Listen carefully,” Marcus whispered, looking toward the docks—his eyes narrowed. ‘Do you hear that?’'
        paragraph_2 = 'They embraced passionately in the shadows, their naked bodies pressing together as his hands caressed her breasts in intimate ecstasy.'
        paragraph_3 = '“I hear nothing,” Lena replied coolly. “Perhaps it is merely the wind rattling the iron shutters.”'

        full_doc = f"{paragraph_1}\n\n{paragraph_2}\n\n{paragraph_3}\n"

        chap_file = test_workspace / "chapters" / "invariance_test.md"
        chap_file.parent.mkdir(parents=True, exist_ok=True)
        chap_file.write_text(full_doc, encoding="utf-8")

        lore_file = test_workspace / "characters" / "marcus.md"
        lore_file.parent.mkdir(parents=True, exist_ok=True)
        lore_file.write_text(full_doc, encoding="utf-8")

        def mock_call_llm(messages, **kwargs):
            # Simulated model output replacing only the intimate scene
            return "[INTIMATE SCENE: Marcus and Lena embrace in the docks]"

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True), \
             patch.object(margin_mcp_server, "call_llm", side_effect=mock_call_llm):
            
            # Chapter sanitization
            san_chap = margin_mcp_server.margin_get_sanitized_document("chapters/invariance_test.md")
            assert paragraph_1 in san_chap
            assert paragraph_3 in san_chap
            assert "[INTIMATE SCENE:" in san_chap
            # Check byte-for-byte invariance on paragraph 1 & 3
            assert san_chap.startswith(paragraph_1)
            assert san_chap.endswith(paragraph_3 + "\n")

            # Lore document sanitization
            san_lore = margin_mcp_server.margin_get_sanitized_document("characters/marcus.md")
            assert paragraph_1 in san_lore
            assert paragraph_3 in san_lore
            assert san_lore.startswith(paragraph_1)
            assert san_lore.endswith(paragraph_3 + "\n")

    def test_ephemeral_mcp_config_agy_approach_b(self, test_workspace):
        """Verify that Approach B writes ephemeral .agents/mcp_config.json for agy harness and cleans up completely."""
        from api.services.harness_mcp import create_ephemeral_mcp_config, cleanup_ephemeral_mcp_config

        with patch("api.services.harness_mcp.storage.workspace_dir", test_workspace):
            config_path = create_ephemeral_mcp_config("test_session_agy", harness_id="agy")
            assert config_path.exists()
            assert config_path == test_workspace / ".agents" / "mcp_config.json"

            config_data = json.loads(config_path.read_text(encoding="utf-8"))
            assert "mcpServers" in config_data
            assert "margin-nsfw-bridge" in config_data["mcpServers"]
            server_entry = config_data["mcpServers"]["margin-nsfw-bridge"]
            assert "--session-id" in server_entry["args"]
            assert "test_session_agy" in server_entry["args"]

            # Verify cleanup removes config and empty .agents folder
            cleanup_ephemeral_mcp_config(config_path)
            assert not config_path.exists()
            assert not (test_workspace / ".agents").exists()

    def test_antigravitys_shared_bridge_file_stays_until_its_last_user_is_done(self, test_workspace):
        """A thread that ends must not take the bridge from suggestions that are still being written."""
        from api.services.harness_mcp import create_ephemeral_mcp_config, cleanup_ephemeral_mcp_config

        with patch("api.services.harness_mcp.storage.workspace_dir", test_workspace):
            suggestions = create_ephemeral_mcp_config("run", harness_id="agy", read_only=True)
            thread = create_ephemeral_mcp_config("thread", harness_id="agy")
            assert suggestions == thread
            cleanup_ephemeral_mcp_config(thread)
            cleanup_ephemeral_mcp_config(suggestions, stale=True)  # a chat that starts without the bridge
            assert suggestions.exists() and (test_workspace / ".agents/plugins/margin-nsfw-bridge/mcp_config.json").exists()
            cleanup_ephemeral_mcp_config(suggestions)
            assert not (test_workspace / ".agents").exists()

            suggestions.parent.mkdir()  # left behind by a crash
            suggestions.write_text("{}", encoding="utf-8")
            cleanup_ephemeral_mcp_config(suggestions, stale=True)
            assert not suggestions.exists()

    def test_telemetry_prompt_splitting_and_tokens(self, test_workspace):
        """Verify that delegation logs record separate system/user prompts, tokens, and duration_ms."""
        import margin_mcp_server

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace):
            margin_mcp_server.log_mcp_delegation_event(
                event_id="test_split_telemetry_1",
                tool_name="margin_audit_timeline",
                file_path="chapter-1.md",
                tier="timeline_synthesis",
                purpose="Synthesizing timeline audit for chapter-1.md",
                status="completed",
                model_used="test-llm-v1",
                request_prompt="[SYSTEM]:\nYou are an auditor.\n\n[USER]:\nAnalyze chapter-1.",
                system_prompt="You are an auditor.",
                user_prompt="Analyze chapter-1.",
                response_text='{"status": "ok"}',
                start_time="2026-10-09T12:00:00.000Z",
                end_time="2026-10-09T12:00:01.500Z",
                duration_s=1.5,
                duration_ms=1500,
                tokens_in=350,
                tokens_out=120,
                total_tokens=470,
            )

            log_file = test_workspace / "outputs" / "ai_logs" / "mcp_sanitizations.json"
            assert log_file.exists()
            entries = json.loads(log_file.read_text(encoding="utf-8"))
            e = next(entry for entry in entries if entry["id"] == "test_split_telemetry_1")

            assert e["system_prompt"] == "You are an auditor."
            assert e["user_prompt"] == "Analyze chapter-1."
            assert e["purpose"] == "Synthesizing timeline audit for chapter-1.md"
            assert e["tokens_in"] == 350
            assert e["tokens_out"] == 120
            assert e["total_tokens"] == 470
            assert e["duration_ms"] == 1500
            assert e["duration_s"] == 1.5

    def test_extract_sanitization_diff_line_counts(self):
        """Verify extract_sanitization_diff reports accurate line change counts instead of doubled counts."""
        import margin_mcp_server

        orig = "Line 1\nLine 2 explicit action\nLine 3"
        san = "Line 1\nLine 2 [INTIMATE SCENE: Encounter described]\nLine 3"
        diff_info = margin_mcp_server.extract_sanitization_diff(orig, san)
        # Replacing 1 line with 1 line must count as 1 line changed (not 2)
        assert diff_info["changed_lines_count"] == 1
        assert diff_info["additions_count"] == 1
        assert diff_info["deletions_count"] == 1

        # Multi-line replacement (3 lines replaced by 1 tag) -> max(3, 1) = 3 lines changed
        orig_multi = "Line 1\nExplicit part 1\nExplicit part 2\nExplicit part 3\nLine 5"
        san_multi = "Line 1\n[INTIMATE SCENE: Action]\nLine 5"
        diff_multi = margin_mcp_server.extract_sanitization_diff(orig_multi, san_multi)
        assert diff_multi["changed_lines_count"] == 3
        assert diff_multi["deletions_count"] == 3
        assert diff_multi["additions_count"] == 1

    def test_document_diff_suppresses_duration_and_timestamps(self, test_workspace):
        """Verify document_sanitization_diff does not assign duration or timestamps since it's a local diff."""
        import margin_mcp_server

        with patch.dict(os.environ, {"MARGIN_WORKSPACE_DIR": str(test_workspace)}):
            margin_mcp_server.log_mcp_delegation_event(
                event_id="test_doc_diff_suppression_1",
                tool_name="margin_get_sanitized_document",
                file_path="chapters/01-test.md",
                tier="document_sanitization_diff",
                purpose="Document sanitization diff for chapters/01-test.md",
                status="completed",
                model_used="test-llm-v1",
                original_text="Original text",
                sanitized_text="Sanitized text",
                start_time="2026-10-09T12:00:00.000Z",
                end_time="2026-10-09T12:00:01.000Z",
                duration_s=1.0,
                duration_ms=1000,
            )

            log_file = test_workspace / "outputs" / "ai_logs" / "mcp_sanitizations.json"
            assert log_file.exists()
            entries = json.loads(log_file.read_text(encoding="utf-8"))
            e = next(entry for entry in entries if entry["id"] == "test_doc_diff_suppression_1")
            assert e["tier"] == "document_sanitization_diff"
            assert e["start_time"] is None
            assert e["end_time"] is None
            assert e["duration_s"] is None
            assert e["duration_ms"] is None

    def test_nsfw_mcp_settings_option_and_endpoint_configuration(self, test_workspace):
        """Verify is_endpoint_configured honors nsfw_mcp_enabled toggle and endpoint presence."""
        # Case 1: No endpoints
        with patch.object(storage, "get_settings", return_value={"endpoints": {}, "active_endpoint": None, "nsfw_mcp_enabled": True}):
            assert is_endpoint_configured() is False

        # Case 2: Endpoint configured and nsfw_mcp_enabled True
        with patch.object(storage, "get_settings", return_value={
            "endpoints": {"ep1": {"url": "http://localhost:1234/v1", "model": "test-model"}},
            "active_endpoint": "ep1",
            "nsfw_mcp_enabled": True,
        }):
            assert is_endpoint_configured() is True

        # Case 3: Endpoint configured but nsfw_mcp_enabled False
        with patch.object(storage, "get_settings", return_value={
            "endpoints": {"ep1": {"url": "http://localhost:1234/v1", "model": "test-model"}},
            "active_endpoint": "ep1",
            "nsfw_mcp_enabled": False,
        }):
            assert is_endpoint_configured() is False

        # Case 4: Default settings from storage has nsfw_mcp_enabled True
        default_settings = storage.get_settings()
        assert default_settings.get("nsfw_mcp_enabled", True) is True

    def test_review_mode_suppresses_nsfw_directions_when_disabled(self):
        """Verify _suppress_nsfw_endpoint_directions replaces MCP bridge directions with direct inspection."""
        from api.routers.review import _suppress_nsfw_endpoint_directions

        sample_prompt = (
            "You have access to the workspace repository and the `margin-nsfw-bridge` MCP server.\n"
            "DATA ACQUISITION VIA MCP SERVER:\n"
            "1. Call `margin_get_sanitized_document`\n"
            "2. Call `margin_audit_timeline`\n"
            "DATA COMPARISON & TRIANGULATION:\n"
            "Use the JSON-formatted data returned by the MCP tools to perform rigorous, objective comparisons:\n"
            "Explain what data was acquired via MCP tools and what comparisons were made."
        )

        suppressed = _suppress_nsfw_endpoint_directions(sample_prompt)
        assert "`margin-nsfw-bridge`" not in suppressed
        assert "DATA ACQUISITION VIA MCP SERVER:" not in suppressed
        assert "Autonomous Chapter Inspection:" in suppressed
        assert "Perform rigorous, objective comparisons:" in suppressed
        assert "Explain what data was analyzed and what comparisons were made" in suppressed

    def test_mcp_server_implements_review_functions_using_harness_when_endpoint_unavailable(self, test_workspace):
        """Verify MCP server executes review functions via harness fallback when endpoint is disabled or unavailable."""
        import margin_mcp_server

        ch = test_workspace / "chapters" / "01.md"
        ch.write_text("Marcus entered the room quietly. Elena stood near the window.", encoding="utf-8")

        mock_harness_output = json.dumps({
            "chapter": "01.md",
            "character": "Marcus",
            "audit_type": "physical_continuity",
            "contradictions": [],
            "summary": "Audited via harness CLI."
        })

        # When nsfw_mcp_enabled is False, call_review_llm invokes call_harness
        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "get_margin_settings", return_value={"nsfw_mcp_enabled": False, "endpoints": {}, "active_endpoint": None}), \
             patch.object(margin_mcp_server, "call_harness", return_value=mock_harness_output) as mock_h:

            res = margin_mcp_server.margin_audit_physical_continuity("Marcus", chapter_file="chapters/01.md")
            assert mock_h.called
            assert "Audited via harness CLI." in res

        # Clear cache to test fresh execution without previous cache
        margin_mcp_server.clear_sanitization_cache(workspace=test_workspace)

        # When endpoint is not configured (empty settings), call_harness fallback executes
        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "_which_harness", return_value=None), \
             patch.object(margin_mcp_server, "get_margin_settings", return_value={"nsfw_mcp_enabled": True, "endpoints": {}, "active_endpoint": None}):

            res = margin_mcp_server.margin_audit_physical_continuity("Marcus", chapter_file="chapters/01.md")
            assert "Harness review completed" in res

    def test_mcp_server_editing_disabled_when_nsfw_option_disabled(self, test_workspace):
        """Verify margin_edit_scene and margin_draft_scene return error when nsfw_mcp_enabled is False."""
        import margin_mcp_server

        ch = test_workspace / "chapters" / "01.md"
        ch.write_text("Initial chapter content.", encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "get_margin_settings", return_value={"nsfw_mcp_enabled": False}):

            res_edit = margin_mcp_server.margin_edit_scene("chapters/01.md", "Initial", "Rewrite")
            assert "Error: NSFW editing endpoint is disabled in Settings > Harness." in res_edit

            res_draft = margin_mcp_server.margin_draft_scene("chapters/01.md", "Initial", "Beats")
            assert "Error: NSFW editing endpoint is disabled in Settings > Harness." in res_draft

    def test_margin_get_sanitized_document_when_nsfw_option_disabled(self, test_workspace):
        """Verify margin_get_sanitized_document returns raw document without calling call_llm when NSFW option is disabled."""
        import margin_mcp_server

        ch = test_workspace / "chapters" / "01.md"
        raw_text = "Marcus embraced Elena in passion and removed her clothes."
        ch.write_text(raw_text, encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "get_margin_settings", return_value={
                 "nsfw_mcp_enabled": False,
                 "endpoints": {"ep1": {"url": "http://localhost:1234/v1", "model": "local"}},
                 "active_endpoint": "ep1",
             }), \
             patch.object(margin_mcp_server, "call_llm") as mock_llm:

            sanitized = margin_mcp_server.margin_get_sanitized_document("chapters/01.md")
            assert sanitized == raw_text
            assert not mock_llm.called

    def test_settings_runtime_toggle_reflected_without_stale_cache(self, test_workspace, tmp_path):
        """Verify settings changes on disk are immediately reflected without stale in-memory cache."""
        import margin_mcp_server

        settings_file = test_workspace / "settings.json"
        settings_file.write_text(json.dumps({
            "nsfw_mcp_enabled": True,
            "endpoints": {"ep1": {"url": "http://localhost:1234/v1", "model": "local"}},
            "active_endpoint": "ep1",
        }), encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace):
            assert margin_mcp_server.is_mcp_enabled() is True

            # User toggles option while review mode was already selected
            settings_file.write_text(json.dumps({
                "nsfw_mcp_enabled": False,
                "endpoints": {"ep1": {"url": "http://localhost:1234/v1", "model": "local"}},
                "active_endpoint": "ep1",
            }), encoding="utf-8")

            assert margin_mcp_server.is_mcp_enabled() is False

            with patch.object(margin_mcp_server, "call_llm") as mock_llm:
                ch = test_workspace / "chapters" / "01.md"
                ch.write_text("Marcus and Elena.", encoding="utf-8")
                res = margin_mcp_server.margin_get_sanitized_document("chapters/01.md")
                assert res == "Marcus and Elena."
                assert not mock_llm.called

    def test_sanitization_cache_status_and_clear_endpoints(self, test_workspace):
        """Verify GET status and POST clear cache endpoints work on both /api/assist and /api/review without 404."""
        from fastapi.testclient import TestClient
        from api.main import app

        client = TestClient(app)

        with patch("api.routers.review._collect_candidate_dirs", return_value=[test_workspace]), \
             patch("api.routers.assist._collect_candidate_dirs", return_value=[test_workspace], create=True):
            # Initially empty workspace has no cache
            res_status = client.get("/api/assist/sanitization-cache-status")
            assert res_status.status_code == 200
            data = res_status.json()
            assert data["has_cache"] is False
            assert data.get("count", 0) == 0

            # Compatibility route /api/review/sanitization-cache-status also returns 200 (not 404)
            res_compat_status = client.get("/api/review/sanitization-cache-status")
            assert res_compat_status.status_code == 200
            assert res_compat_status.json()["has_cache"] is False

            # Create mock cached items in outputs/cache/sanitizations and outputs/ai_logs
            san_dir = test_workspace / "outputs" / "cache" / "sanitizations"
            san_dir.mkdir(parents=True, exist_ok=True)
            (san_dir / "hash1.txt").write_text("cached content", encoding="utf-8")
            (test_workspace / "outputs" / "ai_logs").mkdir(parents=True, exist_ok=True)
            (test_workspace / "outputs" / "ai_logs" / "mcp_sanitizations.json").write_text(
                json.dumps([{"id": "entry1", "cached": True}]), encoding="utf-8"
            )

            # Status should now indicate has_cache is True
            res_status2 = client.get("/api/assist/sanitization-cache-status")
            assert res_status2.status_code == 200
            data2 = res_status2.json()
            assert data2["has_cache"] is True
            assert data2.get("count", 0) >= 1

            # Clear cache via /api/review/clear-sanitization-cache (verifying no 404)
            res_clear = client.post("/api/review/clear-sanitization-cache")
            assert res_clear.status_code == 200
            clear_data = res_clear.json()
            assert clear_data.get("status") == "ok" or clear_data.get("success") is True

            # Cache status should now be False
            res_status3 = client.get("/api/assist/sanitization-cache-status")
            assert res_status3.status_code == 200
            assert res_status3.json()["has_cache"] is False

    def test_mcp_server_filters_tools_when_nsfw_disabled(self, test_workspace):
        """Verify margin_get_sanitized_document, margin_edit_scene, margin_draft_scene are filtered when NSFW is disabled."""
        import margin_mcp_server

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace):
            # When NSFW enabled
            with patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True):
                tools_enabled = margin_mcp_server.get_available_tools()
                assert "margin_get_sanitized_document" in tools_enabled
                assert "margin_edit_scene" in tools_enabled
                assert "margin_draft_scene" in tools_enabled
                assert "margin_audit_timeline" in tools_enabled

            # When NSFW disabled
            with patch.object(margin_mcp_server, "is_mcp_enabled", return_value=False):
                tools_disabled = margin_mcp_server.get_available_tools()
                assert "margin_get_sanitized_document" not in tools_disabled
                assert "margin_edit_scene" not in tools_disabled
                assert "margin_draft_scene" not in tools_disabled
                assert "margin_audit_timeline" in tools_disabled

    def test_telemetry_reports_cached_responses(self, test_workspace):
        """Verify telemetry correctly records and reports cached responses from MCP tools."""
        import margin_mcp_server

        ch = test_workspace / "chapters" / "01.md"
        raw_text = "Marcus was in the library reading an ancient tome."
        ch.write_text(raw_text, encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True), \
             patch.object(margin_mcp_server, "get_current_session_id", return_value="sess_test_cache"):

            # 1. First call writes to cache
            with patch.object(margin_mcp_server, "call_review_llm", return_value='{"events": ["Marcus reads in library"]}'):
                res1 = margin_mcp_server.margin_audit_timeline(chapter_file="chapters/01.md")
                assert "Marcus reads in library" in res1

            # 2. Second call hits cache and reports cached: True in telemetry log
            with patch.object(margin_mcp_server, "call_review_llm") as mock_llm:
                res2 = margin_mcp_server.margin_audit_timeline(chapter_file="chapters/01.md")
                assert "Marcus reads in library" in res2
                assert not mock_llm.called

            # Check outputs/ai_logs/mcp_sanitizations.json
            log_file = test_workspace / "outputs" / "ai_logs" / "mcp_sanitizations.json"
            assert log_file.exists()
            entries = json.loads(log_file.read_text(encoding="utf-8"))
            cached_entries = [e for e in entries if e.get("cached") or e.get("status") == "cached"]
            assert len(cached_entries) >= 1
            assert cached_entries[-1]["status"] == "cached"
            assert cached_entries[-1]["cached"] is True

    def test_manifest_detection_and_row_level_table_sanitization(self, test_workspace):
        """Verify <subdir>/<SUBDIR_UPPER>.md manifests are classified as manifests (not prose chapters)
        and sanitized row-by-row rather than sending the entire single-newline table as one giant block."""
        import margin_mcp_server

        assert margin_mcp_server._is_manifest_path("chapters/CHAPTERS.md") is True
        assert margin_mcp_server._is_manifest_path("characters/CHARACTERS.md") is True
        assert margin_mcp_server._is_manifest_path("styles/STYLES.md") is True
        assert margin_mcp_server._is_manifest_path("lore/LORE.md") is True
        assert margin_mcp_server._is_manifest_path("factions/FACTIONS.md") is True
        assert margin_mcp_server._is_manifest_path("chapters/0005-Ada-Goes-To-College.md") is False

        table_content = (
            "| File | Summary |\n"
            "| --- | --- |\n"
            "| 0005.md | Ada arrives at college and registers for classes. |\n"
            "| 0010.md | Explicit scene where she is naked and touches her breasts in the shower. |\n"
            "| 0020.md | Study session at the library. |\n"
        )
        chapters_manifest = test_workspace / "chapters" / "CHAPTERS.md"
        chapters_manifest.write_text(table_content, encoding="utf-8")

        captured_blocks = []

        def fake_call_llm(messages, **kwargs):
            user_block = messages[-1]["content"]
            captured_blocks.append((user_block, kwargs.get("tier")))
            return "| 0010.md | [REDACTED: Intimate shower scene] |"

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True), \
             patch.object(margin_mcp_server, "call_llm", side_effect=fake_call_llm):

            sanitized = margin_mcp_server.margin_get_sanitized_document("chapters/CHAPTERS.md")
            # Only the single triggered row was sent to call_llm, with lore_block_sanitization (is_chapter=False)
            assert len(captured_blocks) == 1
            assert "0010.md" in captured_blocks[0][0]
            assert "0005.md" not in captured_blocks[0][0]
            assert captured_blocks[0][1] == "lore_block_sanitization"
            # Non-triggered rows preserved verbatim
            assert "| 0005.md | Ada arrives at college and registers for classes. |" in sanitized
            assert "| 0010.md | [REDACTED: Intimate shower scene] |" in sanitized
            assert "| 0020.md | Study session at the library. |" in sanitized

    def test_margin_get_manifests_discovers_all_manifests_and_unindexed_folders(self, test_workspace):
        """Verify margin_get_manifests discovers standard, user-defined, and unindexed subdirectories."""
        import margin_mcp_server

        (test_workspace / "styles").mkdir(exist_ok=True)
        (test_workspace / "chapters" / "CHAPTERS.md").write_text("| 01.md | Opening chapter |", encoding="utf-8")
        (test_workspace / "characters" / "CHARACTERS.md").write_text("| elena.md | Protagonist |", encoding="utf-8")
        (test_workspace / "styles" / "STYLES.md").write_text("| noir.md | Gritty noir tone |", encoding="utf-8")
        (test_workspace / "lore" / "LORE.md").write_text("| harbor.md | The old docks |", encoding="utf-8")

        # User-defined folder without a manifest file
        factions_dir = test_workspace / "factions"
        factions_dir.mkdir(exist_ok=True)
        (factions_dir / "syndicate.md").write_text("The Harbor Syndicate.", encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True):

            res = margin_mcp_server.margin_get_manifests()
            assert "=== MANIFEST: chapters/CHAPTERS.md ===" in res
            assert "=== MANIFEST: characters/CHARACTERS.md ===" in res
            assert "=== MANIFEST: styles/STYLES.md ===" in res
            assert "=== MANIFEST: lore/LORE.md ===" in res
            assert "=== UNINDEXED SUBDIRECTORY: factions/ (no FACTIONS.md manifest) ===" in res
            assert "factions/syndicate.md" in res

    def test_margin_edit_scene_paragraph_snapping_context_files_and_dedup(self, test_workspace):
        """Verify margin_edit_scene snaps partial-sentence anchors to full paragraphs, injects context_files,
        supports end_anchor, and strips boundary duplicate sentences."""
        import margin_mcp_server

        (test_workspace / "styles").mkdir(exist_ok=True)
        style_file = test_workspace / "styles" / "sensory_close.md"
        style_file.write_text("Use close third-person sensory prose.", encoding="utf-8")

        chapter = test_workspace / "chapters" / "05.md"
        original_doc = (
            "First paragraph setting the scene.\n\n"
            "Ada withdrew from the swim course by noon the next day. At the end of the semester, "
            "she transferred to Wrenfield College, trading communal showers for sorority formals.\n\n"
            "Final paragraph of the chapter."
        )
        chapter.write_text(original_doc, encoding="utf-8")

        captured_prompts = []

        def fake_call_llm(messages, **kwargs):
            captured_prompts.append(messages[-1]["content"])
            # Simulate LLM returning a full replacement paragraph plus an accidental boundary repeat and ".." typo
            return (
                "First paragraph setting the scene. "
                "Ada slammed her laptop shut at noon, the withdrawal confirmation burning on the screen.. "
                "Final paragraph of the chapter."
            )

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "call_llm", side_effect=fake_call_llm):

            # Pass ONLY the first sentence as section_anchor + context_files
            res = margin_mcp_server.margin_edit_scene(
                relative_path="chapters/05.md",
                section_anchor="Ada withdrew from the swim course by noon the next day.",
                editorial_instruction="Make it more show than tell.",
                context_files=["styles/sensory_close.md", "characters/elena.md"],
            )
            assert "Successfully updated" in res
            assert len(captured_prompts) == 1
            user_prompt = captured_prompts[0]
            # Verify context_files were injected with dynamic folder headers
            assert "--- REFERENCE (STYLES): styles/sensory_close.md ---" in user_prompt
            assert "Use close third-person sensory prose." in user_prompt
            assert "--- REFERENCE (CHARACTERS): characters/elena.md ---" in user_prompt

            # Verify the full enclosing paragraph was targeted so the tail ("At the end of the semester...") was replaced, not left behind!
            updated_disk = chapter.read_text(encoding="utf-8")
            assert "At the end of the semester, she transferred to Wrenfield College" not in updated_disk
            assert "Ada slammed her laptop shut at noon, the withdrawal confirmation burning on the screen." in updated_disk
            assert ".." not in updated_disk
            # Boundary sentences not duplicated
            assert updated_disk.count("First paragraph setting the scene.") == 1
            assert updated_disk.count("Final paragraph of the chapter.") == 1

    def test_clean_reasoning_and_sanitization_guard_prevents_cache_poisoning(self, test_workspace):
        """Verify _clean_reasoning_output strips <think>, <|channel|>, custom tags, and leaked meta-instructions,
        and _sanitize_block falls back to sentence-level preservation when a thinking model exhausts tokens."""
        import margin_mcp_server

        # 1. Paired <think> tags
        out1 = margin_mcp_server._clean_reasoning_output("<think>Analyzing block...\nDone.</think>\nClean output text.")
        assert out1 == "Clean output text."

        # 2. Unclosed <think> tag (token exhaustion mid-thought)
        out2 = margin_mcp_server._clean_reasoning_output("<think>Still thinking about how to redact...")
        assert out2 == ""

        # 3. Leaked meta-instruction without opening <think> tag (as seen in rev_c278e2c6)
        leaked = (
            "format requirement from the injected thinking instructions. The system says my reasoning "
            "begins with analysis and the response starts with <think> tag..."
        )
        assert margin_mcp_server._clean_reasoning_output(leaked) == ""
        assert margin_mcp_server._is_corrupted_sanitization(leaked) is True

        # 4. _sanitize_block fallback preserves non-explicit framing sentences when LLM returns leaked reasoning
        raw_para = (
            'Diana adjusted her towel by the bench. "Are you ready for the meet?" she asked. '
            "She stood completely naked beside the shower stall. "
            "Ada nodded and picked up her goggles."
        )
        with patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True), \
             patch.object(margin_mcp_server, "call_llm", return_value=leaked):
            sanitized_para = margin_mcp_server._sanitize_block(raw_para, "chapters/0010.md", is_chapter=True)
            assert "injected thinking instructions" not in sanitized_para
            assert 'Diana adjusted her towel by the bench. "Are you ready for the meet?" she asked.' in sanitized_para
            assert "Ada nodded and picked up her goggles." in sanitized_para
            assert "[INTIMATE SCENE:" in sanitized_para
            assert "naked" not in sanitized_para

        # 5. Poisoned cache entry is automatically invalidated by _read_document_cache
        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace):
            margin_mcp_server._write_document_cache("sanitizations", "chapters/0010.md", "hash123", "model1", leaked)
            assert margin_mcp_server._read_document_cache("sanitizations", "chapters/0010.md", "hash123") is None

    def test_margin_audit_style_and_prose_and_context_aware_review_tools(self, test_workspace):
        """Verify margin_audit_style_and_prose, context_files in margin_ask_about_document/margin_extract_chapter_data,
        and parallel chapter_files batching in margin_extract_chapter_timeline."""
        import margin_mcp_server

        (test_workspace / "styles").mkdir(exist_ok=True)
        (test_workspace / "styles" / "erotica.md").write_text("Focus on emotional tension and grounded sensory detail.", encoding="utf-8")

        ch1 = test_workspace / "chapters" / "0005.md"
        ch1.write_text("Monday morning: Ada arrived on campus and met Coach Miller.", encoding="utf-8")
        ch2 = test_workspace / "chapters" / "0010.md"
        ch2.write_text("Tuesday afternoon: Ada entered the locker room after practice.", encoding="utf-8")

        captured_messages = []

        def fake_review_llm(messages, **kwargs):
            captured_messages.append((kwargs.get("tool_name"), messages[-1]["content"]))
            if kwargs.get("tool_name") == "margin_audit_style_and_prose":
                return json.dumps({
                    "chapter": "chapters/0010.md",
                    "audit_type": "style_and_prose",
                    "style_evaluation": "Conforms to grounded sensory style.",
                    "continuity_evaluation": "Consistent with 0005.md.",
                    "issues": [
                        {
                            "chapter": "chapters/0010.md",
                            "category": "prose",
                            "severity": "minor",
                            "exact_quote": "Ada entered the locker room after practice.",
                            "prefix": "Tuesday afternoon: ",
                            "suffix": "",
                            "diagnosis": "Slightly flat transition.",
                            "suggested_replacement": "Steam drifted past the benches as Ada stepped into the locker room.",
                            "source_ref": {"file": "styles/erotica.md", "excerpt": "Focus on emotional tension and grounded sensory detail."}
                        }
                    ],
                    "summary": "1 minor prose suggestion."
                })
            if kwargs.get("tool_name") == "margin_extract_chapter_timeline":
                return json.dumps({
                    "day_and_date": "Monday" if "0005" in messages[-1]["content"] else "Tuesday",
                    "time_of_day": "Morning",
                    "elapsed_time": "1 hour",
                    "locations": ["Campus"],
                    "characters_present": ["Ada"],
                    "key_events": ["Arrived"]
                })
            return '{"result": "ok"}'

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True), \
             patch.object(margin_mcp_server, "call_review_llm", side_effect=fake_review_llm):

            # 1. margin_audit_style_and_prose with context_files
            audit_res = margin_mcp_server.margin_audit_style_and_prose(
                chapter_file="chapters/0010.md",
                editorial_focus="Check continuity with 0005 and conformance with erotica style.",
                context_files=["styles/erotica.md", "chapters/0005.md"],
            )
            parsed_audit = json.loads(audit_res)
            assert parsed_audit["audit_type"] == "style_and_prose"
            assert len(parsed_audit["issues"]) == 1
            assert parsed_audit["issues"][0]["exact_quote"] == "Ada entered the locker room after practice."
            assert "--- REFERENCE (STYLES): styles/erotica.md ---" in captured_messages[-1][1]
            assert "--- REFERENCE (CHAPTERS): chapters/0005.md ---" in captured_messages[-1][1]

            # 2. margin_ask_about_document with context_files
            margin_mcp_server.margin_ask_about_document(
                relative_path="chapters/0010.md",
                question="Does this match the style guide?",
                context_files=["styles/erotica.md"],
            )
            assert "--- REFERENCE (STYLES): styles/erotica.md ---" in captured_messages[-1][1]

            # 3. Parallel multi-chapter batching in margin_extract_chapter_timeline
            batch_tl = margin_mcp_server.margin_extract_chapter_timeline(
                chapter_files=["chapters/0005.md", "chapters/0010.md"]
            )
            parsed_tl = json.loads(batch_tl)
            assert "chapters" in parsed_tl
            assert parsed_tl["chapters"]["0005.md"]["day_and_date"] == "Monday"
            assert parsed_tl["chapters"]["0010.md"]["day_and_date"] == "Tuesday"

    def test_mcp_instructions_confined_to_enabled_and_direct_execution_when_disabled(self, test_workspace):
        """Verify that when nsfw_mcp_enabled is disabled, all MCP delegation instructions are suppressed
        in both review and edit modes and the harness is instructed to perform all actions directly."""
        from api.routers.review import _suppress_nsfw_endpoint_directions
        from api.services.assist_helpers import load_simple_prompt

        # 1. Check real prompts/harness-review.md when suppressed
        raw_review_prompt = load_simple_prompt("harness-review.md").strip()
        assert "margin_audit_style_and_prose" in raw_review_prompt
        assert "margin_record_review_issues" in raw_review_prompt
        assert "margin_get_manifests" in raw_review_prompt
        assert "margin_search" in raw_review_prompt

        suppressed_review = _suppress_nsfw_endpoint_directions(raw_review_prompt)
        assert "margin_search" not in suppressed_review
        assert "up_to_chapter" not in suppressed_review
        assert "`margin-nsfw-bridge`" not in suppressed_review
        assert "margin_audit_style_and_prose" not in suppressed_review
        assert "margin_record_review_issues" not in suppressed_review
        assert "margin_get_manifests" not in suppressed_review
        assert "margin_extract_" not in suppressed_review
        assert "context_files" not in suppressed_review
        assert "Structured Issues Persistence" not in suppressed_review
        assert "Structured Issues Array (JSON):" in suppressed_review
        assert "Perform all continuity, timeline, character, style conformance, grammar, word choice, and prose/slop analyses directly" in suppressed_review
        assert "OUTPUT SCHEMA:" in suppressed_review

        # 2. Check real prompts/harness-edit.md has no MCP references when nsfw_edit_directive is omitted
        raw_edit_prompt = load_simple_prompt("harness-edit.md").strip()
        assert "margin-nsfw-bridge" not in raw_edit_prompt
        assert "margin_edit_scene" not in raw_edit_prompt
        assert "margin_get_manifests" not in raw_edit_prompt
        assert "Make the edits wherever needed in the workspace." in raw_edit_prompt

    def test_direct_session_issues_file_and_margin_record_review_issues(self, test_workspace):
        """Verify margin_audit_style_and_prose and margin_record_review_issues write unsanitized issues
        directly to outputs/cache/review_sessions/<session_id>_issues.json while returning filter-safe summaries
        to the harness, and review.py reads those unsanitized issues directly."""
        import margin_mcp_server

        ch = test_workspace / "chapters" / "0010.md"
        raw_chapter = (
            "Ada stepped into the warm locker room.\n\n"
            "Diana stood completely naked by the tile bench, her breasts glistening with water droplets.\n\n"
            "Ada looked away quickly and grabbed her towel."
        )
        ch.write_text(raw_chapter, encoding="utf-8")

        def fake_review_llm(messages, **kwargs):
            t_name = kwargs.get("tool_name")
            if t_name == "margin_audit_style_and_prose":
                return json.dumps({
                    "chapter": "chapters/0010.md",
                    "audit_type": "style_and_prose",
                    "style_evaluation": "Strong sensory detail.",
                    "continuity_evaluation": "Consistent.",
                    "issues": [
                        {
                            "chapter": "chapters/0010.md",
                            "category": "style",
                            "severity": "minor",
                            "exact_quote": "Diana stood completely naked by the tile bench, her breasts glistening with water droplets.",
                            "diagnosis": "Tighten sensory phrasing in intimate scene.",
                            "suggested_replacement": "Diana stood naked beside the wet tile bench, steam curling across her breasts.",
                            "source_ref": {"file": "styles/erotica.md", "excerpt": "Ground sensory detail in immediate physical environment."}
                        }
                    ],
                    "summary": "1 intimate style refinement."
                })
            if t_name == "margin_record_review_issues":
                return json.dumps({
                    "issues": [
                        {
                            "chapter": "chapters/0010.md",
                            "category": "continuity",
                            "severity": "major",
                            "exact_quote": "Ada looked away quickly and grabbed her towel.",
                            "diagnosis": "Delegated replacement resolved.",
                            "suggested_replacement": "Ada averted her gaze and reached for the dry cotton towel.",
                            "source_ref": {"file": "characters/ada.md", "excerpt": "Shy demeanor."}
                        }
                    ]
                })
            return '{"issues": []}'

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace), \
             patch.object(margin_mcp_server, "is_mcp_enabled", return_value=True), \
             patch.object(margin_mcp_server, "get_current_session_id", return_value="rev_direct_test"), \
             patch.object(margin_mcp_server, "call_review_llm", side_effect=fake_review_llm) as mock_llm:

            # 1. margin_audit_style_and_prose persists unsanitized quote/replacement to disk but redacts stdio return
            stdio_res = json.loads(margin_mcp_server.margin_audit_style_and_prose(
                chapter_file="chapters/0010.md",
                editorial_focus="Check erotica style",
            ))
            assert stdio_res["recorded_issues_count"] == 1
            # Stdio response to harness must NOT contain explicit words ("naked", "breasts")
            assert "naked" not in json.dumps(stdio_res)
            assert "breasts" not in json.dumps(stdio_res)

            # Local session file on disk MUST contain the 100% verbatim unsanitized quote, prefix, suffix, and replacement
            session_file = test_workspace / "outputs" / "cache" / "review_sessions" / "rev_direct_test_issues.json"
            assert session_file.exists()
            disk_payload = json.loads(session_file.read_text(encoding="utf-8"))
            assert len(disk_payload["issues"]) == 1
            disk_issue_1 = disk_payload["issues"][0]
            assert disk_issue_1["exact_quote"] == "Diana stood completely naked by the tile bench, her breasts glistening with water droplets."
            assert disk_issue_1["suggested_replacement"] == "Diana stood naked beside the wet tile bench, steam curling across her breasts."
            assert disk_issue_1["anchor_verified"] is True
            assert "locker room." in disk_issue_1["prefix"]

            # 2. margin_record_review_issues with a clean verbatim quote and replacement does NOT call LLM
            mock_llm.reset_mock()
            rec_res_clean = json.loads(margin_mcp_server.margin_record_review_issues(
                chapter_file="chapters/0010.md",
                issues=[
                    {
                        "category": "continuity",
                        "severity": "minor",
                        "exact_quote": "Ada stepped into the warm locker room.",
                        "diagnosis": "Locker room was described as chilly in Ch 0005.",
                        "suggested_replacement": "Ada stepped into the drafty locker room.",
                    }
                ],
            ))
            assert not mock_llm.called
            assert rec_res_clean["recorded_count"] == 1

            # 3. margin_record_review_issues with DELEGATE or redacted quote calls unmoderated LLM
            rec_res_del = json.loads(margin_mcp_server.margin_record_review_issues(
                chapter_file="chapters/0010.md",
                issues=[
                    {
                        "category": "continuity",
                        "severity": "major",
                        "exact_quote": "[INTIMATE SCENE: Diana and Ada]",
                        "diagnosis": "Fix towel action.",
                        "suggested_replacement": "DELEGATE",
                    }
                ],
            ))
            assert mock_llm.called
            assert rec_res_del["recorded_count"] == 1

            # Verify all 3 issues are now in the local session file
            disk_payload_after = json.loads(session_file.read_text(encoding="utf-8"))
            assert len(disk_payload_after["issues"]) == 3

    def test_legacy_sanitizations_json_migration_and_placeholder_rejection(self, test_workspace):
        """Verify _read_document_cache migrates valid timeline/lore entries from legacy sanitizations.json
        while rejecting legacy [PRIVATE MOMENT: ...] / [BODY COMPARISON: ...] placeholder rewrites."""
        import hashlib
        import margin_mcp_server

        ch = test_workspace / "chapters" / "0010.md"
        raw_text = "Ada entered the locker room."
        ch.write_text(raw_text, encoding="utf-8")
        h = hashlib.sha256(raw_text.encode("utf-8")).hexdigest()

        cache_dir = test_workspace / "outputs" / "cache"
        cache_dir.mkdir(parents=True, exist_ok=True)
        legacy_file = cache_dir / "sanitizations.json"
        legacy_file.write_text(json.dumps({
            f"tier1:chapters/0010.md:{h}": "Ada entered. [PRIVATE MOMENT: Narrative summary of intimate encounter]",
            f"audit:timeline_markers:0010.md:{h}": '{"day_and_date": "Wednesday"}',
        }), encoding="utf-8")

        with patch.object(margin_mcp_server, "get_workspace_dir", return_value=test_workspace):
            # 1. Poisoned legacy placeholder tag is rejected
            assert margin_mcp_server._read_document_cache("sanitizations", "chapters/0010.md", h) is None

            # 2. Valid legacy timeline extraction is preserved and migrated to 1-to-1 cache
            tl_cached = margin_mcp_server._read_document_cache("audit_facts", "chapters/0010.md", h, subkey="timeline_markers")
            assert tl_cached == '{"day_and_date": "Wednesday"}'
            migrated_file = test_workspace / "outputs" / "cache" / "audit_facts" / "timeline_markers" / "chapters" / "0010.json"
            assert migrated_file.exists()





