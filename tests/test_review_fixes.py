"""Unit tests for Phase 3a/3b review bug fixes (B1-B5, M5, M7)."""
import json
import threading
from types import SimpleNamespace

import pytest

from api.routers import assist
from api.routers.review_threads import THREAD_WALL_CLOCK_S, _thread_limits
from api.services import prompt_files
from api.services.file_storage import FileStorageService
from api.services.review_letter import LetterSection, mechanical_text
from api.services.review_watchdog import HarnessWatchdog, WatchdogLimits


def test_b1_queue_tool_and_codex_populate_parameters_for_watchdog():
    """Distinct MCP/Read calls with different inputs must not trip REPEAT_TOOL_LIMIT."""
    wd = HarnessWatchdog(WatchdogLimits(repeat_tool_limit=3))
    for i in range(4):
        _, ev = assist._queue_tool("margin_search", {"query": f"term-{i}"})
        assert ev["parameters"] == {"query": f"term-{i}"}
        wd.on_tool(ev)
    assert wd.check() is None

    # Identical calls > limit still trip the watchdog
    for _ in range(4):
        _, ev = assist._queue_tool("margin_search", {"query": "same"})
        wd.on_tool(ev)
    assert wd.check() is not None

    # Codex MCP tool calls also carry parameters
    line = json.dumps({
        "type": "item.completed",
        "item": {"type": "mcp_tool_call", "tool": "margin_search", "server": "margin", "arguments": {"query": "alpha"}},
    })
    parsed = assist._parse_codex_line(line, {})
    assert parsed and parsed[0][0] == "tool"
    assert parsed[0][1]["parameters"] == {"query": "alpha"}


def test_b2_is_write_tool_excludes_readonly_mcp_and_native_tools():
    """Read-only agy/MCP tools that carry a path must not trigger Discuss write warnings."""
    readonly_tools = [
        "Read",
        "view_file",
        "grep_search",
        "list_dir",
        "margin_get_sanitized_document",
        "margin_ask_about_document",
        "margin_audit_continuity",
        "margin_search",
        "mcp__margin-nsfw-bridge__margin_get_sanitized_document",
        "margin_record_review_issues",
    ]
    for name in readonly_tools:
        assert assist._is_write_tool(name, "chapters/01.md", "relative_path: chapters/01.md") is False

    # Actual write tools still return True
    assert assist._is_write_tool("Edit", "chapters/01.md", "") is True
    assert assist._is_write_tool("margin_edit_scene", "chapters/01.md", "") is True
    assert assist._is_write_tool("write_to_file", "chapters/01.md", "") is True


def test_b3_harness_sessions_concurrent_writes_are_atomic(tmp_path):
    """Parallel Discuss turns saving harness sessions must not clobber each other or corrupt JSON."""
    fs = FileStorageService(str(tmp_path))
    errors = []

    def worker(idx: int):
        try:
            fs.set_harness_session(f"thr_run__iss_{idx}", "agy", f"sess-{idx}")
        except Exception as e:
            errors.append(e)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert errors == []
    for i in range(12):
        assert fs.get_harness_session(f"thr_run__iss_{i}", "agy") == f"sess-{i}"


def test_b5_prompt_files_allows_review_templates_and_craft_modules(tmp_path, monkeypatch):
    """prompt_files allows root *.md, reviews/*.md, and reviews/craft/*.md, rejecting traversal."""
    monkeypatch.setenv(prompt_files.PROMPTS_DIR_ENV, str(tmp_path))
    prompt_files.write_prompt("root.md", "root")
    prompt_files.write_prompt("reviews/line-edit.md", "line")
    prompt_files.write_prompt("reviews/craft/fiction.md", "craft")

    listed = [e["path"] for e in prompt_files.list_prompts()]
    assert "root.md" in listed
    assert "reviews/line-edit.md" in listed
    assert "reviews/craft/fiction.md" in listed
    assert prompt_files.read_prompt("reviews/line-edit.md") == "line"
    assert prompt_files.read_prompt("reviews/craft/fiction.md") == "craft"

    for bad in ("../escape.md", "reviews/../root.md", "other/file.md", "reviews\\line-edit.md", ".hidden.md"):
        with pytest.raises(prompt_files.InvalidPromptName):
            prompt_files.prompt_path(bad)


def test_m5_mechanical_text_separates_tics_from_repetition():
    """repetition.md has separate `repetition` and `tics` sections; they must not duplicate output."""
    item = lambda text, count: SimpleNamespace(text=text, count=count)
    metrics = SimpleNamespace(
        words=1000, sentences=50, paragraphs=10, target=None,
        tics=[item("nodded", 5)],
        repeated_phrases=[item("in the dark", 4)],
        repeated_words=[item("shadow", 6)],
        repeated_openings=[],
    )
    rep_body = mechanical_text(LetterSection(key="repetition", label="Repetition", to="issues", mechanical=True, words=120), metrics)
    tic_body = mechanical_text(LetterSection(key="tics", label="Known tics", to="issues", mechanical=True, words=120), metrics)
    assert "Known tic" not in rep_body
    assert "shadow" in rep_body
    assert "Known tic" in tic_body
    assert "shadow" not in tic_body


def test_m7_thread_limits_ignores_run_level_wall_clock():
    """Run-level wall_clock_s (15m) must not overwrite the 5m thread default."""
    limits = _thread_limits({"review_watchdogs": {"wall_clock_s": 900}}, "agy")
    assert limits.wall_clock_s == THREAD_WALL_CLOCK_S

    explicit = _thread_limits({"review_watchdogs": {"wall_clock_s": 900, "thread_wall_clock_s": 180}}, "agy")
    assert explicit.wall_clock_s == 180.0
