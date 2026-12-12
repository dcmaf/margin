"""Issue threads (design 6, phase 3b: Discuss mode).

    POST /api/assist/review/thread                          one thread turn (SSE)
    POST /api/assist/review/thread/{thread_id}/stop         stop a running turn
    GET  /api/assist/review/runs/{run_id}/threads           threads with turns
    GET  /api/assist/review/runs/{run_id}/threads/{issue}   one thread's turns and summary
    POST /api/assist/review/runs/{run_id}/issues            ad-hoc issue from a selection
    GET  /api/assist/review/runs/{run_id}/telemetry/parts/{hash}   a stored prompt part

A harness thread is one resumable harness conversation per issue; an endpoint thread rebuilds
its context every turn (review_thread_context) and waits its turn on the endpoint queue.
"""
from __future__ import annotations

import json
import threading
import time
from datetime import datetime, timezone
from typing import Any, AsyncIterator, Dict, List, Literal, Optional, Sequence

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from api.routers import assist
from api.services import (
    review_changesets as cs,
    review_recheck as recheck,
    review_runs,
    review_templates,
    review_search,
    review_thread_edit as thread_edit,
    review_thread_ops as thread_ops,
    review_threads as threads,
)
from api.services.assist_helpers import load_simple_prompt
from api.services.endpoint_queue import endpoint_key, endpoint_queue, queued_message, wait_for_turn
from api.services.error_text import safe_error
from api.services.file_storage import storage
from api.services.harness_mcp import (
    cleanup_ephemeral_mcp_config,
    clear_shared_session_marker,
    create_ephemeral_mcp_config,
    harness_mcp_env,
    is_endpoint_configured,
    write_shared_session_marker,
)
from api.services.harness_registry import HARNESS_DESCRIPTORS
from api.services.harness_turn import HarnessTurnResult, command_for_log, exit_error, finish_running_tools, stream_harness_turn
from api.services.review_capabilities import lower_tier, review_capabilities
from api.services.review_service import (
    CHARS_PER_TOKEN,
    CallResult,
    RepetitionDetector,
    ThinkingGuard,
    is_context_length_error,
    stream_model_call,
)
from api.services.review_thread_context import (
    SUMMARY_OUT_TOKENS,
    ThreadPrompt,
    build_thread_prompt,
    parse_summary,
    summary_plan,
    summary_text,
    summary_user_prompt,
    thread_budget,
)
from api.services.review_watchdog import HarnessWatchdog, watchdog_limits

router = APIRouter(prefix="/api/assist/review", tags=["review-threads"])

THREAD_WALL_CLOCK_S = 5 * 60.0       # one thread turn (design 10.3)
ENDPOINT_TURN_TIMEOUT_S = 300.0
SUMMARY_TIMEOUT_S = 120.0
CONTEXT_RETRY_FACTOR = 0.6           # shrink window on context-length retry (matches review.py)

# Running turns by thread session id: one turn per thread at a time, and the stop endpoint's handle
_active: Dict[str, threading.Event] = {}
_active_lock = threading.Lock()


class ReviewThreadRequest(BaseModel):
    run_id: str
    issue_id: str                                   # "general" for the General thread
    message: str = Field(..., max_length=threads.MAX_MESSAGE_CHARS)
    selected_text: Optional[str] = Field(None, max_length=threads.MAX_SELECTION_CHARS)
    harness: Optional[str] = None                   # None / "none" / "api": the active endpoint
    mode: Literal["discuss", "propose", "apply"] = "discuss"
    content: Optional[str] = None                   # unsaved editor text of `active_file`
    active_file: Optional[str] = None


class AdhocIssueRequest(BaseModel):
    file: str
    prefix: str = ""
    exact_quote: str = Field(..., max_length=threads.MAX_SELECTION_CHARS)
    suffix: str = ""
    note: str = Field("", max_length=2000)
    title: str = Field("", max_length=200)


def _sse(payload: Dict[str, Any]) -> Dict[str, str]:
    return {"event": "message", "data": json.dumps(payload)}


def _harness_id(harness: Optional[str]) -> Optional[str]:
    return harness if harness and harness not in ("none", "api") else None


def _load_run(run_id: str) -> Dict[str, Any]:
    try:
        review_runs.validate_run_id(run_id)
        return review_runs.get_run(run_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except review_runs.RunNotFound:
        raise HTTPException(status_code=404, detail="Review run not found.")


def _issue_or_404(run: Dict[str, Any], key: str) -> Optional[Dict[str, Any]]:
    try:
        threads.validate_issue_key(key)
        return threads.find_issue(run, key)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except threads.ThreadNotFound:
        raise HTTPException(status_code=404, detail="Issue not found in this run.")


def _claim(sid: str) -> threading.Event:
    with _active_lock:
        if sid in _active:
            raise HTTPException(status_code=409, detail="This thread is already answering; wait for it or stop it.")
        event = threading.Event()
        _active[sid] = event
        return event


def _release(sid: str) -> None:
    with _active_lock:
        _active.pop(sid, None)


def _disk_text(active_file: Optional[str]) -> Optional[str]:
    """The open file as it is on disk now (None when it can't be read), LF-normalized."""
    if not active_file or not active_file.lower().endswith(".md"):
        return None
    try:
        return storage.read_input_file(active_file).replace("\r\n", "\n")
    except (OSError, ValueError):
        return None


PREFLUSH_SKIPPED_MESSAGE = (
    "Your open file changed on disk while this turn waited, so your unsaved text was not written "
    "over it; the turn reads the file as it is now."
)


def _preflush(active_file: Optional[str], content: Optional[str], seen_on_disk: Optional[str] = None) -> str:
    """Write the editor's unsaved text first, so the turn reads what the author sees.

    `content` is the editor text from when the author pressed Send, and `seen_on_disk` is the file
    as it was on disk then. A writing turn can wait minutes for the write lease; if another turn
    (or the author) changed the file meanwhile, writing the old buffer would silently undo that
    change, so the flush is skipped. Returns "written", "unchanged", "skipped" or "none".
    """
    if not active_file or content is None or not active_file.lower().endswith(".md"):
        return "none"
    text = content.replace("\r\n", "\n")
    try:
        current = storage.read_input_file(active_file).replace("\r\n", "\n")
    except FileNotFoundError:
        current = None
    except (OSError, ValueError) as e:
        print(f"[Review thread] pre-flush skipped: {type(e).__name__}")
        return "none"
    if current == text:
        return "unchanged"
    if seen_on_disk is not None and current != seen_on_disk:
        return "skipped"
    try:
        storage.update_input_file(active_file, text)
    except (OSError, ValueError) as e:
        print(f"[Review thread] pre-flush skipped: {type(e).__name__}")
        return "none"
    return "written"


def _read_failure(rel: str, exc: BaseException) -> HTTPException:
    """A path-free error for a workspace file that could not be read (no absolute host paths)."""
    if isinstance(exc, FileNotFoundError):
        return HTTPException(status_code=404, detail=f"File not found: {rel}")
    if isinstance(exc, PermissionError) or "Access denied" in str(exc):
        return HTTPException(status_code=403, detail=f"Access denied: {rel}")
    return HTTPException(status_code=400, detail=f"Could not read {rel}: {safe_error(exc)}")


def _turn_record(req: ReviewThreadRequest, **fields: Any) -> Dict[str, Any]:
    record = {
        "mode": req.mode,
        "message": req.message.strip(),
        "selected_text": (req.selected_text or "").strip() or None,
    }
    record.update(fields)
    if isinstance(record.get("reply"), str):
        record["reply"] = record["reply"][: threads.MAX_REPLY_CHARS]
    return record


def _finish(run_id: str, key: str, record: Dict[str, Any]) -> Dict[str, Any]:
    """Store the turn and link the issue; returns the `thread_done` payload."""
    stored = threads.append_turn(run_id, key, record)
    issue = None
    try:
        issue = threads.mark_in_discussion(run_id, key)
    except (review_runs.RunNotFound, threads.ThreadNotFound, ValueError) as e:
        print(f"[Review thread] issue not updated: {type(e).__name__}")
    return {"status": "thread_done", "issue_id": key, "turn": stored, "issue": issue}


# ---------------------------------------------------------------------------
# Harness turns
# ---------------------------------------------------------------------------

DISCUSS_BRIDGE_DIRECTIVE = (
    "--- MARGIN MCP BRIDGE ---\n"
    "The `margin-nsfw-bridge` MCP server is active. To read story files use `margin_get_manifests()`, "
    "`margin_get_sanitized_document(relative_path)` and `margin_search(query)`. This is a Discuss turn: "
    "do NOT call `margin_edit_scene` or `margin_draft_scene`, and do not write files any other way.\n"
    "-------------------------------\n\n"
)

WRITE_BRIDGE_DIRECTIVE = (
    "--- MARGIN MCP BRIDGE ---\n"
    "The `margin-nsfw-bridge` MCP server is active. To read story files use `margin_get_manifests()`, "
    "`margin_get_sanitized_document(relative_path)` and `margin_search(query)`. For intimate or sensitive "
    "scene prose changes, use `margin_edit_scene`; for other files you may edit directly.\n"
    "-------------------------------\n\n"
)


NATIVE_BRIDGE_DIRECTIVE = (
    "--- MARGIN MCP BRIDGE (SEARCH & ISSUES) ---\n"
    "The `margin-nsfw-bridge` MCP server is active with its search and issue tools only: `margin_get_manifests()`, "
    "`margin_search(query, up_to_chapter=...)`, `margin_add_issue`, `margin_update_issue` and `margin_resolve_issue`. "
    "Read and edit story files with your own tools.\n"
    "-------------------------------------------\n\n"
)


def _bridge_directive(mode: str, endpoint: bool) -> str:
    if not endpoint:
        return NATIVE_BRIDGE_DIRECTIVE
    return DISCUSS_BRIDGE_DIRECTIVE if mode == "discuss" else WRITE_BRIDGE_DIRECTIVE


def _thread_limits(settings: Dict[str, Any], harness_id: str):
    limits = watchdog_limits(settings, harness_id, wall_clock_s=THREAD_WALL_CLOCK_S)
    # Run-level wall_clock_s (default 15m) must not override the 5m thread default;
    # only an explicit thread_wall_clock_s setting overrides it.
    limits.wall_clock_s = THREAD_WALL_CLOCK_S
    raw = settings.get("review_watchdogs") if isinstance(settings.get("review_watchdogs"), dict) else {}
    layers = [raw, raw.get(harness_id) if isinstance(raw.get(harness_id), dict) else {}]
    for layer in layers:
        try:
            value = float(layer.get("thread_wall_clock_s") or 0)
        except (TypeError, ValueError):
            value = 0
        if value > 0:
            limits.wall_clock_s = value
    return limits


def _harness_prompt(run_id: str, run: Dict[str, Any], key: str, req: ReviewThreadRequest,
                    resume_id: Optional[str], turns: List[Dict[str, Any]], bridge: bool, endpoint: bool = True):
    briefing = "" if resume_id else threads.harness_briefing(run_id, run, key)
    changed = threads.changed_since(turns[-1].get("at")) if (resume_id and turns) else []
    message = threads.turn_message(req.mode, req.message, req.selected_text, changed)
    directive = _bridge_directive(req.mode, endpoint) if bridge else ""
    prompt = "\n\n".join(p for p in (directive.strip(), briefing, message) if p)
    logged, parts = threads.logged_prompt(run_id, [
        ("bridge", directive.strip(), True), ("briefing", briefing, True), ("message", message, False),
    ])
    return prompt, logged, parts


def _lease_label(run: Dict[str, Any], key: str) -> str:
    issue = threads.find_issue(run, key)
    if issue and (issue.get("title") or issue.get("category")):
        return str(issue.get("title") or issue.get("category"))
    return "General" if key == "general" else key


def _log_changeset_capture(req: ReviewThreadRequest, key: str, sid: str, manifest: Dict[str, Any], tier: str) -> None:
    """Zero-token computed telemetry entry for a captured changeset (design 11.1)."""
    files = [f["path"] for f in (manifest.get("files") or [])]
    assist._log_simple_assist(
        mode="review_thread",
        session_id=sid,
        system_prompt="",
        user_prompt="",
        response=f"Captured changeset {manifest['id']} ({len(files)} file(s): {', '.join(files)})",
        instruction=req.message,
        success=True,
        model_used="computed",
        run_id=req.run_id,
        issue_id=key,
        thread_id=sid,
        stage="changeset",
        tier=tier,
        changeset_ids=[manifest["id"]],
        computed=True,
    )


def _discuss_capture_args(req: ReviewThreadRequest, result: HarnessTurnResult) -> Dict[str, Any]:
    """Capture options for Discuss turns, which hold no lease: ignore the author's own saves."""
    if req.mode != "discuss":
        return {}
    return {"exclude_own_saves": True, "written_paths": list(result.written_paths or [])}


async def _harness_turn(req: ReviewThreadRequest, run: Dict[str, Any], key: str, harness_id: str,
                        stop: threading.Event, request: Request) -> AsyncIterator[Dict[str, str]]:
    run_id = req.run_id
    seen_on_disk = _disk_text(req.active_file)  # before any lease wait (see _preflush)
    sid = threads.thread_session_id(run_id, key)
    settings = storage.get_settings()
    workspace = str(storage.workspace_dir.resolve())
    mcp_cfg = None
    started = time.perf_counter()
    turns = threads.load_turns(run_id, key)
    turn_num = len(turns) + 1
    yield _sse({"status": "thread_start", "issue_id": key, "thread_id": sid, "turn": turn_num})
    needs_lease = req.mode in ("propose", "apply")
    lease_ticket = cs.workspace_write_lease.take(sid, _lease_label(run, key)) if needs_lease else None
    try:
        if lease_ticket is not None:
            async for ev in cs.wait_for_write_lease(lease_ticket, stop, request.is_disconnected):
                yield _sse(ev)
            if stop.is_set():
                yield _sse(_finish(run_id, key, _turn_record(req, reply="", status="stopped", harness=harness_id, tier="agent")))
                return
        # Pre-flush runs AFTER acquiring the write lease (design 6.4)
        if _preflush(req.active_file, req.content, seen_on_disk) == "skipped":
            yield _sse({"status": "progress", "message": PREFLUSH_SKIPPED_MESSAGE})
        capture = cs.ChangesetCapture(storage.workspace_dir.resolve())
        capture.snapshot_before()
        # The bridge is always attached: without an endpoint it offers search and the issue tools only
        endpoint = is_endpoint_configured()
        try:
            mcp_cfg = create_ephemeral_mcp_config(sid, harness_id=harness_id, native=not endpoint)
        except OSError as e:
            print(f"[Review thread] Could not attach the MCP bridge: {type(e).__name__}")
        bridge = mcp_cfg is not None
        resume_id = storage.get_harness_session(sid, harness_id)
        # Fork optimization (design 6.2): on first turn, fork the review run's session if harness supports fork_flag
        run_session_id = (run.get("run") or {}).get("harness_session_id")
        fork_supported = bool(HARNESS_DESCRIPTORS.get(harness_id, {}).get("fork_flag"))
        use_fork = (not resume_id) and bool(run_session_id) and fork_supported
        effective_resume = run_session_id if use_fork else resume_id
        # Always pass `resume_id` (NOT `effective_resume`) to `_harness_prompt` so a forked
        # first turn still receives the issue JSON, decisions, and scope rules (C1).
        prompt, logged, parts = _harness_prompt(run_id, run, key, req, resume_id, turns, bridge, endpoint)
        argv = assist._resolve_harness_argv(harness_id, prompt, workspace, mode="chat", resume_id=effective_resume,
                                            mcp_config_path=str(mcp_cfg) if mcp_cfg else None, fork=use_fork)
        watchdog = HarnessWatchdog(_thread_limits(settings, harness_id))
        watchdog.bridge = False  # a discussion records no findings, so text volume says nothing
        result = HarnessTurnResult()
        env = {"MARGIN_WORKSPACE_DIR": workspace, "MARGIN_SESSION_ID": sid,
               **harness_mcp_env(harness_id, str(mcp_cfg) if mcp_cfg else None)}
        write_shared_session_marker(sid, storage.workspace_dir)
        try:
            async for event in stream_harness_turn(harness_id, argv, workspace, stop, result, extra_env=env,
                                                   runner=assist.run_harness, watchdog=watchdog,
                                                   is_disconnected=request.is_disconnected):
                if event.get("status") == "tool" and event.get("path"):
                    capture.on_write_tool(event.get("path"))
                yield _sse(event)
        except Exception:
            if use_fork:
                review_runs.update_run(run_id, {"harness_session_id": None})
            elif resume_id:
                storage.clear_harness_session(sid, harness_id)
            raise
        interrupted = result.stopped or bool(result.watchdog_reason)
        auto_accept = bool(settings.get("review_auto_accept", False))
        if result.returncode != 0 and not interrupted:
            # Capture any partial edits written before failure so nothing is orphaned on disk
            partial_manifest = capture.capture_after(run_id, key, turn_num, req.mode, auto_accept=False,
                                                    **_discuss_capture_args(req, result))
            if partial_manifest:
                _log_changeset_capture(req, key, sid, partial_manifest, "agent")
                yield _sse({"status": "changeset", "changeset": partial_manifest})
            if use_fork:
                review_runs.update_run(run_id, {"harness_session_id": None})
            elif resume_id:
                storage.clear_harness_session(sid, harness_id)
            raise exit_error(harness_id, result)
        if result.session_id:
            storage.set_harness_session(sid, harness_id, result.session_id)
        manifest = capture.capture_after(
            run_id, key, turn_num, req.mode,
            auto_accept=auto_accept and req.mode == "apply",
            **_discuss_capture_args(req, result),
        )
        changeset_ids: List[str] = []
        if manifest:
            changeset_ids.append(manifest["id"])
            _log_changeset_capture(req, key, sid, manifest, "agent")
            yield _sse({"status": "changeset", "changeset": manifest})
        if req.mode == "discuss" and (result.did_write or manifest):
            written = sorted(set(result.written_paths or []) | ({f["path"] for f in manifest["files"]} if manifest else set()))
            yield _sse({"status": "write_warning", "paths": written,
                        "message": "The agent wrote to files during a Discuss turn. Kept as a pending changeset for review."})
        status = "watchdog" if result.watchdog_reason else ("stopped" if result.stopped else "ok")
        finish_running_tools(result.tool_calls, datetime.now(timezone.utc).replace(tzinfo=None).isoformat())
        log = _log_harness_turn(req, key, sid, harness_id, argv, logged, parts, result, watchdog, started, status,
                                changeset_ids=changeset_ids or None)
        record = _turn_record(req, reply=result.output.strip(), status=status, harness=harness_id, tier="agent",
                              log_id=log.get("id"), tools=len(result.tool_calls),
                              note=result.watchdog_reason, written_paths=result.written_paths or None,
                              changeset_ids=changeset_ids or None)
        yield _sse(_finish(run_id, key, record))
    finally:
        if lease_ticket is not None:
            cs.workspace_write_lease.release(lease_ticket)
        clear_shared_session_marker(sid)
        if mcp_cfg:
            cleanup_ephemeral_mcp_config(mcp_cfg)


def _log_harness_turn(req, key, sid, harness_id, argv, logged, parts, result: HarnessTurnResult,
                      watchdog: HarnessWatchdog, started: float, status: str,
                      changeset_ids: Optional[List[str]] = None) -> Dict[str, Any]:
    model = ((storage.get_settings().get("harnesses") or {}).get(harness_id) or {}).get("model")
    prompt_tokens = result.prompt_tokens or max(1, len(logged) // 4)
    completion_tokens = result.completion_tokens or (max(1, len(result.output) // 4) if result.output else 0)
    return assist._log_simple_assist(
        mode="review_thread",
        session_id=sid,
        system_prompt=command_for_log(argv),
        user_prompt=logged,
        response=result.output,
        instruction=req.message,
        selected_text=req.selected_text,
        success=status == "ok" and not result.saw_error_text,
        model_used=f"{harness_id}:{model or 'default'}",
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=prompt_tokens + completion_tokens,
        thinking_output=result.thinking or None,
        tool_calls=result.tool_calls or None,
        duration_s=round(time.perf_counter() - started, 2),
        context_window=HARNESS_DESCRIPTORS.get(harness_id, {}).get("context_window"),
        run_id=req.run_id, issue_id=key, thread_id=sid, stage="thread_turn", tier="agent",
        guard=watchdog.guard_info() if watchdog.tripped else None,
        changeset_ids=changeset_ids,
        context_parts=parts,
    )


# ---------------------------------------------------------------------------
# Endpoint turns
# ---------------------------------------------------------------------------

def _chapter_text(req: ReviewThreadRequest, target: str) -> str:
    if req.content is not None and req.active_file and req.active_file == target:
        return req.content.replace("\r\n", "\n")
    if not target:
        return ""
    try:
        return storage.read_input_file(target).replace("\r\n", "\n")
    except (OSError, ValueError):
        return ""


def _is_context_error(exc: BaseException) -> bool:
    return is_context_length_error(exc)


def _build_prompt(run_id: str, run: Dict[str, Any], key: str, req: ReviewThreadRequest, tier: str,
                  window: int, thinking: bool, text: str, turns, summary) -> ThreadPrompt:
    meta = run.get("run") or {}
    issue = threads.find_issue(run, key)
    small = tier in ("chunked", "minimal")
    return build_thread_prompt(
        system=load_simple_prompt("review-thread.md").strip(),
        tier=tier, window=window, thinking=thinking, meta=meta, issue=issue,
        issue_json_full=threads.issue_json(issue) if issue else "",
        issue_json_compact=threads.issue_json(issue, compact=True) if issue else "",
        decisions=threads.decisions_from_other_threads(run_id, run, key, one_line=small),
        open_issues=threads.open_issues_list(run) if issue is None else "",
        chapter_text=text, chapter_file=meta.get("target") or "",
        turns=turns, summary=summary, message=req.message, selected_text=req.selected_text,
    )


async def _wait_for_endpoint(ticket, stop: threading.Event, request: Request) -> AsyncIterator[Dict[str, str]]:
    async for ahead in wait_for_turn(ticket, stop, request.is_disconnected):
        yield _sse({"status": "queued", "position": ahead, "message": queued_message(ahead)})


async def _stream_call(client, tp: ThreadPrompt, result: CallResult, stop: threading.Event, guard,
                       reasoning: Optional[str], timeout_s: float, max_tokens: int):
    from api.routers.review import _with_heartbeat
    async for kind, text in _with_heartbeat(stream_model_call(
        client, tp.system, tp.user, result, max_tokens=max_tokens, temperature=0.6,
        reasoning=reasoning, stop_event=stop, guard=guard, timeout_s=timeout_s,
    )):
        yield kind, text


async def _endpoint_reply(client, tp: ThreadPrompt, stop, result: CallResult,
                          request: Optional[Request] = None) -> AsyncIterator[Dict[str, str]]:
    detector = RepetitionDetector(target_chapter_text=tp.passage,
                                  input_text="\n".join(t for r, t, _ in tp.sections if r in ("briefing", "summary")))
    think = max(tp.budget.think_tokens, 300)
    guard = ThinkingGuard(detector, max_chars=int(think * CHARS_PER_TOKEN), max_seconds=150.0)
    reasoning = None if tp.budget.thinking else "off"
    async for kind, text in _stream_call(client, tp, result, stop, guard, reasoning, ENDPOINT_TURN_TIMEOUT_S, tp.max_tokens):
        if request is not None and await request.is_disconnected():
            stop.set()
            break
        if kind == "heartbeat":
            got = len(result.content) + len(result.thinking)
            yield _sse({"status": "progress", "message": "Waiting for the model..." if not got else f"Writing ({got:,} chars)..."})
        elif kind == "thinking":
            yield _sse({"status": "thinking_chunk", "chunk": text})
        elif kind == "chunk":
            yield _sse({"status": "chunk", "chunk": text})
        elif kind == "tripped":
            yield _sse({"status": "thinking_chunk", "chunk": f"\n\n[Thinking cut off: {text}]\n\n"})


def _endpoint_status(result: CallResult, stop: threading.Event) -> tuple:
    if stop.is_set():
        return "stopped", None
    if result.tripped:
        note = f"Cut short: {result.tripped}." + ("" if result.content.strip() else " Ask again for an answer.")
        return "cut_short", note
    if result.finish_reason == "length":
        return "cut_short", "Cut short: the answer reached its length limit."
    return "ok", None


async def _endpoint_turn(req: ReviewThreadRequest, run: Dict[str, Any], key: str, client,
                         stop: threading.Event, request: Request) -> AsyncIterator[Dict[str, str]]:
    run_id = req.run_id
    sid = threads.thread_session_id(run_id, key)
    settings = storage.get_settings()
    target = (run.get("run") or {}).get("target") or ""
    turns = threads.load_turns(run_id, key)
    yield _sse({"status": "thread_start", "issue_id": key, "thread_id": sid, "turn": len(turns) + 1})
    text = _chapter_text(req, target)
    profile = review_capabilities(settings, target or None, None, target_text=text)
    tier, window, thinking = profile["tier"], int(profile["context_window"]), bool(profile["thinking"])
    summary = threads.load_summary(run_id, key)
    ticket = endpoint_queue.take(endpoint_key(settings))
    started = time.perf_counter()
    try:
        async for event in _wait_for_endpoint(ticket, stop, request):
            yield event
        if stop.is_set():
            yield _sse(_finish(run_id, key, _turn_record(req, reply="", status="stopped", tier=tier)))
            return
        result, tp, retried = CallResult(), None, False
        while True:
            tp = _build_prompt(run_id, run, key, req, tier, window, thinking, text, turns, summary)
            try:
                async for event in _endpoint_reply(client, tp, stop, result, request=request):
                    yield event
                break
            except Exception as e:
                next_tier = lower_tier(tier)
                next_window = max(2048, int(window * CONTEXT_RETRY_FACTOR))
                if retried or not _is_context_error(e) or result.content or (next_tier == tier and next_window >= window):
                    raise
                # The endpoint's real window is smaller than its setting: shrink window & tier once (8.2)
                retried, tier, window, result = True, next_tier, next_window, CallResult()
                yield _sse({"status": "progress", "message": f"Context too long for the endpoint; retrying as {tier}."})
        status, note = _endpoint_status(result, stop)
        notes = list(tp.notes) + ([f"Retried one tier lower ({tier}) after a context-length error; "
                                   "check this endpoint's context window setting."] if retried else [])
        log = _log_endpoint_turn(req, key, sid, client, tp, result, started, status, "thread_turn")
        record = _turn_record(req, reply=result.content.strip(), status=status, tier=tier, log_id=log.get("id"),
                              note=" ".join(n for n in [note] + notes if n) or None)
        # Parse optional ```margin-issue``` / ```margin-resolve``` blocks on Whole/Windowed tiers (design 8.4, 8.7)
        parsed_ops = thread_ops.parse_endpoint_reply_blocks(run_id, key, result.content, tier)
        if parsed_ops["added"]:
            yield _sse({"status": "issues_added", "results": parsed_ops["added"]})
        if parsed_ops["resolved"]:
            yield _sse({"status": "issues_resolved", "results": parsed_ops["resolved"]})
        done = _finish(run_id, key, record)
        async for event in _maybe_summarize(req, run_id, key, client, tp, stop, request=request):
            yield event
        yield _sse(done)
    finally:
        endpoint_queue.release(ticket)


async def _maybe_summarize(req, run_id: str, key: str, client, tp: ThreadPrompt, stop,
                           request: Optional[Request] = None) -> AsyncIterator[Dict[str, str]]:
    """Condense older turns once enough have piled up or they no longer fit (8.4)."""
    turns = threads.load_turns(run_id, key)
    summary = threads.load_summary(run_id, key)
    upto = summary_plan(turns, summary, tp.history_dropped > 0)
    if not upto or stop.is_set():
        return
    yield _sse({"status": "progress", "message": "Summarizing older turns..."})
    budget = thread_budget(tp.budget.window, False, 0)
    system = load_simple_prompt("review-thread-summary.md").strip()
    user = summary_user_prompt(summary, turns, upto, int(budget.budget_tokens * CHARS_PER_TOKEN))
    sp = ThreadPrompt(system, user, [("summary_input", user, False)], budget, tp.tier, 0)
    result = CallResult()
    started = time.perf_counter()
    try:
        async for _kind, _text in _stream_call(client, sp, result, stop, None, "off", SUMMARY_TIMEOUT_S, SUMMARY_OUT_TOKENS):
            if request is not None and await request.is_disconnected():
                stop.set()
                break
    except Exception as e:  # the previous summary stays; the next turn tries again
        print(f"[Review thread] summary failed: {safe_error(e, log=False)}")
        return
    parsed = parse_summary(result.content)
    _log_endpoint_turn(req, key, threads.thread_session_id(run_id, key), client, sp, result, started,
                       "ok" if parsed else "failed", "thread_summary")
    if parsed:
        threads.save_summary(run_id, key, {**parsed, "upto": upto})


def _log_endpoint_turn(req, key, sid, client, tp: ThreadPrompt, result: CallResult, started: float,
                       status: str, stage: str) -> Dict[str, Any]:
    logged, parts = threads.logged_prompt(req.run_id, tp.sections)
    usage = result.usage or {}
    prompt_tokens = int(usage.get("prompt_tokens") or tp.used_tokens or 0)
    completion_tokens = int(usage.get("completion_tokens") or 0)
    guard = None
    if result.tripped:
        guard = {"tripped": True, "reason": result.tripped, "retried": False, "salvaged": bool(result.content)}
    return assist._log_simple_assist(
        mode="review_thread",
        session_id=sid,
        system_prompt=tp.system,
        user_prompt=logged,
        response=result.content,
        instruction=req.message if stage == "thread_turn" else "Summarize older turns",
        selected_text=req.selected_text if stage == "thread_turn" else None,
        success=status == "ok",
        model_used=getattr(client, "last_model_used", None) or getattr(client, "model", None),
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=prompt_tokens + completion_tokens,
        thinking_output=result.thinking or None,
        duration_s=round(time.perf_counter() - started, 2),
        context_window=tp.budget.window,
        run_id=req.run_id, issue_id=key, thread_id=sid, stage=stage, tier=tp.tier,
        budget=tp.budget.to_dict(tp.used_tokens), guard=guard, context_parts=parts,
    )


class EditHunkRequest(BaseModel):
    path: str = Field(..., max_length=500)
    hunk_id: str = Field(..., max_length=40)
    text: str


class ResolveChangesetRequest(BaseModel):
    accept: bool
    files: Optional[List[str]] = None
    hunks: Optional[List[str]] = None
    # "Accept remaining": accepting leaves explicitly rejected hunks and files rejected
    keep_rejected: bool = False


class FollowupLocateRequest(BaseModel):
    file: str = ""             # empty: search the whole workspace with Margin's scene search
    query: str = Field(..., max_length=1000)


class FollowupApplyRequest(BaseModel):
    run_id: str
    issue_id: str
    file: str
    exact_quote: str = Field(..., max_length=threads.MAX_SELECTION_CHARS)
    instruction: str = Field(..., max_length=threads.MAX_MESSAGE_CHARS)
    mode: Literal["propose", "apply"] = "apply"


def _recent_thread_summary(turns: Sequence[Dict[str, Any]], summary: Optional[Dict[str, Any]]) -> str:
    parts: List[str] = []
    if summary:
        txt = summary_text(summary)
        if txt:
            parts.append(txt)
    for t in list(turns)[-3:]:
        if t.get("message"):
            parts.append(f"Author: {t['message']}")
        if t.get("reply"):
            parts.append(f"Editor: {str(t['reply'])[:600]}")
    return "\n".join(parts)


async def _run_passage_revision(
    client,
    region: thread_edit.TargetRegion,
    issue_summary: str,
    instruction: str,
    recent_context: str,
    thinking: bool,
    stop: threading.Event,
    request: Optional[Request] = None,
) -> tuple[CallResult, str, str, int, bool]:
    """Run one bounded passage-revision call with region-echo guard and retry-without-thinking once (design 10.2)."""
    system, user = thread_edit.build_revision_prompt(region, issue_summary, instruction, recent_context)
    out_tokens, think_tokens = thread_edit.revision_budgets(region, thinking)
    retried = False
    use_thinking = thinking
    while True:
        result = CallResult()
        detector = RepetitionDetector(target_chapter_text=region.target_text, input_text=user)
        guard = ThinkingGuard(
            detector,
            max_chars=max(600, int(max(think_tokens, 300) * CHARS_PER_TOKEN)),
            max_seconds=120.0,
        )
        reasoning = None if use_thinking else "off"
        from api.routers.review import _with_heartbeat
        async for kind, _text in _with_heartbeat(stream_model_call(
            client, system, user, result, max_tokens=out_tokens, temperature=0.4,
            reasoning=reasoning, stop_event=stop, guard=guard, timeout_s=ENDPOINT_TURN_TIMEOUT_S,
        )):
            if request is not None and await request.is_disconnected():
                stop.set()
                break
        if stop.is_set():
            return result, system, user, out_tokens, retried
        cut_off = bool(result.tripped) or result.finish_reason == "length" or not result.content.strip()
        if cut_off and use_thinking and not retried:
            retried = True
            use_thinking = False
            continue
        return result, system, user, out_tokens, retried


async def _endpoint_edit_turn(
    req: ReviewThreadRequest,
    run: Dict[str, Any],
    key: str,
    client,
    stop: threading.Event,
    request: Request,
) -> AsyncIterator[Dict[str, str]]:
    """Endpoint `propose` / `apply` turn: write lease -> pre-flush -> bounded passage revision -> splice changeset."""
    run_id = req.run_id
    seen_on_disk = _disk_text(req.active_file)  # before any lease wait (see _preflush)
    sid = threads.thread_session_id(run_id, key)
    settings = storage.get_settings()
    target = (run.get("run") or {}).get("target") or ""
    turns = threads.load_turns(run_id, key)
    turn_num = len(turns) + 1
    yield _sse({"status": "thread_start", "issue_id": key, "thread_id": sid, "turn": turn_num})

    lease_ticket = cs.workspace_write_lease.take(sid, _lease_label(run, key))
    eq_ticket = None
    started = time.perf_counter()
    try:
        async for ev in cs.wait_for_write_lease(lease_ticket, stop, request.is_disconnected):
            yield _sse(ev)
        if stop.is_set():
            yield _sse(_finish(run_id, key, _turn_record(req, reply="", status="stopped", tier="endpoint")))
            return
        # Acquire endpoint_queue ONLY AFTER holding the write lease so Discuss turns aren't blocked
        eq_ticket = endpoint_queue.take(endpoint_key(settings))
        async for ev in _wait_for_endpoint(eq_ticket, stop, request):
            yield ev
        if stop.is_set():
            yield _sse(_finish(run_id, key, _turn_record(req, reply="", status="stopped", tier="endpoint")))
            return

        # Pre-flush AFTER acquiring the write lease (design 6.4)
        if _preflush(req.active_file, req.content, seen_on_disk) == "skipped":
            yield _sse({"status": "progress", "message": PREFLUSH_SKIPPED_MESSAGE})
        target_file = target or req.active_file or ""
        chapter_text = _chapter_text(req, target_file)
        profile = review_capabilities(settings, target_file or None, None, target_text=chapter_text)
        tier, thinking = profile["tier"], bool(profile["thinking"])
        issue = threads.find_issue(run, key)
        region = thread_edit.extract_target_region(chapter_text, issue, req.selected_text, tier, req.message)
        if region is None:
            msg = (
                "Select a specific passage in the editor first (Minimal tier only revises a selection)."
                if tier == "minimal"
                else "Could not locate a target passage to revise for this issue; select the passage and try again."
            )
            record = _turn_record(req, reply=msg, status="ok", tier=tier)
            yield _sse(_finish(run_id, key, record))
            return

        if region.exceeds_tier and region.split_steps:
            steps_text = ", ".join(region.split_steps)
            yield _sse({
                "status": "progress",
                "message": f"Passage exceeds {tier} limit; revising the first step ({region.split_steps[0]}). Remaining steps: {steps_text}.",
            })

        yield _sse({"status": "progress", "message": f"Revising ¶{region.start_para + 1}–¶{region.end_para}..."})
        summary = threads.load_summary(run_id, key)
        issue_summary = f"{issue.get('title') or issue.get('category') or ''}: {issue.get('diagnosis') or ''}" if issue else ""
        recent_ctx = _recent_thread_summary(turns, summary)
        result, system, user, out_tokens, retried = await _run_passage_revision(
            client, region, issue_summary, req.message, recent_ctx, thinking, stop, request=request
        )
        if stop.is_set():
            yield _sse(_finish(run_id, key, _turn_record(req, reply="", status="stopped", tier=tier)))
            return

        revised = thread_edit.clean_revision_output(result.content)
        if thread_edit.is_region_echo(region.target_text, revised):
            note = "The model returned the passage unchanged (region-echo guard). Try giving more specific direction."
            log = assist._log_simple_assist(
                mode="review_thread", session_id=sid, system_prompt=system, user_prompt=user,
                response=result.content, instruction=req.message, selected_text=req.selected_text,
                success=False, model_used=getattr(client, "model", None),
                prompt_tokens=result.prompt_tokens, completion_tokens=result.completion_tokens,
                total_tokens=result.prompt_tokens + result.completion_tokens,
                thinking_output=result.thinking or None, duration_s=round(time.perf_counter() - started, 2),
                run_id=run_id, issue_id=key, thread_id=sid, stage="changeset", tier=tier,
                guard={"tripped": True, "reason": "region_echo", "retried": retried, "salvaged": False},
            )
            record = _turn_record(req, reply=note, status="cut_short", tier=tier, log_id=log.get("id"), note=note)
            yield _sse(_finish(run_id, key, record))
            return

        before_text, after_text = thread_edit.splice_revision(chapter_text, region, revised)
        auto_accept = bool(settings.get("review_auto_accept", False))
        manifest = cs.create_from_edits(
            run_id, key, turn_num, req.mode, {target_file: (before_text, after_text)},
            auto_accept=auto_accept and req.mode == "apply",
        )
        yield _sse({"status": "changeset", "changeset": manifest})

        reply_lines = [f"Revised ¶{region.start_para + 1}–¶{region.end_para} in `{target_file}`."]
        if region.exceeds_tier and len(region.split_steps) > 1:
            reply_lines.append("Remaining split steps: " + " · ".join(region.split_steps[1:]))
        reply_text = "\n\n".join(reply_lines)
        yield _sse({"status": "chunk", "chunk": reply_text})

        log = assist._log_simple_assist(
            mode="review_thread", session_id=sid, system_prompt=system, user_prompt=user,
            response=revised, instruction=req.message, selected_text=req.selected_text,
            success=True, model_used=getattr(client, "model", None),
            prompt_tokens=result.prompt_tokens, completion_tokens=result.completion_tokens,
            total_tokens=result.prompt_tokens + result.completion_tokens,
            thinking_output=result.thinking or None, duration_s=round(time.perf_counter() - started, 2),
            run_id=run_id, issue_id=key, thread_id=sid, stage="changeset", tier=tier,
            budget={"window": profile["context_window"], "allowance": out_tokens},
            guard={"tripped": bool(result.tripped), "reason": result.tripped or "", "retried": retried, "salvaged": True} if (result.tripped or retried) else None,
            changeset_ids=[manifest["id"]],
        )
        record = _turn_record(
            req, reply=reply_text, status="ok", tier=tier, log_id=log.get("id"),
            changeset_ids=[manifest["id"]],
            split_steps=region.split_steps[1:] if region.exceeds_tier and len(region.split_steps) > 1 else None,
        )
        yield _sse(_finish(run_id, key, record))
    finally:
        if eq_ticket is not None:
            endpoint_queue.release(eq_ticket)
        cs.workspace_write_lease.release(lease_ticket)


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

async def _guarded(stream: AsyncIterator[Dict[str, str]], req: ReviewThreadRequest, key: str, sid: str,
                   tier: str) -> AsyncIterator[Dict[str, str]]:
    """Errors end the stream with an `error` event, and the author's message is kept as a failed turn."""
    try:
        async for event in stream:
            yield event
    except Exception as e:
        detail = safe_error(e)
        try:
            threads.append_turn(req.run_id, key, _turn_record(req, reply="", status="failed", tier=tier, note=detail))
        except (OSError, ValueError, review_runs.RunNotFound):
            pass
        yield _sse({"status": "error", "detail": detail})
    finally:
        _release(sid)


@router.post("/thread")
async def review_thread_turn(req: ReviewThreadRequest, request: Request):
    if not req.message.strip():
        raise HTTPException(status_code=400, detail="Write a message first.")
    run = _load_run(req.run_id)
    key = req.issue_id
    _issue_or_404(run, key)
    harness_id = _harness_id(req.harness)
    if harness_id and harness_id not in HARNESS_DESCRIPTORS:
        raise HTTPException(status_code=400, detail="Unknown harness.")
    client = None if harness_id else assist.resolve_simple_assist_client()  # 400 when no endpoint
    sid = threads.thread_session_id(req.run_id, key)
    stop = _claim(sid)
    if harness_id:
        stream = _harness_turn(req, run, key, harness_id, stop, request)
    elif req.mode in ("propose", "apply"):
        stream = _endpoint_edit_turn(req, run, key, client, stop, request)
    else:
        stream = _endpoint_turn(req, run, key, client, stop, request)
    return EventSourceResponse(_guarded(stream, req, key, sid, "agent" if harness_id else "endpoint"))


@router.post("/thread/{thread_id}/stop")
def stop_review_thread(thread_id: str):
    with _active_lock:
        event = _active.get(thread_id)
    if event:
        event.set()
    return {"status": "ok", "running": bool(event)}


@router.get("/runs/{run_id}/threads")
def list_review_threads(run_id: str):
    _load_run(run_id)
    with _active_lock:
        running = set(_active)
    return [{**t, "running": t["session_id"] in running} for t in threads.list_threads(run_id)]


@router.get("/runs/{run_id}/threads/{issue_id}")
def get_review_thread(run_id: str, issue_id: str):
    run = _load_run(run_id)
    _issue_or_404(run, issue_id)
    thread = threads.get_thread(run_id, issue_id)
    with _active_lock:
        thread["running"] = thread["session_id"] in _active
    return thread


@router.post("/runs/{run_id}/issues")
def create_issue_from_selection(run_id: str, req: AdhocIssueRequest):
    _load_run(run_id)
    try:
        issue = threads.create_adhoc_issue(
            run_id, {"file": req.file, "prefix": req.prefix, "exact_quote": req.exact_quote, "suffix": req.suffix},
            note=req.note, title=req.title,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"issue": issue}


@router.get("/runs/{run_id}/telemetry/parts/{digest}")
def get_prompt_part(run_id: str, digest: str):
    try:
        return {"hash": digest, "text": threads.read_part(run_id, digest)}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Prompt part not found.")


# ---------------------------------------------------------------------------
# Changesets & Cross-file Follow-ups (Phase 3c: design 7.2, 8.4, 13)
# ---------------------------------------------------------------------------

@router.get("/changesets/pending")
def list_pending_changesets():
    return {"pending": cs.list_pending_changeset_files()}


@router.get("/runs/{run_id}/changesets")
def list_run_changesets(run_id: str):
    _load_run(run_id)
    return {"changesets": cs.list_changesets(run_id)}


@router.get("/changesets/{cs_id}")
def get_review_changeset(cs_id: str, run_id: Optional[str] = None):
    try:
        return cs.get_changeset(cs_id, run_id=run_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except cs.ChangesetNotFound:
        raise HTTPException(status_code=404, detail="Changeset not found.")


@router.post("/changesets/{cs_id}/resolve")
def resolve_review_changeset(cs_id: str, req: ResolveChangesetRequest, run_id: Optional[str] = None):
    try:
        return cs.resolve_changeset(cs_id, accept=req.accept, files=req.files, hunks=req.hunks, run_id=run_id,
                                    keep_rejected=req.keep_rejected)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except cs.ChangesetNotFound:
        raise HTTPException(status_code=404, detail="Changeset not found.")


@router.post("/changesets/{cs_id}/edit")
def edit_review_changeset_hunk(cs_id: str, req: EditHunkRequest, run_id: Optional[str] = None):
    """Replace one proposed change with the author's own wording; the file on disk follows."""
    try:
        return cs.edit_hunk(cs_id, req.path, req.hunk_id, req.text, run_id=run_id)
    except ValueError as e:
        raise HTTPException(status_code=403 if "Access denied" in str(e) else 400, detail=str(e))
    except cs.ChangesetNotFound:
        raise HTTPException(status_code=404, detail="Changeset not found.")
    except OSError:
        raise HTTPException(status_code=500, detail="The changeset could not be updated.")


@router.post("/thread/{thread_id}/followups/{index}/locate")
def locate_thread_followup(thread_id: str, index: int, req: FollowupLocateRequest):
    if index < 0:
        raise HTTPException(status_code=400, detail="Invalid follow-up index.")
    if not req.query.strip():
        raise HTTPException(status_code=400, detail="Type some words to search for.")
    if not req.file.strip():
        ignored = storage.get_settings().get("ignored_ref_files") or []
        candidates = review_search.workspace_candidates(
            storage.workspace_dir.resolve(), req.query, thread_edit.locate_followup_passages, ignored)
        return {"thread_id": thread_id, "index": index, "file": "", "candidates": candidates}
    if not req.file.lower().endswith(".md"):
        raise HTTPException(status_code=400, detail="Follow-ups only support markdown (.md) files.")
    try:
        text = storage.read_input_file(req.file)
    except (OSError, ValueError) as e:
        raise _read_failure(req.file, e)
    candidates = thread_edit.locate_followup_passages(req.file, text, req.query)
    return {"thread_id": thread_id, "index": index, "file": req.file, "candidates": candidates}


@router.post("/thread/{thread_id}/followups/{index}/apply")
async def apply_thread_followup(thread_id: str, index: int, req: FollowupApplyRequest, request: Request):
    if index < 0:
        raise HTTPException(status_code=400, detail="Invalid follow-up index.")
    if not req.file.lower().endswith(".md"):
        raise HTTPException(status_code=400, detail="Follow-ups only support markdown (.md) files.")
    run = _load_run(req.run_id)
    issue = _issue_or_404(run, req.issue_id)
    # Validate thread_id strictly against derived session id to prevent path traversal (C1)
    sid = threads.thread_session_id(req.run_id, req.issue_id)
    if thread_id != sid:
        raise HTTPException(status_code=400, detail="Invalid thread id for this run and issue.")
    client = assist.resolve_simple_assist_client()
    settings = storage.get_settings()
    stop = _claim(sid)
    lease_ticket = cs.workspace_write_lease.take(sid, f"Follow-up #{index + 1}")
    eq_ticket = None
    started = time.perf_counter()
    try:
        async for _ev in cs.wait_for_write_lease(lease_ticket, stop, request.is_disconnected):
            pass
        if stop.is_set():
            raise HTTPException(status_code=499, detail="Cancelled.")
        eq_ticket = endpoint_queue.take(endpoint_key(settings))
        async for _ev in _wait_for_endpoint(eq_ticket, stop, request):
            pass
        if stop.is_set():
            raise HTTPException(status_code=499, detail="Cancelled.")

        # Read target file and extract region AFTER acquiring the write lease (C2)
        try:
            file_text = storage.read_input_file(req.file)
        except (OSError, ValueError) as e:
            raise _read_failure(req.file, e)
        profile = review_capabilities(settings, req.file, None, target_text=file_text)
        tier, thinking = profile["tier"], bool(profile["thinking"])
        if tier == "minimal":
            raise HTTPException(status_code=400, detail="Cross-file follow-ups are unavailable on Minimal tier.")
        region = thread_edit.extract_target_region(file_text, None, req.exact_quote, tier, req.instruction)
        if region is None:
            raise HTTPException(status_code=404, detail="Could not locate the selected passage in the target file.")

        turns = threads.load_turns(req.run_id, req.issue_id)
        summary = threads.load_summary(req.run_id, req.issue_id)
        issue_summary = f"{issue.get('title') or issue.get('category') or ''}: {issue.get('diagnosis') or ''}" if issue else f"Cross-file follow-up #{index + 1}"
        recent_ctx = _recent_thread_summary(turns, summary)
        result, system, user, out_tokens, _retried = await _run_passage_revision(
            client, region, issue_summary, req.instruction, recent_ctx, thinking, stop, request=request
        )
        if stop.is_set():
            raise HTTPException(status_code=499, detail="Cancelled.")
        revised = thread_edit.clean_revision_output(result.content)
        if thread_edit.is_region_echo(region.target_text, revised):
            raise HTTPException(status_code=422, detail="Model returned the passage unchanged (region-echo guard).")
        before_text, after_text = thread_edit.splice_revision(file_text, region, revised)
        auto_accept = bool(settings.get("review_auto_accept", False))
        turn_num = len(turns) + 1
        manifest = cs.create_from_edits(
            req.run_id, req.issue_id, turn_num, req.mode, {req.file: (before_text, after_text)},
            auto_accept=auto_accept and req.mode == "apply",
        )
        log = assist._log_simple_assist(
            mode="review_thread", session_id=sid, system_prompt=system, user_prompt=user,
            response=revised, instruction=req.instruction, selected_text=req.exact_quote,
            success=True, model_used=getattr(client, "last_model_used", None) or getattr(client, "model", None),
            prompt_tokens=result.prompt_tokens, completion_tokens=result.completion_tokens,
            total_tokens=result.prompt_tokens + result.completion_tokens,
            duration_s=round(time.perf_counter() - started, 2),
            run_id=req.run_id, issue_id=req.issue_id, thread_id=sid,
            stage="followup", tier=tier, budget={"window": profile["context_window"], "allowance": out_tokens},
            changeset_ids=[manifest["id"]],
        )
        threads.append_turn(req.run_id, req.issue_id, {
            "mode": req.mode,
            "message": f"[Follow-up {req.file}] {req.instruction.strip()}",
            "selected_text": req.exact_quote.strip(),
            "reply": f"Applied cross-file follow-up to `{req.file}` (¶{region.start_para + 1}–¶{region.end_para}).",
            "status": "ok",
            "tier": tier,
            "log_id": log.get("id"),
            "changeset_ids": [manifest["id"]],
        })
        return {"changeset": manifest, "updated_file": {"path": req.file, "before": before_text, "after": after_text}}
    finally:
        if eq_ticket is not None:
            endpoint_queue.release(eq_ticket)
        cs.workspace_write_lease.release(lease_ticket)
        _release(sid)


# ---------------------------------------------------------------------------
# Phase 3d: Recheck open, Split from here, Promote to known tic (design 7.3, 7.4, 13)
# ---------------------------------------------------------------------------

class SplitThreadRequest(BaseModel):
    message: str = Field(..., max_length=threads.MAX_MESSAGE_CHARS)
    title: str = Field("", max_length=200)


class PromoteTicRequest(BaseModel):
    pattern: Optional[str] = Field(None, max_length=200)


class RecheckRequest(BaseModel):
    harness: Optional[str] = None


@router.post("/runs/{run_id}/threads/{issue_id}/split")
def split_review_thread(run_id: str, issue_id: str, req: SplitThreadRequest):
    run = _load_run(run_id)
    _issue_or_404(run, issue_id)
    try:
        return thread_ops.split_thread_issue(run_id, issue_id, req.message, title=req.title)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/runs/{run_id}/issues/{issue_id}/promote-tic")
def promote_issue_to_known_tic(run_id: str, issue_id: str, req: Optional[PromoteTicRequest] = None):
    run = _load_run(run_id)
    issue = _issue_or_404(run, issue_id)
    pattern = (req.pattern if req and req.pattern else None) or (issue.get("exact_quote") if issue else None) or (issue.get("title") if issue else "")
    try:
        return thread_ops.promote_to_known_tic(str(pattern or ""))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


async def _recheck_stream(run_id: str, run: Dict[str, Any], harness_id: Optional[str], request: Request) -> AsyncIterator[Dict[str, str]]:
    """SSE stream for POST /runs/{run_id}/recheck (design 7.3, 8.4, 8.7, 10.2, 11.1)."""
    settings = storage.get_settings()
    target = (run.get("run") or {}).get("target") or ""
    issues = list(run.get("issues") or [])
    held = list(run.get("held") or [])

    # Read touched files from disk
    file_paths = {target} if target else set()
    for item in issues + held:
        if item.get("chapter"):
            file_paths.add(str(item["chapter"]).replace("\\", "/"))
    file_texts: Dict[str, str] = {}
    for rel in file_paths:
        try:
            file_texts[rel] = storage.read_input_file(rel)
        except (OSError, ValueError):
            pass

    plan = recheck.plan_recheck(issues, held, file_texts)
    yield _sse({
        "status": "progress",
        "message": f"Re-anchored: {len(plan.unchanged)} unchanged, {len(plan.changed)} changed.",
        "unchanged": len(plan.unchanged),
        "changed": len(plan.changed),
    })

    resolved_ids: List[str] = []
    updated_notes: List[Dict[str, Any]] = []
    needs_recheck_ids: List[str] = []

    # Always run free mechanical delta checks (covers Minimal tier + repetition issues on all tiers)
    known_tics = review_templates.load_known_tics(storage.workspace_dir.resolve())
    if target and target in file_texts:
        mech = recheck.mechanical_recheck(plan.changed + plan.unchanged, file_texts[target], known_tics=known_tics)
        for upd in mech:
            if upd["resolved"]:
                thread_ops.resolve_run_issue(run_id, upd["issue_id"], upd["note"])
                resolved_ids.append(upd["issue_id"])
            updated_notes.append(upd)
            yield _sse({"status": "recheck_item", **upd})

    if not plan.changed:
        yield _sse({"status": "complete", "resolved": resolved_ids, "updated": updated_notes, "needs_recheck": []})
        return

    # Endpoint batched recheck (thinking OFF, one line per issue, stop at batch count: design 10.2)
    # Compute endpoint capabilities with harness_id=None so we never send a 200K harness window to an endpoint (C2).
    effective_harness = harness_id or _harness_id((run.get("run") or {}).get("harness"))
    profile = review_capabilities(settings, target or None, None, target_text=file_texts.get(target, ""))
    tier = "agent" if (effective_harness and not assist.is_endpoint_configured()) else profile["tier"]
    if tier == "minimal":
        yield _sse({
            "status": "complete",
            "tier": tier,
            "resolved": resolved_ids,
            "updated": updated_notes,
            "needs_recheck": [i["id"] for i in plan.changed if i["id"] not in resolved_ids],
            "note": "Minimal tier ran mechanical recheck only.",
        })
        return

    client = None
    try:
        client = assist.resolve_simple_assist_client()
    except HTTPException:
        client = None

    if client is None:
        yield _sse({
            "status": "complete",
            "tier": tier,
            "resolved": resolved_ids,
            "updated": updated_notes,
            "needs_recheck": [i["id"] for i in plan.changed if i["id"] not in resolved_ids],
            "note": (
                "Agent-tier recheck completed mechanical re-anchoring; open the General thread to recheck remaining issues with the harness."
                if effective_harness
                else "No endpoint configured for model recheck; completed mechanical re-anchoring."
            ),
        })
        return

    endpoint_tier = profile["tier"]
    batch_size = recheck.RECHECK_BATCH_SIZE_BY_TIER.get(endpoint_tier, 4) or 4
    window_tokens = int(profile.get("context_window") or 16000)
    remaining = [i for i in plan.changed if i["id"] not in resolved_ids]
    stop = threading.Event()
    eq_ticket = endpoint_queue.take(endpoint_key(settings))
    try:
        async for ev in _wait_for_endpoint(eq_ticket, stop, request):
            yield ev
        if stop.is_set():
            yield _sse({"status": "complete", "resolved": resolved_ids, "updated": updated_notes, "needs_recheck": [i["id"] for i in remaining]})
            return
        for start_idx in range(0, len(remaining), batch_size):
            batch = remaining[start_idx: start_idx + batch_size]
            system, user, max_tokens = recheck.build_recheck_prompt(batch, file_texts, window_tokens)
            result = CallResult()
            started = time.perf_counter()
            from api.routers.review import _with_heartbeat
            async for _kind, _text in _with_heartbeat(stream_model_call(
                client, system, user, result, max_tokens=max_tokens, temperature=0.2,
                reasoning="off", stop_event=stop, guard=None, timeout_s=SUMMARY_TIMEOUT_S,
            )):
                if await request.is_disconnected():
                    stop.set()
                    break
            if stop.is_set():
                needs_recheck_ids.extend(i["id"] for i in remaining[start_idx:])
                break
            verdicts, unanswered = recheck.parse_recheck_lines(result.content, [i["id"] for i in batch])
            needs_recheck_ids.extend(unanswered)
            for v in verdicts:
                if v.applies == "no":
                    thread_ops.resolve_run_issue(run_id, v.issue_id, f"Recheck: {v.reason}")
                    resolved_ids.append(v.issue_id)
                upd = {"issue_id": v.issue_id, "applies": v.applies, "resolved": v.applies == "no", "note": v.reason}
                updated_notes.append(upd)
                yield _sse({"status": "recheck_item", **upd})
            assist._log_simple_assist(
                mode="review_thread", session_id=threads.thread_session_id(run_id, "general"),
                system_prompt=system, user_prompt=user, response=result.content,
                instruction=f"Recheck {len(batch)} open issues", success=True,
                model_used=getattr(client, "last_model_used", None) or getattr(client, "model", None),
                prompt_tokens=result.prompt_tokens, completion_tokens=result.completion_tokens,
                total_tokens=result.prompt_tokens + result.completion_tokens,
                duration_s=round(time.perf_counter() - started, 2),
                run_id=run_id, issue_id="general", stage="recheck", tier=tier,
                budget={"window": window_tokens, "allowance": max_tokens},
                guard={"tripped": bool(unanswered), "reason": "length_cutoff" if unanswered else "", "retried": False, "salvaged": bool(verdicts)} if unanswered else None,
            )
    finally:
        endpoint_queue.release(eq_ticket)

    yield _sse({
        "status": "complete",
        "tier": tier,
        "resolved": resolved_ids,
        "updated": updated_notes,
        "needs_recheck": needs_recheck_ids,
    })


@router.post("/runs/{run_id}/recheck")
async def recheck_review_run(run_id: str, request: Request, req: Optional[RecheckRequest] = None):
    run = _load_run(run_id)
    harness_id = _harness_id(req.harness) if req else None
    return EventSourceResponse(_recheck_stream(run_id, run, harness_id, request))
