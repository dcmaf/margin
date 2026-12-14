"""Regression tests for the Phase 3a-3d review findings.

Each test reproduces one defect found in review: a stale pre-flush undoing another turn's edit,
MCP issue tools writing to another run, endpoint calls bypassing the per-endpoint queue, host
paths in follow-up errors, and unchecked known-tic paths.
"""
import asyncio
import json
import threading

import pytest

import margin_mcp_server
from api.routers import assist, review as review_router, review_threads as thread_router
from api.services import agent_turn, endpoint_queue as eq, review_runs, review_thread_ops as ops, review_threads as threads
from api.services.file_storage import FileStorageService

RUN_ID = "rev_regress"
OTHER_RUN = "rev_other"


@pytest.fixture
def ws(tmp_path, monkeypatch):
    fs = FileStorageService(str(tmp_path))
    fs.workspace_dir = tmp_path
    fs.outputs_dir = tmp_path / "outputs"
    for mod in (review_runs, threads, ops, assist, agent_turn, thread_router):
        monkeypatch.setattr(mod, "storage", fs)
    (tmp_path / "chapters").mkdir(parents=True, exist_ok=True)
    (tmp_path / "chapters" / "01.md").write_text("She glanced at the door.\n\nHe nodded.\n", encoding="utf-8")
    for run_id in (RUN_ID, OTHER_RUN):
        review_runs.create_run({"run_id": run_id, "template_id": "line-edit", "template_name": "Line edit",
                                "target": "chapters/01.md", "tier": "whole", "harness": "claude-code"})
        review_runs.save_issues(run_id, [{
            "id": "iss_1", "run_id": run_id, "kind": "span", "title": "Door glance", "category": "style",
            "severity": "minor", "diagnosis": "Weak verb.", "chapter": "chapters/01.md",
            "exact_quote": "She glanced at the door.", "status": "pending",
        }], [])
    return fs


# ---------------------------------------------------------------------------
# Pre-flush after a queued write lease
# ---------------------------------------------------------------------------

def test_preflush_skips_when_the_file_changed_while_the_turn_waited(ws):
    path = ws.workspace_dir / "chapters" / "01.md"
    seen = thread_router._disk_text("chapters/01.md")  # what was on disk when the turn was sent
    # While this turn waited for the lease, another thread's Apply rewrote the chapter
    path.write_text("She looked at the door.\n\nHe nodded.\n", encoding="utf-8")
    stale_buffer = "She glanced at the door.\n\nHe nodded.\n\nNew typing.\n"

    assert thread_router._preflush("chapters/01.md", stale_buffer, seen) == "skipped"
    assert path.read_text(encoding="utf-8") == "She looked at the door.\n\nHe nodded.\n"


def test_preflush_still_writes_unsaved_text_when_disk_is_unchanged(ws):
    path = ws.workspace_dir / "chapters" / "01.md"
    seen = thread_router._disk_text("chapters/01.md")
    buffer = "She glanced at the door.\n\nHe nodded.\n\nNew typing.\n"

    assert thread_router._preflush("chapters/01.md", buffer, seen) == "written"
    assert path.read_text(encoding="utf-8") == buffer
    assert thread_router._preflush("chapters/01.md", buffer, seen) == "unchanged"


def test_preflush_handles_crlf_buffers_as_unchanged(ws):
    seen = thread_router._disk_text("chapters/01.md")
    crlf = "She glanced at the door.\r\n\r\nHe nodded.\r\n"
    assert thread_router._preflush("chapters/01.md", crlf, seen) == "unchanged"


# ---------------------------------------------------------------------------
# MCP issue tools are bound to the calling session's run
# ---------------------------------------------------------------------------

@pytest.fixture
def mcp_session(ws, monkeypatch):
    monkeypatch.setattr(margin_mcp_server, "_with_mcp_workspace", lambda: ws)

    def use(session_id):
        monkeypatch.setattr(margin_mcp_server, "get_current_session_id", lambda: session_id)
    return use


def _held(run_id):
    return review_runs.get_run(run_id)["held"]


def test_thread_session_cannot_add_issues_to_another_run(mcp_session):
    mcp_session(threads.thread_session_id(RUN_ID, "iss_1"))
    res = json.loads(margin_mcp_server.margin_add_issue(
        run_id=OTHER_RUN, issue={"title": "Stray", "chapter": "chapters/01.md", "exact_quote": "He nodded."}))
    assert res["status"] == "error" and RUN_ID in res["error"]
    assert _held(OTHER_RUN) == []


def test_thread_session_adds_to_its_own_run_when_run_id_is_omitted(mcp_session):
    mcp_session(threads.thread_session_id(RUN_ID, "iss_1"))
    res = json.loads(margin_mcp_server.margin_add_issue(
        issue={"title": "Nod", "chapter": "chapters/01.md", "exact_quote": "He nodded.", "diagnosis": "Flat."}))
    assert res["status"] == "added"
    assert [i["exact_quote"] for i in _held(RUN_ID)] == ["He nodded."]


def test_resolve_and_update_refuse_other_runs_and_unbound_sessions(mcp_session):
    mcp_session(threads.thread_session_id(RUN_ID, "iss_1"))
    assert json.loads(margin_mcp_server.margin_resolve_issue(OTHER_RUN, "iss_1"))["status"] == "error"
    assert json.loads(margin_mcp_server.margin_update_issue(OTHER_RUN, "iss_1", {"diagnosis": "x"}))["status"] == "error"
    assert review_runs.get_run(OTHER_RUN)["issues"][0]["status"] == "pending"

    mcp_session("sess_chat_123")  # a chat session belongs to no run
    assert json.loads(margin_mcp_server.margin_resolve_issue(RUN_ID, "iss_1"))["status"] == "error"
    mcp_session(None)
    assert json.loads(margin_mcp_server.margin_resolve_issue(RUN_ID, "iss_1"))["status"] == "error"
    assert review_runs.get_run(RUN_ID)["issues"][0]["status"] == "pending"


def test_review_run_session_may_resolve_its_own_issues(mcp_session):
    mcp_session(RUN_ID)
    res = json.loads(margin_mcp_server.margin_resolve_issue(RUN_ID, "iss_1", "fixed"))
    assert res.get("status") != "error"
    assert review_runs.get_run(RUN_ID)["issues"][0]["status"] == "resolved"


def test_session_run_binding_does_not_match_run_id_prefixes():
    sid = threads.thread_session_id("rev_a", "iss_1")
    assert margin_mcp_server._session_allows_run(sid, "rev_a")
    assert not margin_mcp_server._session_allows_run(sid, "rev")
    assert not margin_mcp_server._session_allows_run(sid, "rev_ab")


# ---------------------------------------------------------------------------
# Every endpoint caller takes its turn in the per-endpoint queue
# ---------------------------------------------------------------------------

async def _never_disconnected():
    return False


def test_review_endpoint_calls_wait_for_a_thread_turn_holding_the_endpoint(monkeypatch):
    queue = eq.EndpointQueue()
    monkeypatch.setattr(eq, "endpoint_queue", queue)
    monkeypatch.setattr(review_router, "endpoint_queue", queue)
    monkeypatch.setattr(eq, "POLL_SECONDS", 0.01)
    settings = {"active_endpoint": "local"}
    thread_turn = queue.take("local")
    assert queue.try_acquire(thread_turn)
    calls = []

    async def stages():
        calls.append("called")
        yield {"event": "message", "data": json.dumps({"status": "generating"})}

    async def scenario():
        events = []

        async def consume():
            async for ev in review_router._with_endpoint_turn(settings, threading.Event(), None, stages()):
                events.append(json.loads(ev["data"]))

        task = asyncio.create_task(consume())
        await asyncio.sleep(0.05)
        assert calls == []  # the review's model call waits while the thread turn holds the slot
        queue.release(thread_turn)
        await asyncio.wait_for(task, 2)
        return events

    events = asyncio.run(scenario())
    assert events[0] == {"status": "progress", "message": eq.queued_message(1)}
    assert events[-1] == {"status": "generating"} and calls == ["called"]
    # The review released its slot: the next caller gets it at once
    nxt = queue.take("local")
    assert queue.try_acquire(nxt)


def test_stopping_while_queued_releases_the_ticket_and_skips_the_calls(monkeypatch):
    queue = eq.EndpointQueue()
    monkeypatch.setattr(eq, "endpoint_queue", queue)
    monkeypatch.setattr(review_router, "endpoint_queue", queue)
    monkeypatch.setattr(eq, "POLL_SECONDS", 0.01)
    holder = queue.take("local")
    queue.try_acquire(holder)
    stop = threading.Event()
    calls = []

    async def stages():
        calls.append("called")
        yield {"event": "message", "data": "{}"}

    async def scenario():
        async def consume():
            return [ev async for ev in review_router._with_endpoint_turn({"active_endpoint": "local"}, stop, None, stages())]
        task = asyncio.create_task(consume())
        await asyncio.sleep(0.03)
        stop.set()
        return await asyncio.wait_for(task, 2)

    asyncio.run(scenario())
    assert calls == []
    queue.release(holder)
    assert queue.try_acquire(queue.take("local"))  # the abandoned ticket doesn't block the line


def test_simple_assist_route_uses_the_endpoint_queue():
    import inspect
    src = inspect.getsource(assist.simple_assist)
    assert "endpoint_queue.take(endpoint_key(" in src and "endpoint_queue.release(eq_ticket)" in src


# ---------------------------------------------------------------------------
# Follow-up read errors and known-tic paths
# ---------------------------------------------------------------------------

def test_follow_up_read_errors_carry_no_host_paths():
    err = thread_router._read_failure("chapters/02.md", PermissionError(13, "Access is denied", r"C:\Users\someone\ws\chapters\02.md"))
    assert err.status_code == 403 and "Users" not in err.detail and "chapters/02.md" in err.detail
    err = thread_router._read_failure("chapters/02.md", FileNotFoundError("File not found: chapters/02.md"))
    assert err.status_code == 404 and err.detail == "File not found: chapters/02.md"
    err = thread_router._read_failure("chapters/02.md", OSError(5, "I/O error", "/home/someone/ws/chapters/02.md"))
    assert "/home" not in err.detail


def test_known_tic_file_in_a_dot_folder_falls_back_to_the_default(ws):
    settings = ws.workspace_dir / "prompts" / "reviews" / "settings.yaml"
    settings.parent.mkdir(parents=True, exist_ok=True)
    settings.write_text("known_tics_file: .hidden/tics.md\n", encoding="utf-8")
    res = ops.promote_to_known_tic("glanced", ws.workspace_dir)
    assert res["file"] == "prompts/reviews/known-tics.md"
    assert not (ws.workspace_dir / ".hidden").exists()


def test_known_tic_length_is_bounded(ws):
    with pytest.raises(ValueError):
        ops.promote_to_known_tic("word " * 100, ws.workspace_dir)


# ---------------------------------------------------------------------------
# Found by the 3c/3d Playwright suite against the real backend
# ---------------------------------------------------------------------------

def test_call_result_reports_usage_tokens_for_turn_logging():
    """Endpoint Propose/Apply, follow-up apply and recheck log `result.prompt_tokens`; a bare
    CallResult used to raise AttributeError there, failing every such turn after the model replied."""
    from api.services.review_service import CallResult
    result = CallResult()
    assert (result.prompt_tokens, result.completion_tokens) == (0, 0)
    result.usage = {"prompt_tokens": 200, "completion_tokens": "50"}
    assert (result.prompt_tokens, result.completion_tokens) == (200, 50)
    result.usage = {"prompt_tokens": None, "completion_tokens": "n/a"}
    assert (result.prompt_tokens, result.completion_tokens) == (0, 0)


def test_harness_written_paths_are_posix(tmp_path):
    from api.services import harness_turn
    result = harness_turn.HarnessTurnResult()
    line = json.dumps({"type": "assistant", "message": {"content": [
        {"type": "tool_use", "name": "Write", "input": {"file_path": "chapters\chapter-1.md"}},
    ]}})
    harness_turn._line_payloads(result, "claude", line, {}, None)
    assert result.written_paths and all("\\" not in p for p in result.written_paths)
