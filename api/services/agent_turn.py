"""One turn of a thread answered by an agent helper, shared by review and planning threads.

The thread supplies what differs (its prompt, how a turn is stored, where it may write) as an
`AgentTurn`. This module does the rest: the write queue, saving the author's unsaved text first,
running the CLI, capturing what changed on disk, resuming the agent's conversation, and telemetry.
"""
from __future__ import annotations

import asyncio
import json
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Dict, List, Optional, Tuple

from fastapi import Request

from api.routers import assist
from api.services import review_changesets as cs, review_threads as threads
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
from api.services.review_watchdog import HarnessWatchdog, watchdog_limits

THREAD_WALL_CLOCK_S = 5 * 60.0       # one thread turn (design 10.3)

# Running turns by thread session id: one turn per thread at a time, and the stop routes' handle
active_turns: Dict[str, threading.Event] = {}
_active_lock = threading.Lock()


class TurnBusy(RuntimeError):
    """The thread is already answering."""


def claim_turn(sid: str) -> threading.Event:
    with _active_lock:
        if sid in active_turns:
            raise TurnBusy("This thread is already answering; wait for it or stop it.")
        event = threading.Event()
        active_turns[sid] = event
        return event


def release_turn(sid: str) -> None:
    with _active_lock:
        active_turns.pop(sid, None)


def stop_turn(sid: str) -> bool:
    """Ask a running turn to stop; False when none was running."""
    with _active_lock:
        event = active_turns.get(sid)
    if event:
        event.set()
    return bool(event)


def running_turns() -> set:
    with _active_lock:
        return set(active_turns)


# ---------------------------------------------------------------------------
# What a thread supplies
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class PromptContext:
    """What the prompt depends on once the turn is ready to run."""
    resume_id: Optional[str]          # set when the agent still has the earlier conversation
    turns: List[Dict[str, Any]]
    bridge: bool
    endpoint: bool                    # the bridge reads files through the content filter


@dataclass
class AgentTurn:
    home_id: str
    key: str
    harness_id: str
    mode: str
    message: str
    log_mode: str
    label: str                        # shown to threads waiting behind this turn
    #: Returns (prompt, prompt for the log, stored parts)
    build_prompt: Callable[[PromptContext], Tuple[str, str, List[Dict[str, Any]]]]
    #: Stores the turn and returns the `thread_done` payload
    finish: Callable[[Dict[str, Any]], Dict[str, Any]]
    #: A writing turn takes the write queue and runs the agent with its editing permissions
    writes: bool = False
    #: Extra warning about a turn's changes, such as files outside the folder it may write to
    check_changes: Optional[Callable[[Dict[str, Any], List[str]], Optional[Dict[str, Any]]]] = None
    selected_text: Optional[str] = None
    content: Optional[str] = None
    active_file: Optional[str] = None
    auto_accept: bool = False
    #: Raise the time limits for a turn that writes a lot (total, and without visible progress)
    wall_clock_s: float = 0.0
    no_progress_s: float = 0.0
    #: Agent conversation to fork on the first turn, and how to forget it if that fails
    fork_from: Optional[str] = None
    drop_fork: Callable[[], None] = lambda: None
    #: Steps to run after a finished answer and before its changes are captured; yields event payloads.
    #: It handles its own errors, and leaves what the author should read in `TurnRun.report`.
    follow_up: Optional[Callable[["TurnRun"], AsyncIterator[Dict[str, Any]]]] = None

    @property
    def sid(self) -> str:
        return threads.thread_session_id(self.home_id, self.key)


# ---------------------------------------------------------------------------
# Shared steps
# ---------------------------------------------------------------------------

def sse(payload: Dict[str, Any]) -> Dict[str, str]:
    return {"event": "message", "data": json.dumps(payload)}


def disk_text(active_file: Optional[str]) -> Optional[str]:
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


def preflush(active_file: Optional[str], content: Optional[str], seen_on_disk: Optional[str] = None) -> str:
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
        print(f"[Thread] pre-flush skipped: {type(e).__name__}")
        return "none"
    if current == text:
        return "unchanged"
    if seen_on_disk is not None and current != seen_on_disk:
        return "skipped"
    try:
        storage.update_input_file(active_file, text)
    except (OSError, ValueError) as e:
        print(f"[Thread] pre-flush skipped: {type(e).__name__}")
        return "none"
    return "written"


def turn_record(req: Any, **fields: Any) -> Dict[str, Any]:
    """The stored form of a turn; `req` has `mode`, `message` and `selected_text`."""
    record = {
        "mode": req.mode,
        "message": req.message.strip(),
        "selected_text": (req.selected_text or "").strip() or None,
    }
    record.update(fields)
    if isinstance(record.get("reply"), str):
        record["reply"] = record["reply"][: threads.MAX_REPLY_CHARS]
    return record


def thread_limits(settings: Dict[str, Any], harness_id: str):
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


# ---------------------------------------------------------------------------
# Telemetry
# ---------------------------------------------------------------------------

def _log_changeset(turn: AgentTurn, manifest: Dict[str, Any]) -> None:
    """Zero-token computed telemetry entry for a captured changeset (design 11.1)."""
    files = [f["path"] for f in (manifest.get("files") or [])]
    assist._log_simple_assist(
        mode=turn.log_mode,
        session_id=turn.sid,
        system_prompt="",
        user_prompt="",
        response=f"Captured changeset {manifest['id']} ({len(files)} file(s): {', '.join(files)})",
        instruction=turn.message,
        success=True,
        model_used="computed",
        run_id=turn.home_id,
        issue_id=turn.key,
        thread_id=turn.sid,
        stage="changeset",
        tier="agent",
        changeset_ids=[manifest["id"]],
        computed=True,
    )


def _log_turn(turn: AgentTurn, argv, logged: str, parts, result: HarnessTurnResult, watchdog: HarnessWatchdog,
              started: float, status: str, changeset_ids: Optional[List[str]] = None, stage: str = "thread_turn",
              instruction: str = "") -> Dict[str, Any]:
    model = ((storage.get_settings().get("harnesses") or {}).get(turn.harness_id) or {}).get("model")
    prompt_tokens = result.prompt_tokens or max(1, len(logged) // 4)
    completion_tokens = result.completion_tokens or (max(1, len(result.output) // 4) if result.output else 0)
    return assist._log_simple_assist(
        mode=turn.log_mode,
        session_id=turn.sid,
        system_prompt=command_for_log(argv),
        user_prompt=logged,
        response=result.output,
        instruction=instruction or turn.message,
        selected_text=turn.selected_text,
        success=status == "ok" and not result.saw_error_text,
        model_used=f"{turn.harness_id}:{model or 'default'}",
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=prompt_tokens + completion_tokens,
        thinking_output=result.thinking or None,
        tool_calls=result.tool_calls or None,
        duration_s=round(time.perf_counter() - started, 2),
        context_window=HARNESS_DESCRIPTORS.get(turn.harness_id, {}).get("context_window"),
        run_id=turn.home_id, issue_id=turn.key, thread_id=turn.sid, stage=stage, tier="agent",
        guard=watchdog.guard_info() if watchdog.tripped else None,
        changeset_ids=changeset_ids,
        context_parts=parts,
    )


# ---------------------------------------------------------------------------
# Steps after the answer
# ---------------------------------------------------------------------------

@dataclass
class TurnRun:
    """A finished answer whose turn is still open, for `AgentTurn.follow_up`."""
    turn: AgentTurn
    result: HarnessTurnResult
    capture: cs.ChangesetCapture
    stop: threading.Event
    request: Request
    endpoint: bool                    # the bridge reads files through the content filter
    mcp_config: Optional[Path]
    #: Added to the reply
    report: str = ""
    _extra_configs: List[Path] = field(default_factory=list)

    @property
    def has_bridge(self) -> bool:
        return self.mcp_config is not None

    async def _is_stopped(self) -> bool:
        return self.stop.is_set() or await self.request.is_disconnected()

    def _config(self, edits: bool) -> Optional[str]:
        """A step that only reads gets a bridge that refuses to write. Antigravity has one shared file."""
        if self.mcp_config is None or edits or self.turn.harness_id == "agy":
            return str(self.mcp_config) if self.mcp_config else None
        if not self._extra_configs:
            self._extra_configs.append(create_ephemeral_mcp_config(
                self.turn.sid, harness_id=self.turn.harness_id, native=not self.endpoint, read_only=True,
                name=f"{self.turn.sid}-check"))
        return str(self._extra_configs[0])

    def close(self) -> None:
        for path in self._extra_configs:
            cleanup_ephemeral_mcp_config(path)

    async def ask(self, prompt: str, answer: HarnessTurnResult, *, stage: str, label: str, wall_clock_s: float,
                  no_progress_s: float, edits: bool = False) -> AsyncIterator[Dict[str, Any]]:
        """One more call of the same helper, yielding its tool events. `edits` continues the turn's own
        conversation; without it the call starts a new one that may only read. RuntimeError when the CLI fails."""
        turn, started = self.turn, time.perf_counter()
        workspace, cfg = str(storage.workspace_dir.resolve()), self._config(edits)
        argv = assist._resolve_harness_argv(
            turn.harness_id, prompt, workspace, mode="edit" if edits else "chat",
            resume_id=self.result.session_id if edits else None, mcp_config_path=cfg, read_only=not edits)
        limits = thread_limits(storage.get_settings(), turn.harness_id)
        limits.wall_clock_s, limits.no_progress_s = wall_clock_s, no_progress_s
        watchdog = HarnessWatchdog(limits)
        watchdog.bridge = False
        env = {"MARGIN_WORKSPACE_DIR": workspace, "MARGIN_SESSION_ID": turn.sid, **harness_mcp_env(turn.harness_id, cfg)}
        try:
            # An event of its own: a step that runs out of time doesn't stop the turn
            async for event in stream_harness_turn(turn.harness_id, argv, workspace, threading.Event(), answer,
                                                   extra_env=env, runner=assist.run_harness, watchdog=watchdog,
                                                   is_disconnected=self._is_stopped):
                if event.get("status") != "tool":
                    continue
                if event.get("path"):
                    self.capture.on_write_tool(event["path"])
                yield event
        finally:
            self.result.written_paths += [p for p in answer.written_paths if p not in self.result.written_paths]
        failed = answer.returncode != 0 and not (answer.stopped or answer.watchdog_reason)
        status = "failed" if failed else "watchdog" if answer.watchdog_reason else "stopped" if answer.stopped else "ok"
        _log_turn(turn, argv, prompt, None, answer, watchdog, started, status, stage=stage, instruction=label)
        if failed:
            raise exit_error(turn.harness_id, answer)
        if edits and answer.session_id:
            self.result.session_id = answer.session_id


# ---------------------------------------------------------------------------
# Running the turn
# ---------------------------------------------------------------------------

async def run_agent_turn(turn: AgentTurn, stop: threading.Event, request: Request) -> AsyncIterator[Dict[str, str]]:
    """Run one turn and yield its SSE events, ending with the `thread_done` payload."""
    seen_on_disk = disk_text(turn.active_file)  # before any lease wait (see preflush)
    sid = turn.sid
    turns = threads.load_turns(turn.home_id, turn.key)
    yield sse({"status": "thread_start", "issue_id": turn.key, "thread_id": sid, "turn": len(turns) + 1})
    lease = cs.workspace_write_lease.take(sid, turn.label) if turn.writes else None
    try:
        if lease is not None:
            async for ev in cs.wait_for_write_lease(lease, stop, request.is_disconnected):
                yield sse(ev)
            if stop.is_set():
                yield sse(turn.finish(turn_record(turn, reply="", status="stopped", harness=turn.harness_id, tier="agent")))
                return
        # Pre-flush runs AFTER acquiring the write lease (design 6.4)
        if preflush(turn.active_file, turn.content, seen_on_disk) == "skipped":
            yield sse({"status": "progress", "message": PREFLUSH_SKIPPED_MESSAGE})
        async for ev in _run_cli(turn, turns, stop, request):
            yield ev
    finally:
        if lease is not None:
            cs.workspace_write_lease.release(lease)


def _attach_bridge(turn: AgentTurn, endpoint: bool) -> Optional[Path]:
    """The bridge is always attached: without an endpoint it offers search and the issue tools only."""
    try:
        return create_ephemeral_mcp_config(turn.sid, harness_id=turn.harness_id, native=not endpoint)
    except OSError as e:
        print(f"[Thread] Could not attach the MCP bridge: {type(e).__name__}")
        return None


async def _run_cli(turn: AgentTurn, turns: List[Dict[str, Any]], stop: threading.Event,
                   request: Request) -> AsyncIterator[Dict[str, str]]:
    started = time.perf_counter()
    sid, harness_id = turn.sid, turn.harness_id
    settings = storage.get_settings()
    workspace = str(storage.workspace_dir.resolve())
    capture = cs.ChangesetCapture(storage.workspace_dir.resolve())
    capture.snapshot_before()
    endpoint = is_endpoint_configured()
    mcp_cfg = _attach_bridge(turn, endpoint)
    cfg_path = str(mcp_cfg) if mcp_cfg else None
    try:
        resume_id = storage.get_harness_session(sid, harness_id)
        # Fork optimization (design 6.2): a first turn may fork another conversation of this harness
        use_fork = bool(not resume_id and turn.fork_from and HARNESS_DESCRIPTORS.get(harness_id, {}).get("fork_flag"))
        # The prompt gets `resume_id`, not the fork, so a forked first turn is still briefed (C1)
        prompt, logged, parts = turn.build_prompt(PromptContext(resume_id, turns, mcp_cfg is not None, endpoint))
        # OpenCode picks its agent by mode, and its chat agent cannot edit files
        argv = assist._resolve_harness_argv(
            harness_id, prompt, workspace, mode="edit" if turn.writes else "chat",
            resume_id=turn.fork_from if use_fork else resume_id, mcp_config_path=cfg_path, fork=use_fork)
        limits = thread_limits(settings, harness_id)
        limits.wall_clock_s = max(limits.wall_clock_s, turn.wall_clock_s)
        limits.no_progress_s = max(limits.no_progress_s, turn.no_progress_s)
        watchdog = HarnessWatchdog(limits)
        watchdog.bridge = False  # a discussion records no findings, so text volume says nothing
        result = HarnessTurnResult()
        env = {"MARGIN_WORKSPACE_DIR": workspace, "MARGIN_SESSION_ID": sid, **harness_mcp_env(harness_id, cfg_path)}

        def forget_conversation() -> None:
            if use_fork:
                turn.drop_fork()
            elif resume_id:
                storage.clear_harness_session(sid, harness_id)

        write_shared_session_marker(sid, storage.workspace_dir)
        try:
            async for event in stream_harness_turn(harness_id, argv, workspace, stop, result, extra_env=env,
                                                   runner=assist.run_harness, watchdog=watchdog,
                                                   is_disconnected=request.is_disconnected):
                if event.get("status") == "tool" and event.get("path"):
                    capture.on_write_tool(event.get("path"))
                yield sse(event)
        except Exception:
            forget_conversation()
            raise
        failed = result.returncode != 0 and not (result.stopped or result.watchdog_reason)
        if result.session_id and not failed:
            storage.set_harness_session(sid, harness_id, result.session_id)
        if failed:
            # A failed turn's partial edits are captured too, so nothing is orphaned on disk
            manifest = _capture(turn, capture, result, len(turns) + 1, failed)
            if manifest:
                yield sse({"status": "changeset", "changeset": manifest})
            forget_conversation()
            raise exit_error(harness_id, result)
        run = TurnRun(turn, result, capture, stop, request, endpoint, mcp_cfg)
        answered_in = time.perf_counter() - started

        def conclude() -> List[Dict[str, Any]]:
            # The steps after the answer are logged on their own, so their time doesn't count here
            return _conclude(run, len(turns) + 1, lambda status, ids: _log_turn(
                turn, argv, logged, parts, result, watchdog, time.perf_counter() - answered_in, status, ids))

        async for event in _follow_up(run, conclude):
            yield sse(event)
        for payload in conclude():
            yield sse(payload)
    finally:
        clear_shared_session_marker(sid)
        if mcp_cfg:
            cleanup_ephemeral_mcp_config(mcp_cfg)


async def _follow_up(run: TurnRun, conclude: Callable[[], Any]) -> AsyncIterator[Dict[str, Any]]:
    """The turn's own steps after a complete answer. When the page is closed meanwhile, the answer is
    already on disk, so the turn is concluded before giving up."""
    if run.turn.follow_up is None or run.result.stopped or run.result.watchdog_reason:
        return
    try:
        async for event in run.turn.follow_up(run):
            yield event
        if run.result.session_id:
            storage.set_harness_session(run.turn.sid, run.turn.harness_id, run.result.session_id)
    except (asyncio.CancelledError, GeneratorExit):
        conclude()
        raise
    finally:
        run.close()


def _conclude(run: TurnRun, number: int, log: Callable[[str, Optional[List[str]]], Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Capture what a finished turn changed and store it; returns its last event payloads."""
    turn, result = run.turn, run.result
    manifest = _capture(turn, run.capture, result, number, False)
    warnings = _write_warnings(turn, manifest, result)
    events = [{"status": "changeset", "changeset": manifest}] if manifest else []
    events += [{"status": "write_warning", **w} for w in warnings]
    status = "watchdog" if result.watchdog_reason else ("stopped" if result.stopped else "ok")
    finish_running_tools(result.tool_calls, datetime.now(timezone.utc).replace(tzinfo=None).isoformat())
    changeset_ids = [manifest["id"]] if manifest else None
    entry = log(status, changeset_ids)
    events.append(turn.finish(turn_record(
        turn, reply="\n\n".join(p for p in (result.output.strip(), run.report) if p), status=status,
        harness=turn.harness_id, tier="agent", log_id=entry.get("id"), tools=len(result.tool_calls),
        note=result.watchdog_reason, written_paths=result.written_paths or None, changeset_ids=changeset_ids,
        **({"warning": warnings[-1]["message"]} if warnings and turn.check_changes else {}))))
    return events


def _capture(turn: AgentTurn, capture: cs.ChangesetCapture, result: HarnessTurnResult, number: int,
             failed: bool) -> Optional[Dict[str, Any]]:
    # A read-only turn holds no lease, so the author's own saves in the meantime are ignored
    own = {} if turn.writes else {"exclude_own_saves": True, "written_paths": list(result.written_paths or [])}
    manifest = capture.capture_after(turn.home_id, turn.key, number, turn.mode,
                                     auto_accept=turn.auto_accept and not failed, **own)
    if manifest:
        _log_changeset(turn, manifest)
    return manifest


def _write_warnings(turn: AgentTurn, manifest: Optional[Dict[str, Any]],
                    result: HarnessTurnResult) -> List[Dict[str, Any]]:
    warnings: List[Dict[str, Any]] = []
    written = list(result.written_paths or [])
    if not turn.writes and (result.did_write or manifest):
        paths = sorted(set(written) | {f["path"] for f in (manifest or {}).get("files") or []})
        warnings.append({"paths": paths, "message": "The agent wrote to files during a Discuss turn. "
                                                    "Kept as a pending changeset for review."})
    if turn.check_changes and (manifest or written):
        extra = turn.check_changes(manifest or {"files": []}, written)
        if extra:
            warnings.append(extra)
    return warnings
