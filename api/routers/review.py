import asyncio
import os
import json
import re
import time
import uuid
import threading
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from sse_starlette.sse import EventSourceResponse

from api.services.file_storage import storage
from api.services.assist_helpers import load_simple_prompt
from api.routers.assist import (
    resolve_simple_assist_client,
    _log_simple_assist,
    get_active_context_window,
    _resolve_harness_argv,
    _workspace_index_line,
    run_harness,
    _record_tool_call,
    _parse_codex_line,
    _parse_claude_line,
    _parse_agy_line,
    _parse_opencode_line,
    _strip_ansi,
    _active_stop_events,
)
from api.services.harness_registry import HARNESS_DESCRIPTORS
from api.services.harness_mcp import (
    clear_shared_session_marker,
    write_shared_session_marker,
    create_ephemeral_mcp_config,
    cleanup_ephemeral_mcp_config,
    harness_mcp_env,
    is_endpoint_configured,
)
from api.services.review_service import (
    passage_bounds,
    ReviewRequest,
    ReviewRegenerateRequest,
    build_review_planner_prompts,
    parse_review_plan,
    parse_review_issues,
    harness_issue_alternatives,
    run_review_planner,
    resolve_file_with_path,
    load_workspace_manifests,
    RepetitionDetector,
    ThinkingGuard,
    CallResult,
    TriageFinding,
    CHARS_PER_TOKEN,
    COMPOSE_ECHO_RATIO_LIMIT,
    COMPOSE_MIN_THINK_TOKENS,
    COMPOSE_WINDOW_STEPS,
    ReviewContextError,
    check_review_context,
    compose_allowance,
    compose_plan,
    findings_text,
    estimate_tokens,
    compose_think_tokens,
    fit_reference_chapters,
    fit_triage_chunks,
    planner_budget,
    story_windows,
    triage_allowance,
    build_compose_user_prompt,
    build_refine_target,
    build_refine_user_prompt,
    parse_refine_output,
    previous_passage,
    refine_option_count,
    refine_think_tokens,
    compose_story_context,
    build_triage_user_prompt,
    completion_headroom,
    goal_needs_whole_chapter,
    number_sentences,
    parse_compose_output,
    parse_triage_lines,
    render_numbered,
    stream_model_call,
    build_issue,
    _TRIAGE_LINE,
)

router = APIRouter(prefix="/api/assist", tags=["review"])

_active_stop_events: Dict[str, threading.Event] = {}


def _sse(payload: Dict[str, Any]) -> Dict[str, str]:
    return {"event": "message", "data": json.dumps(payload)}


def _format_triage_line(line: str) -> Optional[str]:
    """Readable analysis-pane bullet for one finished triage line, or None if it is not a finding."""
    m = _TRIAGE_LINE.match(line)
    if not m:
        return None
    sid, category, quote, note = m.groups()
    quote = quote.strip().strip('"“”')
    return f"- **{sid}** · {category.strip().lower()}: “{quote}”{' — ' + note if note else ''}\n"


class _ReviewCallLog:
    """Collects every Stage 2/3 call so one telemetry entry shows the whole review."""

    def __init__(self):
        self.user_prompts: List[str] = []
        self.outputs: List[str] = []
        self.thinking: List[str] = []
        self.prompt_tokens = 0
        self.completion_tokens = 0
        self.duration = 0.0
        # The call under way, so a stopped review can still log what it had produced
        self._open: Optional[Tuple[str, CallResult, float]] = None

    def begin(self, label: str, user_prompt: str, result: Optional[CallResult] = None) -> None:
        """Record the prompt before the call, so failure telemetry still shows what was sent."""
        self.user_prompts.append(f"### {label}\n{user_prompt}")
        self._open = (label, result, time.time()) if result is not None else None

    def close_open(self, reason: str) -> None:
        """Record the call left unfinished when the review was stopped, with what it had streamed."""
        if not self._open:
            return
        label, result, started = self._open
        result.tripped = result.tripped or reason
        result.duration = result.duration or time.time() - started
        self.finish(label, result)

    def finish(self, label: str, result: CallResult) -> None:
        self._open = None
        note = f"\n[cut off: {result.tripped}]" if result.tripped else ""
        if result.finish_reason == "length":
            note += "\n[finish_reason: length]"
        self.outputs.append(f"### {label}\n{result.content}{note}")
        if result.thinking:
            self.thinking.append(f"### {label}\n{result.thinking}")
        self.prompt_tokens += int(result.usage.get("prompt_tokens") or 0)
        self.completion_tokens += int(result.usage.get("completion_tokens") or 0)
        self.duration += result.duration


# How long a model call may be silent before the review reports that it is still waiting
HEARTBEAT_SECONDS = 5.0


async def _with_heartbeat(stream, interval: Optional[float] = None):
    """Run a blocking model stream in a worker thread, adding ("heartbeat", "") while it is silent.

    Endpoints send nothing while they read a long prompt, so without this the review can't
    report anything (or notice a disconnect) until the first token arrives.
    """
    interval = interval or HEARTBEAT_SECONDS
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()
    finished = object()

    def pump():
        try:
            for item in stream:
                loop.call_soon_threadsafe(queue.put_nowait, item)
        except BaseException as e:  # handed to the caller, which raises it
            loop.call_soon_threadsafe(queue.put_nowait, e)
        finally:
            loop.call_soon_threadsafe(queue.put_nowait, finished)

    loop.run_in_executor(None, pump)
    while True:
        try:
            item = await asyncio.wait_for(queue.get(), interval)
        except asyncio.TimeoutError:
            yield ("heartbeat", "")
            continue
        if item is finished:
            return
        if isinstance(item, BaseException):
            raise item
        yield item


def _elapsed(seconds: float) -> str:
    seconds = int(seconds)
    return f"{seconds // 60}m {seconds % 60:02d}s" if seconds >= 60 else f"{seconds}s"


def _suppress_nsfw_endpoint_directions(prompt: str) -> str:
    """When the NSFW endpoint is disabled or not configured, suppress directions
    instructing the harness to use the margin-nsfw-bridge MCP server, replacing them
    with direct native workspace inspection instructions."""
    # 1. Remove MCP server access claim from preamble and Section 1
    prompt = re.sub(
        r"You have access to the workspace repository and the `margin-nsfw-bridge` MCP server\.",
        "You have access to the workspace repository.",
        prompt,
    )
    prompt = prompt.replace(
        "Start by calling `margin_get_manifests()` (or inspecting the `<subdir>/<SUBDIR_UPPER>.md` manifests listed in the Workspace Index)",
        "Start by inspecting the `<subdir>/<SUBDIR_UPPER>.md` manifests listed in the Workspace Index using your native file reading tools (e.g. `view_file`)",
    )
    prompt = prompt.replace(
        ", and include them in `context_files` when auditing or querying the chapter.",
        ", and read them directly using your native file reading tools when evaluating the chapter.",
    )
    # 2. Replace the entire "DATA ACQUISITION VIA MCP SERVER:" section through Section 2
    # until "DATA COMPARISON & TRIANGULATION:"
    mcp_section_pattern = re.compile(
        r"DATA ACQUISITION VIA MCP SERVER:.*?(?=DATA COMPARISON & TRIANGULATION:)",
        re.DOTALL,
    )
    native_inspection_text = (
        "DATA ACQUISITION & CHAPTER INSPECTION:\n"
        "2. Autonomous Chapter Inspection:\n"
        "   - Inspect the target chapter, earlier/later chapters in `chapters/`, and reference files in the workspace directly using your native file reading tools (e.g. `view_file`).\n"
        "   - Do NOT call `margin_get_sanitized_document` or MCP sanitization tools; read files directly using your native workspace inspection tools.\n"
        "   - Examine character dossiers in `characters/`, style guides in `styles/`, world lore in `lore/`, and outline manifests (`chapters/CHAPTERS.md`, `MANIFEST.md`) to cross-reference consistency.\n\n"
    )
    prompt = mcp_section_pattern.sub(native_inspection_text, prompt)

    # 3. Suppress references to MCP tools in comparison & output guidelines
    prompt = prompt.replace(
        "Use the JSON-formatted data returned by the MCP tools to perform rigorous, objective comparisons:",
        "Perform rigorous, objective comparisons:",
    )
    prompt = prompt.replace(
        "Compare the target chapter's extracted JSON data against other chapters in `chapters/` (extracting earlier/later chapters via `margin_extract_*` or checking `chapters/CHAPTERS.md`)",
        "Compare the target chapter against other chapters in `chapters/` (inspecting earlier/later chapters in `chapters/` or checking `chapters/CHAPTERS.md`)",
    )
    prompt = prompt.replace(
        "(extracting earlier/later chapters via `margin_extract_*` or checking `chapters/CHAPTERS.md`)",
        "(inspecting earlier/later chapters in `chapters/` or checking `chapters/CHAPTERS.md`)",
    )
    prompt = prompt.replace(
        "- Record any continuity/macro issues you find using `margin_record_review_issues`, and delegate style/wording/slop audits to `margin_audit_style_and_prose`.",
        "- Perform all continuity, timeline, character, style conformance, grammar, word choice, and prose/slop analyses directly on the workspace files.",
    )
    prompt = prompt.replace(
        ", synthesizing both your macro/continuity findings and the style/prose findings reported by `margin_audit_style_and_prose`.",
        ".",
    )
    prompt = prompt.replace(
        "Explain what data was acquired via MCP tools and what comparisons were made",
        "Explain what data was analyzed and what comparisons were made",
    )
    prompt = prompt.replace(
        "- Keep your Markdown response filter-safe (never emit graphic anatomical terms or explicit sexual descriptions in your stdout text).",
        "- Ground your feedback in specific verbatim quotes and file citations (`styles/...`, `characters/...`, earlier chapter files, etc.).",
    )
    persistence_pattern = re.compile(
        r"5\. Structured Issues Persistence:.*?(?=OUTPUT SCHEMA:)",
        re.DOTALL,
    )
    direct_json_output_text = (
        "5. Structured Issues Array (JSON):\n"
        "   - At the very end of your response, output all actionable editorial issues and suggested revisions directly as a JSON array inside a ```json ... ``` code fence.\n"
        "   - If the user only requested analysis/feedback and no line edits are needed, or if no issues were found, output `[]`.\n\n"
    )
    prompt = persistence_pattern.sub(direct_json_output_text, prompt)
    return prompt


@router.post("/review")
async def review_endpoint(payload: ReviewRequest, request: Request):
    """Editorial review pipeline: the direct endpoint pipeline, or an autonomous harness with MCP tools.

    Direct pipeline: Stage 1 plans which chapters/context files to load. Stage 2 triages the active
    chapter (numbered sentences, one chunk at a time) into short finding lines. Stage 3 composes the
    diagnosis and replacement for a few findings per call. Each call has a small, bounded job,
    so reasoning models can't burn the whole budget echoing the chapter before answering.
    """
    settings = storage.get_settings()

    # ---------------------------------------------------------
    # Phase 2: Autonomous Harness Review Mode
    # ---------------------------------------------------------
    if payload.harness and payload.harness != "none":
        harness_id = payload.harness
        if harness_id not in HARNESS_DESCRIPTORS:
            raise HTTPException(status_code=400, detail=f"Unknown harness: {harness_id}")

        async def harness_event_generator():
            stop_event = threading.Event()
            session_id = payload.session_id or f"rev_{uuid.uuid4().hex[:8]}"
            _active_stop_events[session_id] = stop_event
            mcp_cfg_path = None
            t0 = time.time()

            try:
                # 1. Ephemeral MCP server configuration & directive (if endpoint configured)
                nsfw_directive = ""
                endpoint_active = is_endpoint_configured()
                if endpoint_active:
                    mcp_cfg_path = create_ephemeral_mcp_config(session_id, harness_id=harness_id)
                    nsfw_directive = (
                        "--- MARGIN MCP BRIDGE ACTIVE ---\n"
                        "The `margin-nsfw-bridge` MCP server is active in your session.\n"
                        "Use its tools for privacy-preserving story chapter inspection and structured JSON fact extraction.\n"
                        "---------------------------------\n\n"
                    )
                else:
                    cleanup_ephemeral_mcp_config(storage.workspace_dir / ".agents" / "mcp_config.json")

                # 2. Review Directive Prompt Assembly
                system_prompt = load_simple_prompt("harness-review.md").strip()
                if not endpoint_active:
                    system_prompt = _suppress_nsfw_endpoint_directions(system_prompt)
                workspace = str(storage.workspace_dir.resolve())
                ws_index = _workspace_index_line()
                review_header = (
                    f"--- MARGIN EDITORIAL REVIEW DIRECTIVE ---\n"
                    f"TARGET CHAPTER: {payload.active_file}\n"
                    f"WORKSPACE ROOT: {workspace}\n"
                    + (f"{ws_index}\n\n" if ws_index else "\n")
                    + f"USER REVIEW REQUEST:\n{payload.message}\n\n"
                    f"MAXIMUM ISSUES TO RETURN: {payload.max_issues}\n"
                    f"-----------------------------------------\n\n"
                )
                full_harness_prompt = f"{nsfw_directive}{review_header}{system_prompt}"

                # 3. Resolve command line arguments
                argv = _resolve_harness_argv(
                    harness_id=harness_id,
                    prompt=full_harness_prompt,
                    cwd=workspace,
                    mode="review",
                    resume_id=None,
                    mcp_config_path=str(mcp_cfg_path) if mcp_cfg_path else None,
                )

                yield {
                    "event": "message",
                    "data": json.dumps({"status": "planning", "harness": harness_id}),
                }

                # 4. Spawn harness subprocess
                # Write active session marker so MCP server in child process can discover session_id and workspace
                active_session_marker = storage.workspace_dir / "outputs" / "ai_logs" / ".active_review_session"
                try:
                    active_session_marker.parent.mkdir(parents=True, exist_ok=True)
                    active_session_marker.write_text(session_id, encoding="utf-8")
                except Exception:
                    pass
                write_shared_session_marker(session_id, storage.workspace_dir.resolve())
                # Reset local session issues files before spawning harness
                try:
                    sessions_dir = storage.workspace_dir / "outputs" / "cache" / "review_sessions"
                    safe_sid = re.sub(r"[^\w\-.]", "_", str(session_id).strip()) or "latest"
                    for stale_f in (sessions_dir / f"{safe_sid}_issues.json", sessions_dir / "latest_issues.json"):
                        if stale_f.exists():
                            stale_f.unlink(missing_ok=True)
                except Exception:
                    pass

                loop = asyncio.get_running_loop()
                hqueue: asyncio.Queue = asyncio.Queue()
                stream = HARNESS_DESCRIPTORS[harness_id].get("stream")
                codex_state: dict = {}
                agy_state: dict = {}
                extra_env = {
                    "MARGIN_SESSION_ID": session_id,
                    "MARGIN_WORKSPACE_DIR": workspace,
                    **harness_mcp_env(harness_id, str(mcp_cfg_path) if mcp_cfg_path else None),
                }
                harness_task = loop.create_task(run_harness(argv, workspace, stop_event, hqueue, extra_env=extra_env))
                def _on_harness_task_done(t):
                    if t.cancelled():
                        hqueue.put_nowait(("error", asyncio.CancelledError()))
                    elif t.exception():
                        hqueue.put_nowait(("error", t.exception()))
                harness_task.add_done_callback(_on_harness_task_done)

                full_harness_output = ""
                full_harness_thinking = ""
                # What the CLI printed, unparsed: a startup error is plain text the stream parsers drop
                raw_harness_output = ""
                tool_calls: list = []
                line_buf = ""
                usage_prompt = 0
                usage_completion = 0
                harness_returncode = 0

                while True:
                    if stop_event.is_set() or await request.is_disconnected():
                        stop_event.set()
                        break
                    msg_type, val = await hqueue.get()
                    if msg_type == "chunk":
                        raw_harness_output += val
                        if not stream:
                            full_harness_output += _strip_ansi(val)
                            yield {"event": "message", "data": json.dumps({"status": "chunk", "chunk": _strip_ansi(val)})}
                        else:
                            line_buf += val
                            *complete, line_buf = line_buf.split("\n")
                            for line in complete:
                                if stream == "codex":
                                    events = _parse_codex_line(line, codex_state)
                                elif stream == "claude":
                                    events = _parse_claude_line(line)
                                elif stream == "agy":
                                    events = _parse_agy_line(line, agy_state)
                                else:
                                    events = _parse_opencode_line(line)
                                for qtype, qval in events:
                                    if qtype == "chunk":
                                        full_harness_output += qval
                                        yield {"event": "message", "data": json.dumps({"status": "chunk", "chunk": qval})}
                                    elif qtype == "thinking":
                                        full_harness_thinking += qval
                                        yield {"event": "message", "data": json.dumps({"status": "thinking_chunk", "chunk": qval})}
                                    elif qtype == "tool":
                                        st = qval.get("state", "done")
                                        _record_tool_call(tool_calls, qval)
                                        yield {
                                            "event": "message",
                                            "data": json.dumps({
                                                "status": "tool_call",
                                                "tool": qval["tool"],
                                                "detail": qval.get("detail", ""),
                                                "action": qval.get("action", ""),
                                                "summary": qval.get("action") or qval.get("detail", ""),
                                                "state": st,
                                                "duration_s": qval.get("duration_s"),
                                                "error": qval.get("error"),
                                                "result": qval.get("result"),
                                                "parameters": qval.get("parameters"),
                                                "start_time": qval.get("start_time"),
                                                "end_time": qval.get("end_time"),
                                                "path": qval.get("path"),
                                                "timestamp": qval.get("timestamp"),
                                            }),
                                        }
                                    elif qtype == "usage":
                                        usage_prompt += qval.get("prompt_tokens", 0)
                                        usage_completion += qval.get("completion_tokens", 0)
                                    elif qtype == "error_text":
                                        full_harness_output += ("\n" if full_harness_output else "") + qval
                                        yield {"event": "message", "data": json.dumps({"status": "chunk", "chunk": ("\n" + qval)})}
                    elif msg_type in ("done", "exit"):
                        harness_returncode = val if isinstance(val, int) else 0
                        break
                    elif msg_type == "error":
                        raise val

                # Flush any remaining buffered line
                if line_buf and stream:
                    if stream == "codex":
                        events = _parse_codex_line(line_buf, codex_state)
                    elif stream == "claude":
                        events = _parse_claude_line(line_buf)
                    elif stream == "agy":
                        events = _parse_agy_line(line_buf, agy_state)
                    else:
                        events = _parse_opencode_line(line_buf)
                    for qtype, qval in events:
                        if qtype == "chunk":
                            full_harness_output += qval
                            yield {"event": "message", "data": json.dumps({"status": "chunk", "chunk": qval})}
                        elif qtype == "thinking":
                            full_harness_thinking += qval
                            yield {"event": "message", "data": json.dumps({"status": "thinking_chunk", "chunk": qval})}
                        elif qtype == "tool":
                            st = qval.get("state", "done")
                            _record_tool_call(tool_calls, qval)
                            yield {
                                "event": "message",
                                "data": json.dumps({
                                    "status": "tool_call",
                                    "tool": qval["tool"],
                                    "detail": qval.get("detail", ""),
                                    "action": qval.get("action", ""),
                                    "summary": qval.get("action") or qval.get("detail", ""),
                                    "state": st,
                                    "duration_s": qval.get("duration_s"),
                                    "error": qval.get("error"),
                                    "result": qval.get("result"),
                                    "parameters": qval.get("parameters"),
                                    "start_time": qval.get("start_time"),
                                    "end_time": qval.get("end_time"),
                                    "path": qval.get("path"),
                                    "timestamp": qval.get("timestamp"),
                                }),
                            }
                        elif qtype == "usage":
                            usage_prompt += qval.get("prompt_tokens", 0)
                            usage_completion += qval.get("completion_tokens", 0)
                        elif qtype == "error_text":
                            full_harness_output += ("\n" if full_harness_output else "") + qval
                            yield {"event": "message", "data": json.dumps({"status": "chunk", "chunk": ("\n" + qval)})}

                if harness_returncode != 0:
                    if full_harness_output.strip():
                        tail = "\n".join(full_harness_output.strip().splitlines()[-5:]).strip()
                    else:
                        # A CLI that fails at startup says why on its first lines
                        printed = _strip_ansi(raw_harness_output).strip().splitlines()
                        tail = "\n".join(printed[:5]).strip()[:800] or "no output captured"
                    harness_name = HARNESS_DESCRIPTORS.get(harness_id, {}).get("name", harness_id)
                    raise RuntimeError(
                        f"{harness_name} exited with code {harness_returncode}. Last output:\n{tail}"
                    )

                if usage_prompt == 0 and full_harness_prompt:
                    usage_prompt = max(1, len(full_harness_prompt) // 4)
                if usage_completion == 0 and full_harness_output:
                    usage_completion = max(1, len(full_harness_output) // 4)

                # 5. Read review issues directly from MCP session file (unsanitized) + merge any valid stdout fallback issues
                file_issues: List[Dict[str, Any]] = []
                try:
                    sessions_dir = storage.workspace_dir / "outputs" / "cache" / "review_sessions"
                    safe_sid = re.sub(r"[^\w\-.]", "_", str(session_id).strip()) or "latest"
                    candidate_files = [
                        sessions_dir / f"{safe_sid}_issues.json",
                        sessions_dir / "latest_issues.json",
                    ]
                    for cf in candidate_files:
                        if cf.exists():
                            raw_cf = json.loads(cf.read_text(encoding="utf-8"))
                            if isinstance(raw_cf, dict):
                                cf_ts = float(raw_cf.get("timestamp") or 0)
                                cf_sid = raw_cf.get("session_id")
                                if cf_sid == session_id or cf_ts >= t0 - 2.0:
                                    items = raw_cf.get("issues")
                                    if isinstance(items, list) and items:
                                        file_issues = items
                                        break
                except Exception as cf_err:
                    print(f"[Review] Failed reading local session issues file: {cf_err}")

                stdout_issues = parse_review_issues(full_harness_output, payload.max_issues)
                redaction_marker_re = re.compile(
                    r"(\[(?:INTIMATE SCENE|MCP_REDACTED|REDACTED|PRIVATE MOMENT|BODY COMPARISON|BODY INSECURITY|CONDESCENDING APPRAISAL)|"
                    r"\[Persisted directly to local session issues file)",
                    re.IGNORECASE,
                )

                combined_issues: List[Dict[str, Any]] = []
                seen_keys = set()

                for iss in list(file_issues) + list(stdout_issues):
                    if not isinstance(iss, dict):
                        continue
                    q_val = str(iss.get("exact_quote") or iss.get("target_quote") or "").strip()
                    r_val = str(iss.get("suggested_replacement") or "").strip()
                    if not q_val or redaction_marker_re.search(q_val) or redaction_marker_re.search(r_val):
                        continue

                    ch_val = iss.get("chapter")
                    resolved = resolve_file_with_path(ch_val) if ch_val else resolve_file_with_path(payload.active_file)
                    norm_chap = resolved[0] if resolved else payload.active_file
                    raw_chap_content = resolved[1] if resolved else ""
                    iss["chapter"] = norm_chap
                    iss["exact_quote"] = q_val

                    if raw_chap_content and (not iss.get("prefix") or not iss.get("suffix")):
                        pos = raw_chap_content.find(q_val)
                        if pos != -1:
                            iss["prefix"] = raw_chap_content[max(0, pos - 25) : pos]
                            iss["suffix"] = raw_chap_content[pos + len(q_val) : pos + len(q_val) + 25]

                    dedup_key = (norm_chap, q_val)
                    if dedup_key in seen_keys:
                        continue
                    seen_keys.add(dedup_key)
                    # Same span form as the pipeline's, so the editor offers them without a regenerate
                    alternatives = harness_issue_alternatives(iss)
                    if alternatives:
                        iss["alternatives"] = alternatives
                    else:
                        iss.pop("alternatives", None)
                    combined_issues.append(iss)
                    if len(combined_issues) >= payload.max_issues:
                        break

                for idx, iss in enumerate(combined_issues):
                    iss["id"] = f"issue_{idx + 1}"
                parsed_issues = combined_issues

                yield {
                    "event": "message",
                    "data": json.dumps({
                        "status": "issues",
                        "issues": parsed_issues,
                    }),
                }

                # 6. Telemetry logging
                duration = time.time() - t0

                # Finalize any tool calls that were left in running state
                for tc in tool_calls:
                    if tc.get("state") == "running":
                        tc["state"] = "done"
                        if not tc.get("end_time"):
                            tc["end_time"] = datetime.utcnow().isoformat()
                        if tc.get("duration_s") is None and tc.get("start_time"):
                            try:
                                tc["duration_s"] = round(max(0.1, datetime.fromisoformat(tc["end_time"]).timestamp() - datetime.fromisoformat(tc["start_time"]).timestamp()), 1)
                            except Exception:
                                tc["duration_s"] = 0.1

                # Enrich tool_calls with cache status from mcp_sanitizations.json
                try:
                    log_file = storage.workspace_dir / "outputs" / "ai_logs" / "mcp_sanitizations.json"
                    if log_file.exists():
                        mcp_entries = json.loads(log_file.read_text(encoding="utf-8"))
                        if isinstance(mcp_entries, list):
                            for me in mcp_entries:
                                if not (me.get("cached") or me.get("status") == "cached"):
                                    continue
                                me_sid = me.get("session_id")
                                me_in_window = False
                                if me_sid == session_id:
                                    me_in_window = True
                                elif me_sid is None and me.get("timestamp"):
                                    try:
                                        me_dt = datetime.fromisoformat(str(me["timestamp"]).replace("Z", "+00:00"))
                                        if me_dt.timestamp() >= t0 - 2.0:
                                            me_in_window = True
                                    except Exception:
                                        pass
                                if me_in_window:
                                    me_tool = (me.get("tool") or "").lower()
                                    me_path = (me.get("file_path") or "").lower().replace("\\", "/")
                                    me_base = Path(me_path).name.lower() if me_path else ""
                                    for tc in tool_calls:
                                        tc_tool = (tc.get("tool") or "").lower()
                                        tc_det = (tc.get("detail") or "").lower().replace("\\", "/")
                                        tc_path = (tc.get("path") or "").lower().replace("\\", "/")
                                        if me_tool in tc_tool or tc_tool in me_tool or "mcp" in tc_tool:
                                            if not me_base or (me_base in tc_det or me_base in tc_path or me_path in tc_det or me_path in tc_path):
                                                tc["cached"] = True

                except Exception:
                    pass

                # Build an autonomous investigation trace from executed tool_calls
                trace_lines = []
                for idx, tc in enumerate(tool_calls, start=1):
                    dur_str = f" [{tc['duration_s']}s]" if tc.get("duration_s") is not None else ""
                    cached_str = " ⚡ [CACHED]" if tc.get("cached") or tc.get("status") == "cached" else ""
                    st_str = f" ({tc['state'].upper()})" if tc.get("state") and tc["state"] != "done" else ""
                    act_str = f" — {tc['action']}" if tc.get("action") else ""
                    det_str = f": {tc['detail']}" if tc.get("detail") else ""
                    err_str = f" (Error: {tc['error']})" if tc.get("error") else ""
                    time_str = ""
                    if tc.get("start_time") and tc.get("end_time") and len(tc["start_time"]) >= 19 and len(tc["end_time"]) >= 19:
                        time_str = f" @ {tc['start_time'][11:19]} → {tc['end_time'][11:19]}"
                    elif tc.get("timestamp") and len(tc["timestamp"]) >= 19:
                        time_str = f" @ {tc['timestamp'][11:19]}"
                    trace_lines.append(f"{idx}. **{tc['tool']}**{det_str}{act_str}{dur_str}{cached_str}{time_str}{st_str}{err_str}")

                activity_trace = "\n".join(trace_lines)
                fence_idx = full_harness_output.find("```")
                pre_fence = full_harness_output[:fence_idx].strip() if fence_idx != -1 else full_harness_output.strip()

                if full_harness_thinking:
                    effective_thinking = full_harness_thinking
                elif activity_trace:
                    effective_thinking = f"### Autonomous Investigation Trace ({len(tool_calls)} operations)\n\n{activity_trace}"
                    if pre_fence:
                        effective_thinking += f"\n\n---\n\n### Narrative Editorial Observations\n\n{pre_fence}"
                else:
                    effective_thinking = pre_fence or None

                harness_ctx_window = HARNESS_DESCRIPTORS.get(harness_id, {}).get("context_window", 1048576)
                harness_model_name = HARNESS_DESCRIPTORS.get(harness_id, {}).get("name", harness_id)
                log_entry = None
                log_id_val = None
                try:
                    log_entry = _log_simple_assist(
                        mode="review_harness",
                        session_id=session_id,
                        system_prompt=full_harness_prompt,
                        user_prompt=payload.message,
                        response=full_harness_output,
                        instruction=payload.message,
                        duration_s=duration,
                        thinking_output=effective_thinking or None,
                        tool_calls=tool_calls if tool_calls else None,
                        model_used=f"{harness_id}:{harness_model_name}",
                        prompt_tokens=usage_prompt,
                        completion_tokens=usage_completion,
                        total_tokens=usage_prompt + usage_completion,
                        success=True,
                        context_window=harness_ctx_window,
                    )
                    if isinstance(log_entry, dict):
                        raw_id = log_entry.get("id")
                        log_id_val = str(raw_id) if raw_id is not None else None
                except Exception as log_err:
                    print(f"[Review] Failed to save telemetry log: {log_err}")

                yield {
                    "event": "message",
                    "data": json.dumps({
                        "status": "complete",
                        "total_issues": len(parsed_issues),
                        "log_id": log_id_val,
                        "log": log_entry if isinstance(log_entry, dict) else None,
                    }),
                }

            except Exception as e:
                duration = round(time.time() - t0, 2)
                for tc in tool_calls:
                    if tc.get("state") == "running":
                        tc["state"] = "error"
                        if not tc.get("error"):
                            tc["error"] = str(e)
                        if not tc.get("end_time"):
                            tc["end_time"] = datetime.utcnow().isoformat()
                        if tc.get("duration_s") is None and tc.get("start_time"):
                            try:
                                tc["duration_s"] = round(max(0.1, datetime.fromisoformat(tc["end_time"]).timestamp() - datetime.fromisoformat(tc["start_time"]).timestamp()), 1)
                            except Exception:
                                tc["duration_s"] = 0.1

                harness_ctx_window = HARNESS_DESCRIPTORS.get(harness_id, {}).get("context_window", 1048576)
                harness_model_name = HARNESS_DESCRIPTORS.get(harness_id, {}).get("name", harness_id)
                err_log_entry = None
                err_log_id = None
                try:
                    err_log_entry = _log_simple_assist(
                        mode="review_harness",
                        session_id=session_id,
                        system_prompt=full_harness_prompt,
                        user_prompt=payload.message,
                        response=full_harness_output or f"Review failed: {e}",
                        instruction=payload.message,
                        duration_s=duration,
                        thinking_output=full_harness_thinking or None,
                        tool_calls=tool_calls if tool_calls else None,
                        model_used=f"{harness_id}:{harness_model_name}",
                        prompt_tokens=usage_prompt,
                        completion_tokens=usage_completion,
                        total_tokens=usage_prompt + usage_completion,
                        success=False,
                        context_window=harness_ctx_window,
                    )
                    if isinstance(err_log_entry, dict):
                        raw_id = err_log_entry.get("id")
                        err_log_id = str(raw_id) if raw_id is not None else None
                except Exception as log_err:
                    print(f"[Review] Failed to log error telemetry: {log_err}")

                yield {
                    "event": "message",
                    "data": json.dumps({
                        "status": "error",
                        "detail": str(e),
                        "log_id": err_log_id,
                        "log": err_log_entry if isinstance(err_log_entry, dict) else None,
                    }),
                }
            finally:
                if session_id in _active_stop_events:
                    del _active_stop_events[session_id]
                if mcp_cfg_path:
                    cleanup_ephemeral_mcp_config(mcp_cfg_path)
                try:
                    if active_session_marker.exists() and active_session_marker.read_text(encoding="utf-8").strip() == session_id:
                        active_session_marker.unlink(missing_ok=True)
                except Exception:
                    pass
                clear_shared_session_marker(session_id)

        return EventSourceResponse(harness_event_generator())

    # ---------------------------------------------------------
    # Phase 1: 2-Stage Direct Endpoint Review Pipeline
    # ---------------------------------------------------------
    client = resolve_simple_assist_client()

    async def event_generator():
        stop_event = threading.Event()
        session_id = payload.session_id or f"rev_{uuid.uuid4().hex[:8]}"
        _active_stop_events[session_id] = stop_event

        planner_sys, planner_user = "", ""
        planner_raw_output = ""
        planner_thinking = ""
        planner_dur = 0.0
        planner_tokens = None
        plan = None

        triage_sys = ""
        compose_sys = ""
        calls = _ReviewCallLog()
        logged = False
        context_window: Optional[int] = None

        def log_unfinished(response: str) -> Tuple[Optional[str], Optional[Dict[str, Any]]]:
            """Log a review that failed or was stopped, with every call made so far."""
            nonlocal planner_thinking, logged
            logged = True
            if not planner_thinking:
                planner_thinking = getattr(client, "last_thinking_output", "") or ""
            if calls.outputs:
                response += "\n\nPartial Output:\n" + "\n\n".join(calls.outputs)
            if not calls.thinking:
                stray = getattr(client, "last_thinking_output", "") or ""
                if stray and stray != planner_thinking:
                    calls.thinking.append(stray)
            try:
                log_entry = _log_simple_assist(
                    mode="review",
                    session_id=payload.session_id,
                    system_prompt=f"{triage_sys}\n\n=== COMPOSE ===\n\n{compose_sys}" if triage_sys else planner_sys,
                    user_prompt="\n\n".join(calls.user_prompts) or payload.message,
                    response=response,
                    instruction=payload.message,
                    duration_s=planner_dur + calls.duration,
                    planner_duration_s=planner_dur,
                    writer_duration_s=calls.duration,
                    planner_system_prompt=planner_sys,
                    planner_user_prompt=planner_user,
                    planner_output=json.dumps(plan) if plan else (planner_raw_output or None),
                    thinking_output="\n\n".join(calls.thinking) or None,
                    planner_thinking_output=planner_thinking or None,
                    planner_tokens=planner_tokens,
                    planner_model=getattr(client, "model", None),
                    model_used=getattr(client, "last_model_used", getattr(client, "model", None)),
                    prompt_tokens=calls.prompt_tokens,
                    completion_tokens=calls.completion_tokens,
                    total_tokens=calls.prompt_tokens + calls.completion_tokens,
                    context_window=context_window,
                    success=False,
                )
            except Exception as log_ex:
                print(f"[Review] Error logging review failure telemetry: {log_ex}")
                return None, None
            if not isinstance(log_entry, dict):
                return None, None
            raw_id = log_entry.get("id")
            return (str(raw_id) if raw_id is not None else None), log_entry

        async def cancelled() -> bool:
            if stop_event.is_set() or await request.is_disconnected():
                stop_event.set()
                return True
            return False

        try:
            # Every stage sizes its calls to the endpoint's context window
            ep_name = settings.get("active_endpoint") or "active"
            context_window = get_active_context_window(settings)
            check_review_context(context_window, ep_name)

            # Stage 1: Planning (prompts built inside the try so a failure is reported and logged)
            planner_max_tokens, max_manifest_chars = planner_budget(context_window)
            planner_sys, planner_user = build_review_planner_prompts(
                active_file=payload.active_file,
                message=payload.message,
                max_manifest_chars=max_manifest_chars,
            )
            if await cancelled():
                return

            yield _sse({"status": "planning", "session_id": session_id})

            start_planner_time = time.time()
            used_stream = False
            try:
                if hasattr(client, "generate"):
                    gen = client.generate(
                        system_prompt=planner_sys,
                        user_prompt=planner_user,
                        stream=True,
                        temperature=0.1,
                        max_tokens=planner_max_tokens,
                        stop_event=stop_event,
                        reasoning="low",
                    )
                    if hasattr(gen, "__iter__"):
                        used_stream = True
                        for kind, chunk in gen:
                            if await cancelled():
                                return
                            if time.time() - start_planner_time > 120.0:
                                raise TimeoutError("Stage 1 review planning exceeded 120s wall-clock timeout.")
                            if kind == "thinking":
                                planner_thinking += chunk
                                yield _sse({"status": "thinking_chunk", "chunk": chunk})
                            elif kind == "chunk":
                                planner_raw_output += chunk
            except Exception as stream_err:
                if stop_event.is_set():
                    return
                if not planner_raw_output and not planner_thinking:
                    used_stream = False
                else:
                    raise stream_err

            if await cancelled():
                return

            if not used_stream or (not planner_raw_output and not planner_thinking):
                planner_raw_output = client.generate_to_completion(
                    system_prompt=planner_sys,
                    user_prompt=planner_user,
                    temperature=0.1,
                    max_tokens=planner_max_tokens,
                )
                if not planner_thinking:
                    planner_thinking = getattr(client, "last_thinking_output", "") or ""

            if stop_event.is_set() or await request.is_disconnected():
                stop_event.set()
                return

            planner_dur = time.time() - start_planner_time
            planner_tokens = getattr(client, "last_usage", None)
            if not planner_thinking:
                planner_thinking = getattr(client, "last_thinking_output", "") or ""
            # Endpoints that omit usage still get an estimate, so telemetry never shows zero tokens
            if not isinstance(planner_tokens, dict) or not (
                planner_tokens.get("prompt_tokens") or planner_tokens.get("completion_tokens")
            ):
                est_p_prompt = max(1, int((len(planner_sys or "") + len(planner_user or "")) / 3.8))
                est_p_comp = max(1, int((len(planner_thinking or "") + len(planner_raw_output or "")) / 3.8))
                planner_tokens = {
                    "prompt_tokens": est_p_prompt,
                    "completion_tokens": est_p_comp,
                    "total_tokens": est_p_prompt + est_p_comp,
                }
            if not isinstance(planner_tokens, dict) or not (
                planner_tokens.get("prompt_tokens") or planner_tokens.get("completion_tokens")
            ):
                est_p_prompt = max(1, int((len(planner_sys or "") + len(planner_user or "")) / 3.8))
                est_p_comp = max(1, int((len(planner_thinking or "") + len(planner_raw_output or "")) / 3.8))
                planner_tokens = {
                    "prompt_tokens": est_p_prompt,
                    "completion_tokens": est_p_comp,
                    "total_tokens": est_p_prompt + est_p_comp,
                }

            plan = parse_review_plan(planner_raw_output or planner_thinking, payload.active_file, payload.message)

            chapters_needed = plan.get("chapters_needed", [payload.active_file])
            context_needed = plan.get("context_needed", [])
            reasoning = plan.get("reasoning", "")

            # The active chapter is the review target; other planned chapters are reference only
            active_resolved = resolve_file_with_path(payload.active_file)
            active_path, active_text = active_resolved if active_resolved else (payload.active_file, "")
            reference_chapters = []
            for ch_path in chapters_needed:
                resolved_ch = resolve_file_with_path(ch_path)
                if resolved_ch is not None and resolved_ch[0] != active_path:
                    if all(resolved_ch[0] != p for p, _ in reference_chapters):
                        reference_chapters.append(resolved_ch)

            context_files_list = []
            for ctx_path in context_needed:
                resolved_ctx = resolve_file_with_path(ctx_path)
                if resolved_ctx is not None:
                    context_files_list.append(resolved_ctx)

            yield _sse({
                "status": "plan_resolved",
                "chapters_needed": [active_path] + [p for p, _ in reference_chapters],
                "context_needed": [p for p, _ in context_files_list],
                "reasoning": reasoning,
            })

            chapter = number_sentences(active_path, active_text)
            if not chapter.sentences:
                raise RuntimeError(f"Nothing to review: '{active_path}' is empty.")

            context_text = "\n\n".join(
                f"--- REFERENCE FILE: {p} ---\n{t}" for p, t in context_files_list
            )
            # Compose adds these only when they fit beside the chapter
            reference_text = "\n\n".join(
                f'<chapter file="{p}">\n{t}\n</chapter>' for p, t in reference_chapters
            )

            triage_sys = load_simple_prompt("review-triage.md")
            compose_sys = load_simple_prompt("review-compose.md")

            # Chunk the chapter to fit the window, then add whichever reference chapters still fit
            triage_fixed_chars = len(triage_sys) + len(build_triage_user_prompt(
                message=payload.message,
                quota=payload.max_issues,
                context_text=context_text,
                reference_chapters_text="",
                chapter_path=active_path,
                numbered_text="",
                chunk_label="part 10 of 10",
            )) + 60
            chunks, triage_spare_chars = fit_triage_chunks(
                chapter,
                payload.max_issues,
                whole_chapter=goal_needs_whole_chapter(payload.message),
                context_window=context_window,
                fixed_chars=triage_fixed_chars,
                endpoint_name=ep_name,
            )
            triage_reference_text = fit_reference_chapters(reference_chapters, triage_spare_chars)

            if await cancelled():
                return

            # Stage 2: Triage
            yield _sse({"status": "generating"})
            detector = RepetitionDetector(target_chapter_text=active_text)
            findings: List[TriageFinding] = []
            triage_ran_out = False
            found_so_far = 0

            for chunk in chunks:
                part = f"part {chunk.index + 1} of {len(chunks)}" if len(chunks) > 1 else ""
                yield _sse({
                    "status": "progress",
                    "message": f"Stage 2: Identifying issues{' in ' + part if part else ''}...",
                })
                yield _sse({
                    "status": "thinking_chunk",
                    "chunk": f"Identifying issues in {active_path}{' (' + part + ')' if part else ''}...\n\n",
                })
                numbered = render_numbered(chapter, chunk.sentences)
                allowed = {s.sid for s in chunk.sentences}
                retry_note = ""
                chunk_findings: List[TriageFinding] = []

                for attempt in range(2):
                    user_prompt = build_triage_user_prompt(
                        message=payload.message,
                        quota=chunk.quota,
                        context_text=context_text,
                        reference_chapters_text=triage_reference_text,
                        chapter_path=active_path,
                        numbered_text=numbered,
                        chunk_label=part,
                        retry_note=retry_note,
                    )
                    out_tokens, think_tokens = triage_allowance(chunk.quota, len(numbered), retry=attempt > 0)
                    max_tokens = min(
                        completion_headroom(context_window, len(triage_sys) + len(user_prompt)),
                        out_tokens + think_tokens,
                    )
                    guard = ThinkingGuard(detector, max_chars=int(think_tokens * CHARS_PER_TOKEN))
                    result = CallResult()
                    label = f"Triage{' ' + part if part else ''}{' (retry)' if attempt else ''}"
                    calls.begin(label, user_prompt, result)
                    line_buffer = ""
                    streamed_content = False
                    call_start = time.time()
                    told_waiting = False
                    async for kind, text in _with_heartbeat(stream_model_call(
                        client, triage_sys, user_prompt, result,
                        max_tokens=max_tokens, temperature=0.2, reasoning="off",
                        stop_event=stop_event, guard=guard,
                    )):
                        if await cancelled():
                            return
                        if kind == "heartbeat":
                            # Say what the silence is: reading the prompt, or partway through a line
                            elapsed = _elapsed(time.time() - call_start)
                            received = len(result.content) + len(result.thinking)
                            if not received:
                                state = f"waiting for the model to read the prompt, {elapsed}"
                                if not told_waiting:
                                    told_waiting = True
                                    yield _sse({
                                        "status": "thinking_chunk",
                                        "chunk": f"Waiting for the model to read the "
                                        f"~{estimate_tokens(len(triage_sys) + len(user_prompt)):,}-token prompt "
                                        "and start answering...\n\n",
                                    })
                            elif found_so_far:
                                state = f"{found_so_far} found, writing more ({received:,} chars, {elapsed})"
                            else:
                                state = f"model is writing ({received:,} chars, {elapsed})"
                            yield _sse({
                                "status": "progress",
                                "message": f"Stage 2: Identifying issues{' in ' + part if part else ''} · {state}...",
                            })
                        elif kind == "tripped":
                            yield _sse({
                                "status": "thinking_chunk",
                                "chunk": f"\n\n[Thinking cut off: {text}. Collecting findings so far...]\n\n",
                            })
                        elif kind == "thinking":
                            # Only endpoints that ignore the reasoning switch think here
                            yield _sse({"status": "thinking_chunk", "chunk": text})
                        elif kind == "chunk":
                            # Show each finding as a readable bullet once its line is complete
                            streamed_content = True
                            line_buffer += text
                            *done_lines, line_buffer = line_buffer.split("\n")
                            for line in done_lines:
                                bullet = _format_triage_line(line)
                                if bullet:
                                    found_so_far += 1
                                    yield _sse({"status": "thinking_chunk", "chunk": bullet})
                                    yield _sse({
                                        "status": "progress",
                                        "message": f"Stage 2: Identifying issues{' in ' + part if part else ''}"
                                        f" ({found_so_far} found)...",
                                    })
                    # The last unterminated line, or everything if the call fell back to non-streaming
                    for line in (line_buffer if streamed_content else result.content).splitlines():
                        bullet = _format_triage_line(line)
                        if bullet:
                            found_so_far += 1
                            yield _sse({"status": "thinking_chunk", "chunk": bullet})
                            yield _sse({
                                "status": "progress",
                                "message": f"Stage 2: Identifying issues{' in ' + part if part else ''}"
                                f" ({found_so_far} found)...",
                            })

                    calls.finish(label, result)

                    chunk_findings = parse_triage_lines(result.content, chapter, allowed, limit=chunk.quota)
                    if len(chunk_findings) < chunk.quota and result.thinking:
                        # Models sometimes write finished lines in thinking before being cut off
                        taken = [(f.start, f.end) for f in chunk_findings]
                        for f in parse_triage_lines(result.thinking, chapter, allowed):
                            if len(chunk_findings) >= chunk.quota:
                                break
                            if not any(f.start < e and s < f.end for s, e in taken):
                                chunk_findings.append(f)
                                taken.append((f.start, f.end))

                    if chunk_findings or not result.ran_out:
                        break
                    retry_note = (
                        "NOTE: Your previous attempt ran out of room while thinking. "
                        "Do not deliberate: write the finding lines immediately."
                    )

                if not chunk_findings and result.ran_out:
                    triage_ran_out = True
                findings.extend(sorted(chunk_findings, key=lambda f: f.start))

            findings = findings[: payload.max_issues]
            yield _sse({
                "status": "thinking_chunk",
                "chunk": f"\nIdentified {len(findings)} issue{'' if len(findings) == 1 else 's'} to address.\n",
            })
            # Lets the queue show how many suggestions are still being written
            yield _sse({"status": "findings", "total": len(findings)})
            issues_sent = 0
            for i, f in enumerate(findings):
                f.ref = f"F{i + 1}"

            if not findings:
                if triage_ran_out:
                    raise RuntimeError(
                        "Review model exhausted token limits during internal reasoning before listing any findings. "
                        "Try requesting fewer issues, a narrower goal, or an endpoint with reasoning disabled."
                    )
            else:
                # Stage 3: Compose diagnoses and replacements in small batches, with thinking on
                # and the story text in view; a call whose thinking is cut off is retried without it
                composed_chars = 0
                compose_error = ""
                # Smaller windows get smaller batches, so each finding keeps most of its thinking;
                # larger ones let the model weigh more options per finding before it picks
                batch_size, options = compose_plan(
                    context_window, len(compose_sys), payload.message, context_text, chapter, findings
                )
                batches = [findings[i : i + batch_size] for i in range(0, len(findings), batch_size)]
                for b_idx, batch in enumerate(batches):
                    yield _sse({
                        "status": "progress",
                        "message": f"Stage 3: Writing suggestions ({issues_sent}/{len(findings)} ready)...",
                    })
                    pending = batch
                    yield _sse({
                        "status": "thinking_chunk",
                        "chunk": f"\n\n#### Batch {b_idx + 1} of {len(batches)}: "
                        + ", ".join(f"{f.ref} ({f.sid})" for f in batch) + "\n\n",
                    })
                    compose_detector = RepetitionDetector(
                        target_chapter_text=active_text,
                        echo_limit=COMPOSE_ECHO_RATIO_LIMIT,
                        quoted_sentences=[chapter.text[slice(*passage_bounds(chapter, f))] for f in batch],
                        # Each finding may head its options and its pick once
                        cycle_limit=2 * len(batch) + 3,
                        list_limit=len(batch) + 3,
                        input_text=findings_text(chapter, batch),
                    )
                    earlier_notes = ""
                    for attempt in range(2):
                        thinking_on = attempt == 0
                        # Budget: output, then thinking, then retry notes, then story text
                        base_prompt = build_compose_user_prompt(
                            payload.message, context_text, chapter, pending, max_options=options,
                        )
                        min_story_chars = len(story_windows(chapter, pending, COMPOSE_WINDOW_STEPS[-1]))
                        out_tokens, think_tokens, _, story_chars = compose_allowance(
                            context_window, len(compose_sys) + len(base_prompt), len(pending),
                            min_story_chars, thinking=thinking_on,
                            think_tokens=compose_think_tokens(len(pending), options), options=options,
                        )
                        if thinking_on and think_tokens < COMPOSE_MIN_THINK_TOKENS:
                            # Too tight to think usefully: answer directly
                            thinking_on = False
                            out_tokens, think_tokens, _, story_chars = compose_allowance(
                                context_window, len(compose_sys) + len(base_prompt), len(pending),
                                min_story_chars, thinking=False, options=options,
                            )
                        bare_prompt = build_compose_user_prompt(
                            payload.message, context_text, chapter, pending,
                            earlier_notes=earlier_notes, notes_max_chars=story_chars - min_story_chars,
                            max_options=options,
                        )
                        chapter_view, reference_view = compose_story_context(
                            chapter, pending, reference_text,
                            max(0, story_chars - (len(bare_prompt) - len(base_prompt))),
                        )
                        user_prompt = build_compose_user_prompt(
                            payload.message, context_text, chapter, pending,
                            chapter_text=chapter_view, reference_chapters_text=reference_view,
                            earlier_notes=earlier_notes, notes_max_chars=story_chars - min_story_chars,
                            max_options=options,
                        )
                        max_tokens = min(
                            completion_headroom(context_window, len(compose_sys) + len(user_prompt)),
                            out_tokens + think_tokens,
                        )
                        # Longer allowances (more findings or options) get proportionally more time
                        think_seconds = max(150.0, think_tokens / 40)
                        guard = ThinkingGuard(
                            compose_detector, max_chars=int(think_tokens * CHARS_PER_TOKEN), max_seconds=think_seconds,
                        )
                        result = CallResult()
                        label = f"Compose batch {b_idx + 1}/{len(batches)}{' (retry)' if attempt else ''}"
                        calls.begin(label, user_prompt, result)
                        call_start = time.time()
                        try:
                            async for kind, text in _with_heartbeat(stream_model_call(
                                client, compose_sys, user_prompt, result,
                                max_tokens=max_tokens, temperature=0.4,
                                reasoning="low" if thinking_on else "off",
                                stop_event=stop_event, guard=guard, timeout_s=think_seconds + 150.0,
                            )):
                                if await cancelled():
                                    return
                                if kind == "heartbeat":
                                    elapsed = _elapsed(time.time() - call_start)
                                    state = (
                                        f"model is working, {elapsed}" if result.content or result.thinking
                                        else f"waiting for the model to read the prompt, {elapsed}"
                                    )
                                    yield _sse({
                                        "status": "progress",
                                        "message": f"Stage 3: Writing suggestions ({issues_sent}/{len(findings)} ready)"
                                        f" · batch {b_idx + 1} of {len(batches)}, {state}...",
                                    })
                                elif kind == "thinking":
                                    yield _sse({"status": "thinking_chunk", "chunk": text})
                                elif kind == "tripped":
                                    yield _sse({
                                        "status": "thinking_chunk",
                                        "chunk": f"\n\n[Thinking cut off: {text}.{' Retrying without thinking, from these notes...' if thinking_on else ''}]\n\n",
                                    })
                                elif kind == "chunk":
                                    composed_chars += len(text)
                                    yield _sse({"status": "chunk", "chunk": text, "char_count": composed_chars})
                        except Exception as e:
                            if stop_event.is_set():
                                return
                            # One failed call (a timeout, an endpoint error) costs only this batch
                            compose_error = str(e)
                            result.tripped = result.tripped or f"call failed: {e}"
                            calls.finish(label, result)
                            yield _sse({
                                "status": "thinking_chunk",
                                "chunk": f"\n\n[{label} failed: {e}. Skipping "
                                + ", ".join(f.ref for f in pending) + ".]\n\n",
                            })
                            break

                        calls.finish(label, result)

                        composed = parse_compose_output(result.content)
                        if result.thinking:
                            for ref, entry in parse_compose_output(result.thinking).items():
                                composed.setdefault(ref, entry)

                        batch_issues = [
                            issue
                            for f in pending
                            if f.ref in composed and (issue := build_issue(chapter, f, composed[f.ref]))
                        ]
                        if batch_issues:
                            issues_sent += len(batch_issues)
                            yield _sse({"status": "issues", "issues": batch_issues})
                            yield _sse({
                                "status": "thinking_chunk",
                                "chunk": f"\n\n✓ {len(batch_issues)} suggestion"
                                f"{'' if len(batch_issues) == 1 else 's'} added to the queue.\n",
                            })

                        # Findings the model chose to drop are fine; only retry when the call broke
                        broken = result.ran_out or not composed
                        pending = [f for f in pending if f.ref not in composed]
                        if not pending or not broken:
                            break
                        # The retry answers without thinking, so hand it the analysis already done
                        earlier_notes = result.thinking

                if issues_sent == 0:
                    raise RuntimeError(
                        f"Review found {len(findings)} passages but the model failed to write suggestions for them."
                        + (f" Last error: {compose_error}" if compose_error else "")
                    )

            # Log AI Assist telemetry
            log_entry = _log_simple_assist(
                mode="review",
                session_id=payload.session_id,
                system_prompt=f"{triage_sys}\n\n=== COMPOSE ===\n\n{compose_sys}",
                user_prompt="\n\n".join(calls.user_prompts),
                response="\n\n".join(calls.outputs),
                instruction=payload.message,
                duration_s=planner_dur + calls.duration,
                planner_duration_s=planner_dur,
                writer_duration_s=calls.duration,
                planner_system_prompt=planner_sys,
                planner_user_prompt=planner_user,
                planner_output=json.dumps(plan),
                thinking_output="\n\n".join(calls.thinking) or reasoning or None,
                planner_thinking_output=planner_thinking or None,
                planner_tokens=planner_tokens,
                planner_model=getattr(client, "model", None),
                model_used=getattr(client, "last_model_used", getattr(client, "model", None)),
                prompt_tokens=calls.prompt_tokens,
                completion_tokens=calls.completion_tokens,
                total_tokens=calls.prompt_tokens + calls.completion_tokens,
                context_window=context_window,
                success=True,
            )
            logged = True

            log_id_val = None
            if isinstance(log_entry, dict):
                raw_id = log_entry.get("id")
                log_id_val = str(raw_id) if raw_id is not None else None

            yield _sse({
                "status": "complete",
                "total_issues": issues_sent,
                "prompt_tokens": calls.prompt_tokens,
                "log_id": log_id_val,
                "log": log_entry if isinstance(log_entry, dict) else None,
            })

        except Exception as e:
            if stop_event.is_set():
                return  # logged as stopped below

            err_msg = str(e)
            if "readtimeout" in type(e).__name__.lower() or "of inactivity" in err_msg.lower():
                ep_label = getattr(client, "model", getattr(client, "last_model_used", "AI endpoint"))
                err_msg = f"Request to AI endpoint timed out after inactivity ({ep_label}). Please retry or check endpoint availability."

            calls.close_open(f"call failed: {err_msg}")
            log_id_val, err_log_entry = log_unfinished(f"Failure: {err_msg}")
            yield _sse({"status": "error", "detail": err_msg, "log_id": log_id_val, "log": err_log_entry})
        finally:
            if session_id in _active_stop_events:
                del _active_stop_events[session_id]
            # Stop button, closed tab or cancelled stream: log what the review had got through
            if not logged:
                reason = "stopped by user" if stop_event.is_set() else "stream closed before the review finished"
                calls.close_open(reason)
                log_unfinished(
                    f"Stopped: {reason} after {_elapsed(planner_dur + calls.duration)}"
                    f" ({len(calls.outputs)} call{'' if len(calls.outputs) == 1 else 's'} recorded)."
                )

    # Reject windows too small for any review before opening the stream. Chapter length is not
    # checked here: each stage sizes its calls to the window (chunking, narrower story windows).
    try:
        check_review_context(
            get_active_context_window(settings), settings.get("active_endpoint") or "active"
        )
    except ReviewContextError as e:
        raise HTTPException(status_code=400, detail=str(e))

    return EventSourceResponse(event_generator())


@router.post("/review/stop/{session_id}")
def stop_review_generation(session_id: str):
    """Signal stop_event for an active review session (Phase 1 endpoint or Phase 2 harness)."""
    event = _active_stop_events.get(session_id)
    if event:
        event.set()
    return {"status": "ok"}


# A harness revision is one agent turn: slower than an endpoint call, so it gets longer
HARNESS_REVISION_TIMEOUT_S = 300.0


def _harness_context_window(settings: dict, harness_id: str) -> int:
    configured = ((settings.get("harnesses") or {}).get(harness_id) or {}).get("context_window")
    try:
        return int(configured or HARNESS_DESCRIPTORS[harness_id].get("context_window") or 200000)
    except (TypeError, ValueError):
        return 200000


def _harness_model_label(settings: dict, harness_id: str) -> str:
    desc = HARNESS_DESCRIPTORS[harness_id]
    model = ((settings.get("harnesses") or {}).get(harness_id) or {}).get("model")
    return f"{harness_id}:{model or desc.get('name', harness_id)}"


def _parse_harness_line(stream: str, line: str, state: dict) -> list:
    if stream == "codex":
        return _parse_codex_line(line, state)
    if stream == "claude":
        return _parse_claude_line(line)
    if stream == "agy":
        return _parse_agy_line(line, state)
    return _parse_opencode_line(line)


def _run_harness_call(harness_id: str, system_prompt: str, user_prompt: str, result: CallResult,
                      timeout_s: float = HARNESS_REVISION_TIMEOUT_S) -> None:
    """One harness turn for a single-shot task, with its reply, thinking and usage in `result`.

    Runs in chat mode (opencode's read-only plan agent) without the MCP bridge. Raises
    RuntimeError when the CLI exits non-zero, with what it printed.
    """
    workspace = str(storage.workspace_dir.resolve())
    argv = _resolve_harness_argv(harness_id, f"{system_prompt}\n\n{user_prompt}", workspace, mode="chat")
    stream = HARNESS_DESCRIPTORS[harness_id].get("stream")
    usage = {"prompt_tokens": 0, "completion_tokens": 0}
    started = time.time()

    def apply(events: list) -> None:
        for kind, val in events:
            if kind in ("chunk", "error_text"):
                result.content += val
            elif kind == "thinking":
                result.thinking += val
            elif kind == "usage":
                usage["prompt_tokens"] += val.get("prompt_tokens", 0)
                usage["completion_tokens"] += val.get("completion_tokens", 0)

    async def collect() -> Tuple[int, str]:
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()
        stop = threading.Event()
        task = loop.create_task(run_harness(argv, workspace, stop, queue))
        deadline = loop.time() + timeout_s
        raw, buf, state, returncode = "", "", {}, 0
        try:
            while True:
                try:
                    kind, val = await asyncio.wait_for(queue.get(), timeout=max(0.1, deadline - loop.time()))
                except asyncio.TimeoutError:
                    result.tripped = f"exceeded {int(timeout_s)}s"
                    break
                if kind == "chunk":
                    raw += val
                    if not stream:
                        result.content += val
                        continue
                    buf += val
                    *lines, buf = buf.split("\n")
                    for line in lines:
                        apply(_parse_harness_line(stream, line, state))
                elif kind in ("done", "exit"):
                    returncode = val if isinstance(val, int) else 0
                    break
                elif kind == "error":
                    raise val
            if buf and stream:
                apply(_parse_harness_line(stream, buf, state))
        finally:
            stop.set()
            await asyncio.gather(task, return_exceptions=True)
        return returncode, raw

    # Sync endpoints run on a worker thread, which has no event loop of its own
    returncode, raw = asyncio.run(collect())
    result.duration = time.time() - started
    result.usage = usage
    if returncode != 0:
        printed = (result.content.strip() or _strip_ansi(raw).strip()).splitlines()
        name = HARNESS_DESCRIPTORS[harness_id].get("name", harness_id)
        raise RuntimeError(f"{name} exited with code {returncode}: " + ("\n".join(printed[-5:])[:800] or "no output"))


@router.post("/review/regenerate")
@router.post("/review/refine")
def review_regenerate_endpoint(payload: ReviewRegenerateRequest):
    """Revise one review suggestion again from the in-editor popover.

    Regenerate (no guidance) asks for a different fix; refine carries out the author's guidance.
    The call sees the same story as Stage 3 compose (the whole chapter or windows around the
    passage, the context files, reference chapters that fit), weighs a few options in its thinking
    and picks one. Thinking that is cut off is retried without thinking, from its notes. The
    revision may change neighbouring words, so the response carries the new span to anchor.
    """
    settings = storage.get_settings()
    # A harness review's revisions come from the harness's own model, unless the MCP bridge is
    # on: then they stay on the unmoderated endpoint, as the review's wording work did
    harness_id = payload.harness if payload.harness in HARNESS_DESCRIPTORS else None
    use_harness = harness_id is not None and not is_endpoint_configured()
    client = None
    if use_harness:
        context_window = _harness_context_window(settings, harness_id)
    else:
        context_window = get_active_context_window(settings)
        try:
            check_review_context(context_window, settings.get("active_endpoint") or "active")
        except ReviewContextError as e:
            raise HTTPException(status_code=400, detail=str(e))
        client = resolve_simple_assist_client()
    system_prompt = load_simple_prompt("review-regenerate.md")
    guidance = payload.user_guidance.strip()
    mode = "review_refine" if guidance else "review_regenerate"
    instruction = guidance or "Regenerate alternative suggestion"

    resolved = resolve_file_with_path(payload.active_file)
    chapter_path, saved_text = resolved if resolved else (payload.active_file, "")
    try:
        chapter, finding = build_refine_target(
            chapter_path, saved_text, payload.quote, payload.prefix, payload.suffix,
            payload.preceding_context, payload.following_context, payload.category, payload.diagnosis,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    context_files_list = []
    for ctx_path in payload.context_files:
        resolved_ctx = resolve_file_with_path(ctx_path)
        if resolved_ctx is not None:
            context_files_list.append(resolved_ctx)
    context_text = "\n\n".join(f"--- REFERENCE FILE: {p} ---\n{t}" for p, t in context_files_list)
    reference_chapters = []
    for ch_path in payload.reference_chapters:
        resolved_ch = resolve_file_with_path(ch_path)
        if resolved_ch is not None and resolved_ch[0] != chapter.path:
            if all(resolved_ch[0] != p for p, _ in reference_chapters):
                reference_chapters.append(resolved_ch)
    reference_text = "\n\n".join(f'<chapter file="{p}">\n{t}\n</chapter>' for p, t in reference_chapters)

    goal = payload.author_goal or "None given."
    prev_text = (
        previous_passage(chapter, finding, payload.previous_replacement)
        if payload.previous_replacement.strip() else ""
    )
    original = chapter.text[slice(*passage_bounds(chapter, finding))]
    # Larger windows let the model weigh more options; it still has to pick one
    options = refine_option_count(
        context_window,
        len(system_prompt) + len(build_refine_user_prompt(goal, context_text, chapter, finding, prev_text, guidance)),
        chapter, finding,
    )
    # Options are listed once, so allow a few more list headings than options before calling it a loop
    detector = RepetitionDetector(
        target_chapter_text=chapter.text,
        echo_limit=COMPOSE_ECHO_RATIO_LIMIT,
        quoted_sentences=[original],
        cycle_limit=options + 3,
        input_text=f"{findings_text(chapter, [finding])}\n{prev_text}\n{guidance}",
    )
    # A guided refine should follow the guidance closely; a regenerate should explore
    temperature = 0.5 if guidance else 0.8

    calls = _ReviewCallLog()
    revised: Optional[str] = None
    error: Optional[str] = None
    earlier_notes = ""
    if use_harness:
        # One agent turn: the harness manages its own thinking, so there is no no-thinking retry
        story_budget = int(context_window * CHARS_PER_TOKEN * 0.6) - len(system_prompt) - len(
            build_refine_user_prompt(goal, context_text, chapter, finding, prev_text, guidance, max_options=options)
        )
        chapter_view, reference_view = compose_story_context(chapter, [finding], reference_text, max(0, story_budget))
        user_prompt = build_refine_user_prompt(
            goal, context_text, chapter, finding, prev_text, guidance,
            chapter_text=chapter_view, reference_chapters_text=reference_view, max_options=options,
        )
        result = CallResult()
        label = f"{'Refine' if guidance else 'Regenerate'} ({HARNESS_DESCRIPTORS[harness_id].get('name', harness_id)})"
        calls.begin(label, user_prompt, result)
        try:
            _run_harness_call(harness_id, system_prompt, user_prompt, result)
        except Exception as e:
            error = f"Harness call failed: {e}"
        calls.finish(label, result)
        if error is None:
            revised = parse_refine_output(result.content) or parse_refine_output(result.thinking)
            if revised is None:
                cause = f"cut off: {result.tripped}" if result.tripped else "no revision in the reply"
                error = f"The harness did not return a revision ({cause})."
    else:
        for attempt in range(2):
            thinking_on = attempt == 0
            # Budget: output, then thinking, then retry notes, then story text (as in compose)
            base_prompt = build_refine_user_prompt(
                goal, context_text, chapter, finding, prev_text, guidance, max_options=options,
            )
            min_story_chars = len(story_windows(chapter, [finding], COMPOSE_WINDOW_STEPS[-1]))
            out_tokens, think_tokens, _, story_chars = compose_allowance(
                context_window, len(system_prompt) + len(base_prompt), 1, min_story_chars,
                thinking=thinking_on, think_tokens=refine_think_tokens(options),
            )
            if thinking_on and think_tokens < COMPOSE_MIN_THINK_TOKENS:
                thinking_on = False
                out_tokens, think_tokens, _, story_chars = compose_allowance(
                    context_window, len(system_prompt) + len(base_prompt), 1, min_story_chars, thinking=False,
                )
            notes_max_chars = story_chars - min_story_chars
            bare_prompt = build_refine_user_prompt(
                goal, context_text, chapter, finding, prev_text, guidance,
                earlier_notes=earlier_notes, notes_max_chars=notes_max_chars, max_options=options,
            )
            chapter_view, reference_view = compose_story_context(
                chapter, [finding], reference_text, max(0, story_chars - (len(bare_prompt) - len(base_prompt))),
            )
            user_prompt = build_refine_user_prompt(
                goal, context_text, chapter, finding, prev_text, guidance,
                chapter_text=chapter_view, reference_chapters_text=reference_view,
                earlier_notes=earlier_notes, notes_max_chars=notes_max_chars, max_options=options,
            )
            max_tokens = min(
                completion_headroom(context_window, len(system_prompt) + len(user_prompt)),
                out_tokens + think_tokens,
            )
            guard = ThinkingGuard(
                detector, max_chars=int(think_tokens * CHARS_PER_TOKEN), max_seconds=60.0 + 10.0 * options,
            )
            result = CallResult()
            label = f"{'Refine' if guidance else 'Regenerate'}{' (retry without thinking)' if attempt else ''}"
            calls.begin(label, user_prompt, result)
            try:
                for _ in stream_model_call(
                    client, system_prompt, user_prompt, result,
                    max_tokens=max_tokens, temperature=temperature,
                    reasoning="low" if thinking_on else "off",
                    stop_event=None, guard=guard, timeout_s=150.0,
                ):
                    pass
            except Exception as e:
                calls.finish(label, result)
                error = f"Model call failed: {e}"
                break
            calls.finish(label, result)

            revised = parse_refine_output(result.content) or parse_refine_output(result.thinking)
            if revised is not None:
                break
            # The retry answers without thinking, so hand it the options already weighed
            earlier_notes = result.thinking
            if result.tripped:
                cause = f"thinking cut off: {result.tripped}"
            elif result.finish_reason == "length":
                cause = "ran out of tokens"
            else:
                cause = "no revision in the reply"
            error = f"The model did not return a revision ({cause})."

    issue = None
    if revised is not None:
        issue = build_issue(chapter, finding, {"diagnosis": payload.diagnosis, "revised_passage": revised})
        if issue is None:
            error = "The model's revision left the passage unchanged."
        elif issue["exact_quote"] == payload.quote and issue["suggested_replacement"] == payload.previous_replacement:
            issue, error = None, "The model returned the same suggestion again. Try again, or refine it with guidance."

    raw_model_used = (
        _harness_model_label(settings, harness_id) if use_harness
        else getattr(client, "last_model_used", None) or getattr(client, "model", None)
    )
    outputs = "\n\n".join(calls.outputs)
    log_entry = _log_simple_assist(
        mode=mode,
        session_id=payload.session_id,
        system_prompt=system_prompt,
        user_prompt="\n\n".join(calls.user_prompts),
        response=outputs if issue else f"Failure: {error}\n\n{outputs}",
        instruction=instruction,
        selected_text=issue["exact_quote"] if issue else payload.quote,
        duration_s=calls.duration,
        writer_duration_s=calls.duration,
        thinking_output="\n\n".join(calls.thinking) or None,
        model_used=raw_model_used if isinstance(raw_model_used, str) else None,
        prompt_tokens=calls.prompt_tokens,
        completion_tokens=calls.completion_tokens,
        total_tokens=calls.prompt_tokens + calls.completion_tokens,
        success=issue is not None,
    )
    log_id_val = str(log_entry.get("id")) if isinstance(log_entry, dict) and log_entry.get("id") is not None else None

    if issue is None:
        return JSONResponse(
            status_code=500,
            content={"detail": error, "log_id": log_id_val, "log": log_entry},
        )
    return {
        "suggested_replacement": issue["suggested_replacement"],
        "exact_quote": issue["exact_quote"],
        "prefix": issue["prefix"],
        "suffix": issue["suffix"],
        "log_id": log_id_val,
        "log": log_entry,
    }


@router.get("/sanitization-logs")
def get_sanitization_logs(session_id: Optional[str] = None):
    """Retrieve the recent MCP uncensored model delegation / cache events from outputs/ai_logs/mcp_sanitizations.json."""
    settings = storage.get_settings()
    custom_ws = settings.get("linked_workspace_dir")
    env_ws = os.environ.get("MARGIN_WORKSPACE_DIR")
    candidate_paths = []
    if env_ws:
        candidate_paths.append(Path(env_ws) / "outputs" / "ai_logs" / "mcp_sanitizations.json")
    candidate_paths.append(storage.workspace_dir / "outputs" / "ai_logs" / "mcp_sanitizations.json")
    if custom_ws:
        candidate_paths.append(Path(custom_ws) / "outputs" / "ai_logs" / "mcp_sanitizations.json")
    if not any(p.exists() for p in candidate_paths):
        candidate_paths.append(Path("sample-workspace") / "outputs" / "ai_logs" / "mcp_sanitizations.json")
        candidate_paths.append(Path(".") / "outputs" / "ai_logs" / "mcp_sanitizations.json")

    all_entries = []
    seen_ids = set()
    for logs_file in candidate_paths:
        try:
            if logs_file.exists():
                entries = json.loads(logs_file.read_text(encoding="utf-8"))
                if isinstance(entries, list):
                    for e in entries:
                        eid = e.get("id") or f"{e.get('timestamp')}_{e.get('tool')}_{e.get('file_path')}"
                        if eid not in seen_ids:
                            seen_ids.add(eid)
                            all_entries.append(e)
                    if all_entries:
                        break
        except Exception:
            continue
    if all_entries:
        if session_id:
            all_entries = [e for e in all_entries if e.get("session_id") == session_id]
        all_entries.sort(key=lambda x: str(x.get("timestamp") or ""), reverse=True)
        return all_entries[:100]
    return []


def _collect_candidate_dirs() -> List[Path]:
    settings = storage.get_settings()
    custom_ws = settings.get("linked_workspace_dir")
    env_ws = os.environ.get("MARGIN_WORKSPACE_DIR")
    candidate_dirs = []
    if env_ws:
        candidate_dirs.append(Path(env_ws))
    if custom_ws:
        candidate_dirs.append(Path(custom_ws))
    candidate_dirs.append(storage.workspace_dir)
    candidate_dirs.append(Path("sample-workspace"))
    candidate_dirs.append(Path("."))
    return candidate_dirs


@router.get("/sanitization-cache-status")
def get_sanitization_cache_status():
    """Return whether any persistent delegation or sanitization cache files exist."""
    candidate_dirs = _collect_candidate_dirs()
    cache_file_count = 0
    seen_dirs = set()
    for d in candidate_dirs:
        try:
            resolved = str(d.resolve()) if d.exists() else str(d)
        except Exception:
            resolved = str(d)
        if resolved in seen_dirs:
            continue
        seen_dirs.add(resolved)
        cache_dir = d / "outputs" / "cache"
        if cache_dir.exists() and cache_dir.is_dir():
            try:
                for f in cache_dir.rglob("*"):
                    if f.is_file():
                        cache_file_count += 1
            except Exception:
                pass
        log_file = d / "outputs" / "ai_logs" / "mcp_sanitizations.json"
        if log_file.exists():
            try:
                entries = json.loads(log_file.read_text(encoding="utf-8"))
                if isinstance(entries, list):
                    for e in entries:
                        if e.get("cached") or e.get("status") == "cached":
                            cache_file_count += 1
            except Exception:
                pass

    return {
        "has_cache": cache_file_count > 0,
        "count": cache_file_count,
    }


@router.post("/clear-sanitization-cache")
def clear_sanitization_cache_endpoint():
    """Clear all cached sanitization/audit fact files and delegation logs across workspaces to force fresh requests."""
    import shutil
    try:
        import margin_mcp_server
        margin_mcp_server.clear_sanitization_cache()
    except Exception:
        pass

    candidate_dirs = _collect_candidate_dirs()
    cleared = []
    seen_dirs = set()
    for d in candidate_dirs:
        try:
            resolved = str(d.resolve()) if d.exists() else str(d)
        except Exception:
            resolved = str(d)
        if resolved in seen_dirs:
            continue
        seen_dirs.add(resolved)

        cache_dir = d / "outputs" / "cache"
        if cache_dir.exists():
            try:
                shutil.rmtree(cache_dir, ignore_errors=True)
                cleared.append(str(cache_dir))
            except Exception:
                pass

        log_file = d / "outputs" / "ai_logs" / "mcp_sanitizations.json"
        if log_file.exists():
            try:
                log_file.unlink(missing_ok=True)
                cleared.append(str(log_file))
            except Exception:
                pass
    return {"status": "ok", "cleared": cleared}
