"""One harness turn: run the CLI, relay its events, and collect what it produced.

Shared by chat/edit assist (`simple_assist`) and review issue threads (design 6.2,
`run_harness_turn`). The caller builds the argv and the prompt; this module only runs the
process and turns its JSON-line output into SSE payloads:

    {"status": "chunk", "chunk": ...}          visible answer text
    {"status": "thinking_chunk", "chunk": ...} the model's thinking
    {"status": "tool", ...}                    a tool call (running or done)
    {"status": "watchdog", "reason": ...}      a watchdog stopped the turn (threads only)

Everything else (session id, usage, writes, error text) is gathered in `HarnessTurnResult`.
"""
from __future__ import annotations

import asyncio
import threading
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Awaitable, Callable, Dict, List, Optional

from api.services.harness_registry import HARNESS_DESCRIPTORS

# Runs the CLI and feeds ("chunk" | "done" | "exit" | "error", value) into the queue.
Runner = Callable[..., Awaitable[None]]


@dataclass
class HarnessTurnResult:
    output: str = ""
    thinking: str = ""
    raw: str = ""
    tool_calls: List[Dict[str, Any]] = field(default_factory=list)
    session_id: Optional[str] = None
    prompt_tokens: int = 0
    completion_tokens: int = 0
    returncode: int = 0
    saw_error_text: bool = False
    did_write: bool = False
    written_paths: List[str] = field(default_factory=list)
    watchdog_reason: Optional[str] = None
    stopped: bool = False


def _parse_line(stream: str, line: str, state: dict) -> list:
    # Imported lazily: the parsers live in the assist router, which imports this module
    from api.routers import assist
    if stream == "codex":
        return assist._parse_codex_line(line, state)
    if stream == "claude":
        return assist._parse_claude_line(line)
    if stream == "agy":
        return assist._parse_agy_line(line, state)
    return assist._parse_opencode_line(line)


def tool_payload(qval: Dict[str, Any]) -> Dict[str, Any]:
    evt = {
        "status": "tool",
        "tool": qval["tool"],
        "detail": qval.get("detail", ""),
        "action": qval.get("action", ""),
        "state": qval.get("state", "done"),
        "start_time": qval.get("start_time"),
        "end_time": qval.get("end_time"),
        "duration_s": qval.get("duration_s"),
        "error": qval.get("error"),
    }
    if qval.get("path"):
        evt["path"] = qval["path"]
    return evt


def _line_payloads(result: HarnessTurnResult, stream: str, line: str, state: dict, watchdog) -> List[Dict[str, Any]]:
    from api.routers import assist
    out: List[Dict[str, Any]] = []
    for qtype, qval in _parse_line(stream, line, state):
        if qtype == "chunk":
            result.output += qval
            if watchdog:
                watchdog.on_output(qval)
            out.append({"status": "chunk", "chunk": qval})
        elif qtype == "thinking":
            result.thinking += qval
            if watchdog:
                watchdog.on_thinking(qval)
            out.append({"status": "thinking_chunk", "chunk": qval})
        elif qtype == "tool":
            assist._record_tool_call(result.tool_calls, qval)
            if watchdog:
                watchdog.on_tool(qval)
            if assist._is_write_tool(qval["tool"], qval.get("path"), qval.get("detail") or ""):
                result.did_write = True
                # Workspace-relative paths are stored POSIX-style on every platform (GEMINI 2.3)
                path = str(qval.get("path") or "").replace(chr(92), "/")
                if path and path not in result.written_paths:
                    result.written_paths.append(path)
            out.append(tool_payload(qval))
        elif qtype == "session":
            # First id wins: every event in one run belongs to the same conversation
            if result.session_id is None:
                result.session_id = str(qval)
        elif qtype == "usage":
            result.prompt_tokens += qval.get("prompt_tokens", 0)
            result.completion_tokens += qval.get("completion_tokens", 0)
        elif qtype == "error_text":
            result.saw_error_text = True
            result.output += ("\n" if result.output else "") + qval
            out.append({"status": "chunk", "chunk": "\n" + qval})
    return out


async def stream_harness_turn(
    harness_id: str,
    argv,
    cwd: str,
    stop_event: threading.Event,
    result: HarnessTurnResult,
    *,
    extra_env: Optional[Dict[str, str]] = None,
    runner: Optional[Runner] = None,
    watchdog=None,
    is_disconnected: Optional[Callable[[], Awaitable[bool]]] = None,
) -> AsyncIterator[Dict[str, Any]]:
    """Run one harness turn and yield SSE payloads until the CLI exits, is stopped or trips a
    watchdog. Raises what the runner reports as an error; the caller decides what a non-zero
    `result.returncode` means."""
    from api.routers import assist
    from api.routers.assist import _strip_ansi
    run = runner or assist.run_harness
    queue: asyncio.Queue = asyncio.Queue()
    task = asyncio.get_running_loop().create_task(run(argv, cwd, stop_event, queue, extra_env=extra_env))

    def on_done(t: asyncio.Task) -> None:
        if t.cancelled():
            queue.put_nowait(("error", asyncio.CancelledError()))
        elif t.exception():
            queue.put_nowait(("error", t.exception()))
    task.add_done_callback(on_done)

    stream = HARNESS_DESCRIPTORS.get(harness_id, {}).get("stream")
    state: dict = {}
    line_buf = ""
    interval = watchdog.limits.poll_interval() if watchdog else 1.0
    exited = False
    try:
        while True:
            if stop_event.is_set() or (is_disconnected and await is_disconnected()):
                stop_event.set()
                result.stopped = True
                break
            if watchdog:
                reason = watchdog.check()
                if reason:
                    result.watchdog_reason = reason
                    stop_event.set()
                    yield {"status": "watchdog", "reason": reason}
                    break
            try:
                msg_type, val = await asyncio.wait_for(queue.get(), timeout=interval)
            except asyncio.TimeoutError:
                continue
            if msg_type == "chunk":
                result.raw += val
                if not stream:
                    text = _strip_ansi(val)
                    result.output += text
                    if watchdog:
                        watchdog.on_output(text)
                    yield {"status": "chunk", "chunk": text}
                    continue
                line_buf += val
                *complete, line_buf = line_buf.split("\n")
                for line in complete:
                    for payload in _line_payloads(result, stream, line, state, watchdog):
                        yield payload
            elif msg_type in ("done", "exit"):
                result.returncode = val if isinstance(val, int) else 0
                exited = True
                break
            elif msg_type == "error":
                raise val
        if line_buf and stream:
            for payload in _line_payloads(result, stream, line_buf, state, watchdog):
                yield payload
    finally:
        if not task.done():
            if not exited:           # the caller may go on after a normal exit, so its event stays clear
                stop_event.set()
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=2.0)
            except (asyncio.TimeoutError, Exception):
                if not task.done():
                    stop_event.set()
                    task.cancel()


# Arguments longer than this (prompt text passed inline) are shortened in the logged command
LOGGED_ARG_LIMIT = 2000


def _logged_arg(arg: str) -> str:
    """One argument as the logged command shows it: in full, unless it is long or multi-line text."""
    shown = arg.split("\n", 1)[0][:LOGGED_ARG_LIMIT]
    if shown != arg:
        shown = f"{shown}… (+{len(arg) - len(shown)} characters)"
    return f'"{shown}"' if shown == "" or any(c.isspace() for c in shown) else shown


def command_for_log(argv: List[str]) -> str:
    """The harness command line for telemetry, with paths and flag values in full."""
    return " ".join(_logged_arg(str(a)) for a in argv)


def finish_running_tools(tool_calls: List[Dict[str, Any]], now_iso: str) -> None:
    """Tool calls still `running` when the turn ended are closed with a duration."""
    from datetime import datetime
    for tc in tool_calls:
        if tc.get("state") != "running":
            continue
        tc["state"] = "done"
        if not tc.get("end_time"):
            tc["end_time"] = now_iso
        if tc.get("duration_s") is None and tc.get("start_time"):
            try:
                tc["duration_s"] = round(max(0.1, datetime.fromisoformat(tc["end_time"]).timestamp()
                                             - datetime.fromisoformat(tc["start_time"]).timestamp()), 1)
            except ValueError:
                tc["duration_s"] = 0.1


def exit_error(harness_id: str, result: HarnessTurnResult) -> RuntimeError:
    """The error for a turn whose CLI exited non-zero, with the last lines it printed."""
    from api.routers.assist import _strip_ansi
    if result.output.strip():
        tail = "\n".join(result.output.strip().splitlines()[-5:]).strip()
    else:
        tail = "\n".join(_strip_ansi(result.raw).strip().splitlines()[:5]).strip()[:800]
    name = HARNESS_DESCRIPTORS.get(harness_id, {}).get("name", harness_id)
    return RuntimeError(f"{name} exited with code {result.returncode}. Last output:\n{tail or 'no output captured'}")
