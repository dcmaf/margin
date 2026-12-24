import json
import logging
import subprocess
import sys
import uuid
import asyncio
import difflib
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from api.services.file_storage import storage
from api.services.endpoint_queue import endpoint_key, endpoint_queue, queued_message, wait_for_turn
from api.services.assist_helpers import extract_anchor_context, load_simple_prompt
import llm
import config
from api.services import context_injector
from api.services.folder_rules import NOT_ESTABLISHED_FOLDERS, PLANS_FOLDER, is_plan_path, plan_header
from api.services.plan_docs import plans_prompt_block
from api.services.writing_preferences import with_preferences
from api.services import harness_env
from api.services import prompt_files
from api.services.harness_registry import HARNESS_DESCRIPTORS
from api.services.harness_turn import HarnessTurnResult, command_for_log, exit_error, finish_running_tools, stream_harness_turn
from api.services.harness_mcp import (
    is_endpoint_configured,
    create_ephemeral_mcp_config,
    cleanup_ephemeral_mcp_config,
    clear_shared_session_marker,
    codex_mcp_overrides,
    harness_mcp_env,
    mcp_allow_rules,
    write_shared_session_marker,
)

router = APIRouter(prefix="/api/assist", tags=["assist"])
logger = logging.getLogger(__name__)


class HarnessArgv(list):
    """A harness command line plus the prompt bytes to pipe to its stdin.

    The prompt never goes in argv: Windows caps a command line at 32,767 chars and
    review/revision prompts carrying chapter text exceed it (WinError 206 "The filename
    or extension is too long"). Carrying stdin on the argv keeps the two together
    through every caller down to run_harness.
    """

    stdin_data: Optional[bytes] = None


def _encode_harness_prompt(prompt_stdin: str, prompt: str) -> bytes:
    if prompt_stdin == "agy_stream_json":
        # One NDJSON line = one turn; json.dumps escapes the prompt's newlines.
        return (json.dumps({"event": "user", "message": {"content": prompt}}) + "\n").encode("utf-8")
    return prompt.encode("utf-8")


def _resolve_harness_argv(harness_id: str, prompt: str, cwd: str, mode: str = "edit",
                         resume_id: Optional[str] = None,
                         mcp_config_path: Optional[str] = None,
                         fork: bool = False, read_only: bool = False) -> HarnessArgv:
    """Build argv for a harness, honoring custom executable paths in settings
    (`harnesses: { "<id>": { "executable": "/custom/path" } }`).

    resume_id continues a previous harness conversation (one Margin session
    maps to one harness session) instead of starting cold: no assembled
    history is needed in the prompt and the agent keeps its file context.
    mcp_config_path passes a transient MCP server configuration file to the harness.
    read_only has the CLI refuse file edits, where it can (Antigravity has no such mode).
    The prompt is returned in `.stdin_data`, not argv (see HarnessArgv).
    """
    desc = HARNESS_DESCRIPTORS.get(harness_id)
    if not desc:
        raise ValueError(f"Unknown harness: {harness_id}")
    s = storage.get_settings()
    overrides = s.get("harnesses") or {}
    custom = (overrides.get(harness_id) or {}).get("executable")
    exe = custom or harness_env.which_harness(desc["command"])
    if not exe:
        raise ValueError(
            f"{desc['name']} not found — install it or set a custom path in Settings > Harnesses"
        )
    argv = HarnessArgv([exe])
    if desc.get("subcommand"):
        argv.append(desc["subcommand"])
    if resume_id:
        if fork and not desc.get("fork_flag"):
            raise ValueError(f"{harness_id} does not support session forking.")
        # codex takes `exec resume <id>`; the rest take a flag. Either way
        # it goes right after the subcommand, ahead of all other flags, so
        # the prompt (always last) is unaffected.
        if desc.get("resume_subcommand"):
            argv += [desc["resume_subcommand"], resume_id]
        elif desc.get("resume_flag"):
            argv += [desc["resume_flag"], resume_id]
        if fork and desc.get("fork_flag"):
            argv.append(desc["fork_flag"])
    model = (overrides.get(harness_id) or {}).get("model")
    if model and desc.get("model_flag"):
        argv += [desc["model_flag"], model]
    agent = (desc.get("mode_agents") or {}).get(mode)
    if agent and desc.get("agent_flag"):
        argv += [desc["agent_flag"], agent]
    if desc.get("format_args"):
        argv += list(desc["format_args"])
    # MCP bridge (before workspace and prompt): a config-file flag where the CLI has one,
    # inline config overrides for codex. opencode gets it through the environment
    # (harness_mcp_env), so the callers add that to the process env.
    if mcp_config_path and desc.get("mcp_config_flag"):
        argv += [desc["mcp_config_flag"], str(mcp_config_path)]
        rules = mcp_allow_rules(str(mcp_config_path))
        if rules and desc.get("mcp_allow_flag"):
            # "=" form: --allowedTools is variadic and would otherwise swallow the next args
            argv.append(f"{desc['mcp_allow_flag']}={','.join(rules)}")
    elif mcp_config_path and desc.get("mcp_transport") == "codex_overrides":
        argv += codex_mcp_overrides(str(mcp_config_path))
    # Workspace scope BEFORE the prompt args: agy's --print swallows the next
    # arg, so prompt_args must always be last.
    if desc.get("workspace_flag"):
        argv += [desc["workspace_flag"], cwd]
    extra = (desc.get("read_only_args") if read_only else None) or desc.get("extra_args")
    if extra:
        argv += list(extra)
    if desc.get("cwd_flag"):
        argv += [desc["cwd_flag"], cwd]
    argv += list(desc.get("prompt_args") or [])
    argv.stdin_data = _encode_harness_prompt(desc.get("prompt_stdin", "text"), prompt)
    return argv

# Agent CLIs emit terminal formatting (colors, spinners: ✗ ✱ → $).
# Strip ANSI escape sequences so chat output/history stays readable.
_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\r")


def _strip_ansi(text: str) -> str:
    return _ANSI_RE.sub("", text)


def _summarize_tool_input(tool: str, state: dict) -> str:
    """Compact one-line summary for a tool call (name + file, no content)."""
    inp = (state or {}).get("input") or {}
    for key in ("filePath", "file_path", "path", "file", "pattern", "command"):
        val = inp.get(key)
        if val:
            s = str(val)
            return s.split("/")[-1] if "/" in s and key != "command" else s[:80]
    return ""


def _tool_event_path(state: dict) -> str:
    """Full file path from a tool input, workspace-relative when possible.

    Lets the frontend hot-refresh the sidebar when the agent writes files.
    """
    inp = (state or {}).get("input") or {}
    for key in ("filePath", "file_path", "path", "file"):
        val = inp.get(key)
        if not val:
            continue
        p = str(val)
        try:
            return str(Path(p).resolve().relative_to(storage.workspace_dir.resolve()))
        except Exception:
            return p  # already relative, or outside the workspace
    return ""


def _format_tool_parameters(params: dict) -> tuple:
    """Format dictionary parameters into a readable summary string and extracted primary path."""
    if not isinstance(params, dict):
        return "", ""
    path = ""
    for key in ("TargetFile", "AbsolutePath", "FilePath", "Path", "relative_path", "chapter_file", "file_path", "chapter"):
        if params.get(key):
            path = str(params[key]).replace("\\", "/")
            break

    parts = []
    priority_order = [
        "relative_path", "chapter_file", "file_path", "chapter",
        "character_name", "character", "character_a", "character_b",
        "TargetFile", "AbsolutePath", "FilePath", "Path",
        "StartLine", "EndLine", "CommandLine", "question",
        "insert_after_anchor", "tone", "folder"
    ]
    all_keys = list(params.keys())
    sorted_keys = sorted(
        all_keys,
        key=lambda k: (priority_order.index(k) if k in priority_order else 999, k)
    )

    for k in sorted_keys:
        if k in ("toolAction", "toolSummary") or params[k] is None or params[k] == "":
            continue
        v = params[k]
        v_str = str(v).strip().replace("\\", "/")
        if ("/" in v_str or "\\" in str(v)) and not v_str.endswith("/"):
            try:
                ws_res = storage.workspace_dir.resolve().as_posix()
                if v_str.lower().startswith(ws_res.lower()):
                    v_clean = v_str[len(ws_res):].lstrip("/")
                else:
                    v_clean = v_str.split("/")[-1]
            except Exception:
                v_clean = v_str.split("/")[-1]
        elif k in ("question", "editorial_instruction", "narrative_beats", "Prompt", "CommandLine"):
            v_clean = v_str[:1000]
        else:
            v_clean = v_str[:250]
        parts.append(f"{k}: {v_clean}")

    detail = ", ".join(parts) if parts else ""
    return detail, path


def _queue_tool(tool: str, inp: dict):
    """Build a ('tool', {...}) queue item shared by all structured parsers."""
    state = {"input": inp}
    now_iso = datetime.utcnow().isoformat()
    return ("tool", {
        "tool": tool,
        "detail": _summarize_tool_input(tool, state),
        "path": _tool_event_path(state) or None,
        "parameters": inp if isinstance(inp, dict) else None,
        "timestamp": now_iso,
        "start_time": now_iso,
        "end_time": now_iso,
        "duration_s": 0.1,
        "state": "done",
    })


_READ_TOOLS = {
    "read", "glob", "grep",
    "view_file", "view_file_outline", "view_code_item",
    "find_by_name", "grep_search", "list_dir",
}
_READ_TOOL_PREFIXES = (
    "margin_get_", "margin_ask_", "margin_audit_",
    "margin_search", "margin_list_", "margin_read_",
    "margin_extract_", "margin_record_",
)

# Shell verbs that mutate the workspace: deletions (and moves/copies) arrive
# as path-less `bash` tool events, so the detail string is the only signal.
_MUTATING_SHELL_RE = re.compile(
    r"(^|[;&|]\s*|\bsudo\s+)(rm|mv|cp|mkdir|rmdir|touch|unlink|ln|tee)\b",
    re.IGNORECASE,
)


def _is_write_tool(tool: str, path: Optional[str], detail: str = "") -> bool:
    """True when a tool event modified (or created) a file.

    Reads/globs/greps and path-less non-mutating calls (mcp, plain bash)
    don't count: a run that only read files but emitted error text failed
    to deliver.
    """
    t = str(tool).lower()
    base = t.split("__")[-1]
    if base in _READ_TOOLS or base.startswith(_READ_TOOL_PREFIXES):
        return False
    if path:
        return True
    if t in ("bash", "shell", "command", "command_execution"):
        return bool(_MUTATING_SHELL_RE.search(detail or ""))
    return False


def _harness_run_ok(saw_error_text: bool, did_write: bool) -> bool:
    """Success for a harness run: error text with no file writes means the
    turn failed to deliver (e.g. a denied tool aborted it), so retries read
    as failures instead of completions."""
    return not (saw_error_text and not did_write)


def _record_tool_call(tool_calls: list, qval: dict) -> None:
    """Record or update a tool call in tool_calls ensuring exactly one entry per tool invocation."""
    st = qval.get("state", "done")
    tool_name = qval.get("tool", "tool")
    detail = qval.get("detail", "")
    now_iso = datetime.utcnow().isoformat()

    if st == "running":
        matching_idx = None
        for i in reversed(range(len(tool_calls))):
            if tool_calls[i].get("tool") == tool_name and tool_calls[i].get("state") == "running":
                if not detail or tool_calls[i].get("detail") == detail:
                    matching_idx = i
                    break
        if matching_idx is not None:
            tool_calls[matching_idx].update({k: v for k, v in qval.items() if v is not None})
        else:
            entry = dict(qval)
            if not entry.get("start_time"):
                entry["start_time"] = entry.get("timestamp") or now_iso
            tool_calls.append(entry)
    else:  # "done" or "error"
        matching_idx = None
        for i in reversed(range(len(tool_calls))):
            if tool_calls[i].get("tool") == tool_name and tool_calls[i].get("state") == "running":
                if not detail or tool_calls[i].get("detail") == detail:
                    matching_idx = i
                    break
        if matching_idx is not None:
            calc_dur = qval.get("duration_s")
            if calc_dur is None and tool_calls[matching_idx].get("start_time"):
                try:
                    calc_dur = round(max(0.1, time.time() - datetime.fromisoformat(tool_calls[matching_idx]["start_time"]).timestamp()), 1)
                except Exception:
                    calc_dur = 0.1
            tool_calls[matching_idx].update({
                "state": st,
                "end_time": qval.get("end_time") or now_iso,
                "duration_s": calc_dur or 0.1,
                "error": qval.get("error"),
            })
            if qval.get("detail"):
                tool_calls[matching_idx]["detail"] = qval["detail"]
            if qval.get("action"):
                tool_calls[matching_idx]["action"] = qval["action"]
            if qval.get("path"):
                tool_calls[matching_idx]["path"] = qval["path"]
            if qval.get("result"):
                tool_calls[matching_idx]["result"] = qval["result"]
            if qval.get("parameters"):
                tool_calls[matching_idx]["parameters"] = qval["parameters"]
            if qval.get("cached") is not None:
                tool_calls[matching_idx]["cached"] = qval["cached"]
            if qval.get("status") is not None:
                tool_calls[matching_idx]["status"] = qval["status"]
        else:
            if tool_calls and tool_calls[-1].get("tool") == tool_name and tool_calls[-1].get("detail") == detail:
                tool_calls[-1].update({k: v for k, v in qval.items() if v is not None})
                if not tool_calls[-1].get("end_time"):
                    tool_calls[-1]["end_time"] = qval.get("end_time") or now_iso
            else:
                entry = dict(qval)
                if not entry.get("start_time"):
                    entry["start_time"] = entry.get("timestamp") or now_iso
                if not entry.get("end_time"):
                    entry["end_time"] = entry["start_time"]
                tool_calls.append(entry)


def _parse_opencode_line(line: str):
    """Parse one `opencode run --format json` line into queue items.

    text → chunk, reasoning → thinking, tool_use → tool summary,
    step_finish → usage tokens. Diffs/tool outputs are dropped: the
    editor owns diff display and tool payloads can be huge.
    """
    line = line.strip()
    if not line:
        return []
    try:
        d = json.loads(line)
        if not isinstance(d, dict):
            return [("chunk", _strip_ansi(line))]
    except Exception:
        return [("chunk", _strip_ansi(line))]
    items = []
    # Every event carries the top-level sessionID: `run --session <id>`
    # continues this conversation (Margin session → harness session).
    if d.get("sessionID"):
        items.append(("session", str(d["sessionID"])))
    part = d.get("part") or {}
    ptype = part.get("type", "")
    if ptype == "text" and part.get("text"):
        items.append(("chunk", part["text"]))
    elif ptype == "reasoning" and part.get("text"):
        items.append(("thinking", part["text"]))
    elif d.get("type") == "tool_use":
        tool = part.get("tool", "tool")
        state = part.get("state") or {}
        if state.get("status") == "error":
            detail = _summarize_tool_input(tool, state)
            err_text = state.get("error") or ""
            label = f"{tool}{(' ' + detail) if detail else ''} failed"
            if err_text:
                label += f": {str(err_text)[:300]}"
            items.append(("error_text", _strip_ansi(label)))
        else:
            # opencode nests the input under state; fall back to part.input
            # for older layouts.
            items.append(_queue_tool(tool, state.get("input") or part.get("input") or {}))
    elif ptype == "step-finish":
        toks = (part.get("tokens") or {})
        items.append(("usage", {
            "prompt_tokens": toks.get("input", 0),
            "completion_tokens": toks.get("output_tokens", 0),
        }))
    # Error events (e.g. provider rate limits, auth failures) must surface —
    # otherwise failures degrade to a bare "exited with code 1".
    elif d.get("type") == "error":
        err = d.get("error") or {}
        msg = err.get("message") if isinstance(err, dict) else err
        if msg:
            items.append(("error_text", _strip_ansi(str(msg))))
    elif "error" in ptype:
        text = part.get("text") or part.get("message") or ""
        if text:
            items.append(("error_text", _strip_ansi(str(text))))
    return items


def _parse_agy_line(line: str, state: Optional[dict] = None):
    """Parse one `agy --output-format stream-json` line.

    step_update frames stream agent_response text as incremental deltas,
    thinking/reasoning frames, and tool steps (both RUNNING and DONE/ERROR).
    The result frame carries final usage and failure status.
    """
    line = line.strip()
    if not line:
        return []
    try:
        d = json.loads(line)
        if not isinstance(d, dict):
            return [("chunk", _strip_ansi(line))]
    except Exception:
        return []
    items = []
    # conversation_id arrives in init + result frames: --conversation <id>
    # resumes with prior context instead of re-reading everything.
    cid = d.get("conversation_id") or ((d.get("result") or {}).get("conversation_id"))
    if cid:
        items.append(("session", str(cid)))
    event = d.get("event")
    if event == "step_update":
        step = d.get("step_update") or {}
        stype = step.get("step_type", "")
        if stype == "agent_response":
            delta = step.get("text_delta") or ""
            if delta:
                items.append(("chunk", delta))
        elif "reasoning" in stype or "thought" in stype or "thinking" in stype:
            delta = step.get("text_delta") or step.get("thinking") or step.get("thought") or ""
            if delta:
                items.append(("thinking", delta))
        elif stype == "tool":
            raw_state = str(step.get("state") or "").upper()
            has_result = bool(step.get("result") or step.get("tool_result") or step.get("output"))
            tool_name = step.get("tool_name", "tool")
            params = (step.get("tool_info") or {}).get("parameters") or {}
            path = ""
            detail = ""
            action = str(params.get("toolAction") or params.get("toolSummary") or "")

            # Specialized handling for call_mcp_tool vs direct tools
            if tool_name == "call_mcp_tool":
                actual_tool = params.get("ToolName") or "mcp_tool"
                args_raw = params.get("Arguments")
                if args_raw is None:
                    # If arguments weren't nested under 'Arguments', extract non-wrapper parameters
                    args_raw = {k: v for k, v in params.items() if k not in ("ServerName", "ToolName", "toolAction", "toolSummary")}

                if isinstance(args_raw, str):
                    try:
                        args_raw = json.loads(args_raw)
                    except Exception:
                        pass
                if isinstance(args_raw, dict):
                    detail, path = _format_tool_parameters(args_raw)
                    if not action:
                        action = str(args_raw.get("toolAction") or args_raw.get("toolSummary") or "")
                    params = {**args_raw, "ToolName": actual_tool}
                tool_name = actual_tool
            else:
                detail, path = _format_tool_parameters(params)
                if not detail and action:
                    detail = action

            tool_key = f"{tool_name}:{detail or path}"
            curr_time = time.time()
            curr_iso = datetime.utcnow().isoformat()
            duration_s = None
            start_time = None
            end_time = None

            is_running_state = (
                not has_result
                and raw_state not in ("DONE", "COMPLETED", "SUCCESS", "FINISHED", "ERROR", "FAILED")
            )

            if state is not None and isinstance(state, dict):
                timing_map = state.setdefault("tool_times", {})
                start_iso_map = state.setdefault("tool_start_isos", {})
                last_start = state.get("last_tool_start")
                last_start_iso = state.get("last_tool_start_iso")
                if is_running_state:
                    timing_map[tool_key] = curr_time
                    timing_map[tool_name] = curr_time
                    start_iso_map[tool_key] = curr_iso
                    start_iso_map[tool_name] = curr_iso
                    state["last_tool_start"] = curr_time
                    state["last_tool_start_iso"] = curr_iso
                    tool_status = "running"
                    start_time = curr_iso
                    end_time = None
                elif raw_state in ("ERROR", "FAILED"):
                    t0 = timing_map.pop(tool_key, None) or timing_map.pop(tool_name, None) or last_start
                    s_iso = start_iso_map.pop(tool_key, None) or start_iso_map.pop(tool_name, None) or last_start_iso or curr_iso
                    duration_s = round(max(0.1, curr_time - t0), 1) if t0 else None
                    tool_status = "error"
                    start_time = s_iso
                    end_time = curr_iso
                else:
                    t0 = timing_map.pop(tool_key, None) or timing_map.pop(tool_name, None) or last_start
                    s_iso = start_iso_map.pop(tool_key, None) or start_iso_map.pop(tool_name, None) or last_start_iso or curr_iso
                    duration_s = round(max(0.1, curr_time - t0), 1) if t0 else None
                    tool_status = "done"
                    start_time = s_iso
                    end_time = curr_iso
            else:
                if is_running_state:
                    tool_status = "running"
                    start_time = curr_iso
                    end_time = None
                else:
                    tool_status = "error" if raw_state in ("ERROR", "FAILED") else "done"
                    start_time = curr_iso
                    end_time = curr_iso

            if duration_s is None:
                for d_key in ("duration_s", "duration", "elapsed_s", "elapsed", "execution_time"):
                    if step.get(d_key):
                        try:
                            duration_s = round(float(step[d_key]), 1)
                            break
                        except (ValueError, TypeError):
                            pass

            step_result = (
                step.get("result")
                or step.get("tool_result")
                or step.get("output")
                or step.get("content")
                or (step.get("tool_info") or {}).get("result")
                or (step.get("tool_info") or {}).get("output")
                or ""
            )
            is_step_error = (
                tool_status == "error"
                or raw_state in ("ERROR", "FAILED")
                or bool(step.get("is_error"))
                or bool(step.get("isError"))
                or (isinstance(step_result, dict) and (step_result.get("isError") or step_result.get("is_error")))
            )

            err_text = None
            if step.get("error"):
                err_val = step["error"]
                err_text = err_val.get("message") if isinstance(err_val, dict) else str(err_val)
            elif step.get("error_message"):
                err_text = str(step["error_message"])
            elif step.get("status_message") and is_step_error:
                err_text = str(step["status_message"])
            elif (step.get("tool_info") or {}).get("error"):
                t_err = (step.get("tool_info") or {})["error"]
                err_text = t_err.get("message") if isinstance(t_err, dict) else str(t_err)
            elif (step.get("tool_info") or {}).get("message") and is_step_error:
                err_text = str((step.get("tool_info") or {})["message"])
            elif d.get("error"):
                d_err = d["error"]
                err_text = d_err.get("message") if isinstance(d_err, dict) else str(d_err)
            elif step.get("message") and is_step_error:
                err_text = str(step["message"])
            elif isinstance(step_result, dict):
                if step_result.get("error") or step_result.get("message"):
                    err_text = str(step_result.get("error") or step_result.get("message"))
                elif step_result.get("content"):
                    c_val = step_result["content"]
                    if isinstance(c_val, list) and c_val:
                        first_c = c_val[0]
                        if isinstance(first_c, dict) and first_c.get("text"):
                            txt = str(first_c["text"]).strip()
                            if is_step_error or txt.lower().startswith("error"):
                                err_text = txt
                    elif isinstance(c_val, str) and (is_step_error or c_val.lower().startswith("error")):
                        err_text = c_val.strip()
            elif isinstance(step_result, str) and step_result.strip():
                s_lower = step_result.lower()
                if (
                    is_step_error
                    or step_result.strip().lower().startswith("error:")
                    or "timed out" in s_lower
                    or "context deadline exceeded" in s_lower
                    or "exception:" in s_lower
                    or "traceback" in s_lower
                    or "failed:" in s_lower
                    or "not found" in s_lower
                    or "permission denied" in s_lower
                ):
                    is_step_error = True
                    err_text = step_result.strip()

            if is_step_error:
                tool_status = "error"
                if not err_text:
                    raw_msg = (
                        step.get("message")
                        or step.get("error")
                        or step.get("error_message")
                        or d.get("error")
                        or d.get("message")
                        or ""
                    )
                    if raw_msg:
                        err_text = str(raw_msg)
                    else:
                        act_str = f" ({action})" if action else (f" on {path}" if path else "")
                        err_text = f"Tool '{tool_name}' terminated with error state{act_str}"

            if tool_status in ("done", "error"):
                if not end_time:
                    end_time = curr_iso
                if not start_time:
                    start_time = end_time

            res_str = step_result if isinstance(step_result, str) else json.dumps(step_result) if step_result else ""
            is_cached = bool(
                step.get("cached")
                or (isinstance(step_result, dict) and (step_result.get("cached") or step_result.get("status") == "cached"))
                or ("[CACHED]" in res_str or '"cached": true' in res_str or '"status": "cached"' in res_str)
            )

            items.append(("tool", {
                "tool": tool_name,
                "detail": detail,
                "action": action,
                "state": tool_status,
                "duration_s": duration_s,
                "error": err_text,
                "cached": True if is_cached else None,
                "result": step_result if isinstance(step_result, str) else json.dumps(step_result) if step_result else None,
                "parameters": params,
                "path": _tool_event_path({"input": {"path": path}}) or (path or None),
                "timestamp": start_time or curr_iso,
                "start_time": start_time or curr_iso,
                "end_time": end_time,
            }))
        return items
    if event == "result":
        res = d.get("result") or {}
        if res.get("status") not in (None, "SUCCESS"):
            resp = str(res.get("response") or "")
            if resp:
                items.append(("error_text", _strip_ansi(resp)))
        usage = res.get("usage") or {}
        if usage:
            items.append(("usage", {
                "prompt_tokens": usage.get("input_tokens", 0),
                "completion_tokens": usage.get("output_tokens", 0),
            }))
        return items
    return items


def _parse_claude_line(line: str):
    """Parse one `claude -p --output-format stream-json --verbose` line.

    assistant → text/thinking/tool_use blocks; result → usage or error.
    system/user events are dropped (init noise, tool outputs).
    Non-JSON lines are dropped: stderr is merged into stdout and carries
    the CLI's own diagnostics, not chat content.
    """
    line = line.strip()
    if not line:
        return []
    try:
        d = json.loads(line)
        if not isinstance(d, dict):
            return [("chunk", _strip_ansi(line))]
    except Exception:
        return []
    items = []
    # session_id arrives in init + result frames: -p --resume <id>
    # continues with full history including tool calls and results.
    if d.get("session_id"):
        items.append(("session", str(d["session_id"])))
    if d.get("type") == "assistant":
        for block in (d.get("message") or {}).get("content") or []:
            btype = block.get("type")
            if btype == "text" and block.get("text"):
                items.append(("chunk", block["text"]))
            elif btype == "thinking" and block.get("thinking"):
                items.append(("thinking", block["thinking"]))
            elif btype == "tool_use":
                items.append(_queue_tool(block.get("name", "tool"), block.get("input") or {}))
    elif d.get("type") == "result":
        if d.get("is_error"):
            items.append(("error_text", _strip_ansi(str(d.get("result") or "Claude Code error"))))
        usage = d.get("usage") or {}
        if usage.get("input_tokens") is not None:
            items.append(("usage", {
                "prompt_tokens": usage.get("input_tokens", 0),
                "completion_tokens": usage.get("output_tokens", 0),
            }))
    return items


def _parse_codex_line(line: str, state: dict):
    """Parse one `codex exec --json` ThreadEvent line.

    item.updated/item.completed carry cumulative text for
    agent_message/reasoning items — state remembers what was already
    streamed so only deltas are emitted. file_change and
    command_execution become tool events; turn.completed carries usage.
    Non-JSON lines (merged stderr diagnostics) are dropped.
    """
    line = line.strip()
    if not line:
        return []
    try:
        d = json.loads(line)
        if not isinstance(d, dict):
            return [("chunk", _strip_ansi(line))]
    except Exception:
        return []
    items = []
    # thread_id arrives in the thread.started event: exec resume <id>
    # reopens with full conversational context (reads, tools, reasoning).
    if d.get("thread_id"):
        items.append(("session", str(d["thread_id"])))
    etype = d.get("type", "")
    if etype in ("item.updated", "item.completed"):
        item = d.get("item") or {}
        itype = item.get("type", "")
        if itype in ("agent_message", "reasoning"):
            key = f"{itype}:{item.get('id', '')}"
            text = item.get("text") or ""
            prev = state.get(key, "")
            delta = text[len(prev):] if text.startswith(prev) else text
            state[key] = text
            if delta:
                items.append(("chunk" if itype == "agent_message" else "thinking", delta))
        elif itype == "file_change" and etype == "item.completed":
            for change in item.get("changes") or []:
                p = change.get("path") or ""
                if not p:
                    continue
                now_iso = datetime.utcnow().isoformat()
                items.append(("tool", {
                    "tool": change.get("kind", "edit"),
                    "detail": p.split("/")[-1],
                    "path": _tool_event_path({"input": {"path": p}}) or p,
                    "parameters": {"path": p, "kind": change.get("kind", "edit")},
                    "timestamp": now_iso,
                    "start_time": now_iso,
                    "end_time": now_iso,
                    "duration_s": 0.1,
                    "state": "done",
                }))
        elif itype == "command_execution" and etype == "item.completed":
            cmd = str(item.get("command") or "")[:80]
            now_iso = datetime.utcnow().isoformat()
            items.append(("tool", {
                "tool": "bash",
                "detail": cmd,
                "path": None,
                "parameters": {"command": str(item.get("command") or "")},
                "timestamp": now_iso,
                "start_time": now_iso,
                "end_time": now_iso,
                "duration_s": 0.1,
                "state": "done",
            }))
        elif itype == "mcp_tool_call" and etype == "item.completed":
            now_iso = datetime.utcnow().isoformat()
            raw_args = item.get("arguments")
            params = raw_args if isinstance(raw_args, dict) else {"server": item.get("server") or "", "arguments": raw_args}
            items.append(("tool", {
                "tool": item.get("tool") or "mcp",
                "detail": item.get("server") or "",
                "path": None,
                "parameters": params,
                "timestamp": now_iso,
                "start_time": now_iso,
                "end_time": now_iso,
                "duration_s": 0.1,
                "state": "done",
            }))
    elif etype == "turn.completed":
        toks = d.get("usage") or {}
        items.append(("usage", {
            "prompt_tokens": toks.get("input_tokens", 0),
            "completion_tokens": toks.get("output_tokens", 0),
        }))
    elif etype == "turn.failed":
        msg = ((d.get("error") or {}).get("message")) or "Codex turn failed"
        if msg != state.get("_last_err"):
            state["_last_err"] = msg
            items.append(("error_text", _strip_ansi(str(msg))))
    elif etype == "error":
        # Codex emits the same message as a bare error event AND turn.failed;
        # emit each distinct message once.
        msg = d.get("message")
        if msg and str(msg) != state.get("_last_err"):
            state["_last_err"] = str(msg)
            items.append(("error_text", _strip_ansi(str(msg))))
    return items


def _feed_harness_stdin(proc: subprocess.Popen, data: bytes) -> None:
    """Write the prompt and close stdin (EOF ends the prompt; nothing else is ever sent).

    Runs on its own thread: a prompt bigger than the pipe buffer would otherwise block
    while the CLI blocks writing stdout that nobody reads yet.
    """
    try:
        proc.stdin.write(data)
    except (BrokenPipeError, OSError):
        pass  # the CLI exited early; its output and exit code report why
    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass


HARNESS_TERMINATE_GRACE_S = 5.0
HARNESS_KILL_WAIT_S = 5.0
HARNESS_TASKKILL_TIMEOUT_S = 10.0


def _taskkill_tree(pid: int) -> None:
    """Windows: end the process and its children (a `.cmd` wrapper's child survives `terminate()`)."""
    try:
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)], capture_output=True,
                       timeout=HARNESS_TASKKILL_TIMEOUT_S, check=False)
    except (OSError, subprocess.SubprocessError) as e:
        print(f"[Harness] taskkill failed: {type(e).__name__}")


def _terminate_process(proc, grace_s: float = HARNESS_TERMINATE_GRACE_S, platform: Optional[str] = None) -> None:
    """Stop a harness: (Windows) kill the process tree, `terminate()`, a bounded wait, then `kill()`."""
    if (platform or sys.platform) == "win32":
        _taskkill_tree(proc.pid)
    try:
        proc.terminate()
        proc.wait(timeout=grace_s)
        return
    except subprocess.TimeoutExpired:
        pass
    except OSError:
        return
    try:
        proc.kill()
        proc.wait(timeout=HARNESS_KILL_WAIT_S)
    except (OSError, subprocess.TimeoutExpired) as e:
        print(f"[Harness] Process {proc.pid} did not exit after kill: {type(e).__name__}")


def _wait_for_exit(proc, stop_event: threading.Event) -> None:
    """Wait for the process; once the author has stopped the run, never wait unbounded."""
    if not stop_event.is_set():
        proc.wait()
        return
    try:
        proc.wait(timeout=HARNESS_TERMINATE_GRACE_S + HARNESS_KILL_WAIT_S + 2)
    except subprocess.TimeoutExpired:
        _terminate_process(proc)


def _run_harness_sync(argv: list, cwd: str, stop_event: threading.Event, queue: asyncio.Queue,
                       loop: asyncio.AbstractEventLoop, extra_env: Optional[Dict[str, str]] = None):
    stdin_data = getattr(argv, "stdin_data", None)
    try:
        proc_env = harness_env.normalized_env()
        if extra_env:
            proc_env.update(extra_env)
        proc = subprocess.Popen(
            list(argv),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            stdin=subprocess.PIPE if stdin_data is not None else subprocess.DEVNULL,
            cwd=cwd,
            env=proc_env,
            bufsize=0,
        )
    except Exception as e:
        loop.call_soon_threadsafe(queue.put_nowait, ("error", e))
        return
    if stdin_data is not None:
        threading.Thread(target=_feed_harness_stdin, args=(proc, stdin_data), daemon=True).start()

    def _watch_stop():
        while proc.poll() is None:
            if stop_event.wait(timeout=0.2):
                _terminate_process(proc)
                break

    watcher = threading.Thread(target=_watch_stop, daemon=True)
    watcher.start()

    try:
        while True:
            if stop_event.is_set():
                break
            chunk = proc.stdout.read(4096)
            if not chunk:
                break
            text = _strip_ansi(chunk.decode("utf-8", errors="replace"))
            loop.call_soon_threadsafe(queue.put_nowait, ("chunk", text))
        _wait_for_exit(proc, stop_event)
        loop.call_soon_threadsafe(queue.put_nowait, ("done", proc.returncode))
    except Exception as e:
        loop.call_soon_threadsafe(queue.put_nowait, ("error", e))
    finally:
        try:
            if proc.stdout:
                proc.stdout.close()
        except Exception:
            pass


async def run_harness(
    argv: list,
    cwd: str,
    stop_event: threading.Event,
    queue: asyncio.Queue,
    extra_env: Optional[Dict[str, str]] = None,
):
    loop = asyncio.get_running_loop()
    await asyncio.to_thread(_run_harness_sync, argv, cwd, stop_event, queue, loop, extra_env)

def resolve_simple_assist_client() -> llm.LLMClient:
    """Return an LLMClient configured with the active endpoint from settings.

    Raises HTTPException(400) when no valid endpoint is configured (none
    selected, or the selected id no longer exists). There is intentionally no
    .env fallback: endpoints are sourced centrally from Settings (v1.2+)."""
    s = storage.get_settings()
    ep_id = s.get("active_endpoint")
    if ep_id:
        endpoints = s.get("endpoints") or {}
        ep = endpoints.get(ep_id)
        if ep:
            is_thinking = ep.get("is_thinking", True)
            custom_tags = ep.get("custom_thinking_tags") or []
            custom_open = [t["open"] for t in custom_tags if isinstance(t, dict) and "open" in t]
            custom_close = [t["close"] for t in custom_tags if isinstance(t, dict) and "close" in t]
            return llm.LLMClient(
                model=ep.get("model") or None,
                base_url=ep.get("url") or None,
                api_key=ep.get("api_key") or None,
                is_thinking=is_thinking,
                custom_opening_tags=custom_open,
                custom_closing_tags=custom_close,
            )
    raise HTTPException(
        status_code=400,
        detail="No endpoint configured — add one in Settings → Endpoints.",
    )


def is_blocked(filepath: str, ignored: set) -> bool:
    """Check if a file is blocked — either directly or via its folder's manifest."""
    folder = filepath.split('/')[0]
    manifest_path = f"{folder}/{folder.upper()}.md"
    if manifest_path in ignored:
        return True
    if filepath in ignored:
        return True
    return False


def _tagged_paths(payload) -> List[str]:
    """Explicit @-tagged file paths from the request, deduped, order-preserved.

    Threaded through planner → generator → prompt so no stage can silently
    drop them. Blocked filtering happens at injection time (existing logic).
    """
    seen: List[str] = []
    for f in payload.ref_files or []:
        p = (f.get("path") if isinstance(f, dict) else None) or ""
        if p and p not in seen:
            seen.append(p)
    return seen


_BRIDGE_MODES = ("edit", "chat")


_AGREED_HEADER = (
    "AGREED_TEXT (your reply from Chat, which the user has approved: make the change it proposes, using its wording "
    "exactly where it gives wording, in the file and passage it names. Leave its explanations out of the story, and "
    "change nothing else):\n"
)


def _bridge_directive(request_label: str) -> str:
    """Standing instructions for a harness run with the margin-nsfw-bridge attached.

    `request_label` names where the user's request sits in the prompt
    (edit mode: `INSTRUCTION`; chat mode: the USER MESSAGE).
    """
    return (
        "--- MARGIN NSFW & MCP BRIDGE DIRECTIVE ---\n"
        "The `margin-nsfw-bridge` MCP server is active in your session.\n"
        "1. MANIFEST DISCOVERY & DOCUMENT INSPECTION:\n"
        "   - Call `margin_get_manifests()` to inspect all workspace `<subdir>/<SUBDIR_UPPER>.md` manifests (`chapters/CHAPTERS.md`, `characters/CHARACTERS.md`, `styles/STYLES.md`, and any user-defined subdirectory manifests) plus any unindexed subdirectories in a single call.\n"
        "   - Call `margin_get_sanitized_document(relative_path)` when inspecting story chapters or documents.\n"
        "   - Call `margin_search(query, up_to_chapter=<active chapter path>)` to find where a character, object, place, or earlier detail appears across chapters (keyword match: use the words the text would contain). It returns sanitized snippets with paths and line ranges; read the matching chapters before relying on them. Use it to stay consistent with established facts instead of reading every chapter.\n"
        "2. CONTEXT SELECTION & STYLE INFERENCE:\n"
        f"   - From the discovered manifests, select relevant reference files based on the active context and {request_label} (e.g., character sheets, adjacent chapters for continuity, or user-defined folder entries).\n"
        f"   - Never assume hardcoded style filenames. Always inspect `styles/STYLES.md` (via `margin_get_manifests`): if the user explicitly references a style in {request_label}, select that style file; otherwise, infer one or more fitting style files from `styles/STYLES.md` based on the scene context and prompt.\n"
        "3. DELEGATED EDITING WITH CONTEXT:\n"
        "   - When rewriting or drafting intimate, sensitive, or explicit scenes, delegate them to `margin_edit_scene(relative_path, section_anchor, editorial_instruction, context_files=[...], end_anchor=...)` or `margin_draft_scene(relative_path, insert_after_anchor, narrative_beats, tone=..., context_files=[...])` instead of writing them directly.\n"
        "   - Pass your selected style guide(s) and relevant character/chapter/domain file paths in `context_files` so the unmoderated editor model receives their full contents directly.\n"
        "   - For whole-chapter edits, pass `section_anchor=\"FULL_DOCUMENT\"`. For multi-paragraph edits, pass both `section_anchor` and `end_anchor`.\n"
        "-------------------------------------------\n\n"
    )


def _workspace_index_line() -> str:
    """One-line pointer to the workspace's manifest indexes, for harness prompts.

    Pointers, not contents: harnesses read what they need themselves, and the
    manifests tell a fresh agent where characters/chapters/styles and arbitrary
    user-defined subdirectories live. Plans are not story, so they are left
    out here and described separately (`_plans_block`).
    """
    s = storage.get_settings()
    ignored = set(s.get("ignored_ref_files") or [])
    names = []
    unindexed = []
    try:
        for d in sorted(storage.workspace_dir.iterdir(), key=lambda p: p.name.lower()):
            if not d.is_dir() or d.name.startswith(".") or d.name.lower() in NOT_ESTABLISHED_FOLDERS:
                continue
            expected_manifest_upper = f"{d.name.upper()}.MD"
            manifest_file = next(
                (f for f in d.glob("*.md") if f.name.upper() == expected_manifest_upper),
                None,
            )
            if manifest_file is not None:
                rel = f"{d.name}/{manifest_file.name}"
                if not is_blocked(rel, ignored):
                    names.append(rel)
            else:
                has_md = any(
                    not is_blocked(f"{d.name}/{f.name}", ignored)
                    for f in d.glob("*.md")
                )
                if has_md:
                    unindexed.append(f"{d.name}/")
    except Exception as e:
        print(f"Error scanning workspace indexes: {e}")
        return ""
    if not names and not unindexed:
        return ""
    line = ""
    if names:
        line = "Workspace indexes (read to orient yourself): " + ", ".join(names)
    if unindexed:
        suffix = "Unindexed folders: " + ", ".join(unindexed)
        line = f"{line} | {suffix}" if line else suffix
    return line


def _plans_block(active_path: Optional[str] = None) -> str:
    """Pointers to the author's future plans, for harness prompts ("" when there are none)."""
    ignored = set(storage.get_settings().get("ignored_ref_files") or [])
    return plans_prompt_block(storage.workspace_dir, lambda rel: is_blocked(rel, ignored), active_path)


def _load_writing_prompt(filename: str) -> str:
    """A prompt that writes or discusses prose, followed by the author's writing preferences."""
    return with_preferences(load_simple_prompt(filename), storage.workspace_dir, storage.get_settings())


def _inject_pinned_ref_files(system_parts: list, already_seen: set) -> list:
    """Append pinned ref file contents to the system prompt parts list."""
    s = storage.get_settings()
    pinned = s.get("pinned_ref_files") or []
    if not pinned:
        return system_parts
    available = {f["path"]: f["name"] for f in storage.list_input_files()}
    ignored = set(s.get("ignored_ref_files") or [])
    for pp in pinned:
        if pp in already_seen:
            continue
        if is_blocked(pp, ignored):
            continue
        if pp not in available:
            continue
        try:
            content = storage.read_input_file(pp)
        except Exception:
            continue
        label = available[pp].replace("_", " ").replace(".md", "").upper()
        header = plan_header(pp) if is_plan_path(pp) else f"--- PINNED CONTEXT: {label} ---"
        system_parts.append(f"{header}\n{content}")
        already_seen.add(pp)
    return system_parts


def _pick_writer_max_tokens() -> int | None:
    """Pick max_tokens from default_verbosity setting. None if token limits disabled."""
    if config.DISABLE_TOKEN_LIMITS:
        return None
    s = storage.get_settings()
    mapping = {"concise": 250, "balanced": 500, "expansive": 1000, "none": None}
    val = mapping.get(s.get("default_verbosity", "balanced"), 500)
    return val


class SimpleAssistRequest(BaseModel):
    content: str = ""
    message: str
    mode: str = "chat"
    session_id: Optional[str] = None
    history: List[Dict[str, Any]] = Field(default_factory=list)
    selected_text: Optional[str] = None
    cursor_paragraph_text: Optional[str] = None
    ref_files: Optional[List[Dict[str, Any]]] = None
    available_files: List[Dict[str, str]] = Field(default_factory=list)
    active_filename: Optional[str] = None
    active_file_path: Optional[str] = None
    skip_planner: bool = False
    harness: Optional[str] = "api" 
    #: "Apply in Edit mode": the chat reply whose proposed change this harness edit should make
    agreed_text: Optional[str] = Field(None, max_length=200_000)


@router.get("/simple/logs")
def get_simple_logs(include_computed: bool = True):
    """All session log entries; `include_computed=false` leaves out the zero-token review entries
    (`computed: true`, mode `review_computed`) that a chat-history list should not show."""
    logs = storage.get_simple_ai_logs()
    if include_computed:
        return logs
    return [log for log in logs if not log.get("computed")]


@router.delete("/simple/session/{session_id}")
def delete_session_logs(session_id: str):
    storage.delete_simple_ai_logs_by_session(session_id)
    return {"status": "ok"}


@router.get("/sanitization-logs")
def get_assist_sanitization_logs(session_id: Optional[str] = None):
    from api.routers.review import get_sanitization_logs
    return get_sanitization_logs(session_id=session_id)


@router.get("/sanitization-cache-status")
def get_assist_sanitization_cache_status():
    from api.routers.review import get_sanitization_cache_status
    return get_sanitization_cache_status()


@router.post("/clear-sanitization-cache")
def clear_assist_sanitization_cache():
    from api.routers.review import clear_sanitization_cache_endpoint
    return clear_sanitization_cache_endpoint()


_active_stop_events: Dict[str, threading.Event] = {}

@router.post("/simple/stop/{session_id}")
def stop_simple_generation(session_id: str):
    event = _active_stop_events.get(session_id)
    if event:
        event.set()
    return {"status": "ok"}


def _log_simple_assist(
    mode: str,
    system_prompt: str,
    user_prompt: str,
    response: str,
    instruction: str,
    session_id: Optional[str] = None,
    selected_text: Optional[str] = None,
    text_before: Optional[str] = None,
    text_after: Optional[str] = None,
    ref_files: Optional[List[Dict[str, Any]]] = None,
    edit_mode: Optional[str] = None,
    planner_system_prompt: Optional[str] = None,
    planner_user_prompt: Optional[str] = None,
    planner_output: Optional[str] = None,
    success: bool = True,
    cursor_paragraph_index: Optional[int] = None,
    model_used: Optional[str] = None,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
    total_tokens: int = 0,
    thinking_output: Optional[str] = None,
    tool_calls: Optional[List[Dict[str, Any]]] = None,
    duration_s: Optional[float] = None,
    planner_duration_s: Optional[float] = None,
    writer_duration_s: Optional[float] = None,
    planner_tokens: Optional[Dict[str, Any]] = None,
    planner_model: Optional[str] = None,
    planner_thinking_output: Optional[str] = None,
    context_window: Optional[int] = None,
    run_id: Optional[str] = None,
    issue_id: Optional[str] = None,
    thread_id: Optional[str] = None,
    stage: Optional[str] = None,
    tier: Optional[str] = None,
    budget: Optional[Dict[str, Any]] = None,
    template: Optional[Dict[str, Any]] = None,
    guard: Optional[Dict[str, Any]] = None,
    funnel: Optional[Dict[str, Any]] = None,
    changeset_ids: Optional[List[str]] = None,
    computed: Optional[bool] = None,
    context_parts: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    log_entry = {
        "id": f"simple_{uuid.uuid4().hex}",
        "timestamp": datetime.utcnow().isoformat(),
        "mode": mode,
        "session_id": session_id,
        "system_prompt": system_prompt,
        "user_prompt": user_prompt,
        "output": response,
        "instruction": instruction,
        "selected_text": selected_text,
        "text_before": text_before,
        "text_after": text_after,
        "ref_files": ref_files,
        "success": success,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": total_tokens,
    }
    if thinking_output is not None:
        log_entry["thinking_output"] = thinking_output
    if planner_thinking_output is not None:
        log_entry["planner_thinking_output"] = planner_thinking_output
    if tool_calls:
        log_entry["tool_calls"] = tool_calls
    if edit_mode is not None:
        log_entry["edit_mode"] = edit_mode
    if planner_system_prompt is not None:
        log_entry["planner_system_prompt"] = planner_system_prompt
    if planner_user_prompt is not None:
        log_entry["planner_user_prompt"] = planner_user_prompt
    if planner_output is not None:
        log_entry["planner_output"] = planner_output
    if cursor_paragraph_index is not None:
        log_entry["cursor_paragraph_index"] = cursor_paragraph_index
    if model_used is not None:
        log_entry["model_used"] = model_used
    if duration_s is not None:
        log_entry["duration_s"] = duration_s
    if planner_duration_s is not None:
        log_entry["planner_duration_s"] = planner_duration_s
    if writer_duration_s is not None:
        log_entry["writer_duration_s"] = writer_duration_s
    if planner_tokens is not None:
        log_entry["planner_tokens"] = planner_tokens
    if planner_model is not None:
        log_entry["planner_model"] = planner_model
    if context_window is not None:
        log_entry["context_window"] = context_window
    review_fields = {
        "run_id": run_id, "issue_id": issue_id, "thread_id": thread_id, "stage": stage,
        "tier": tier, "budget": budget, "template": template, "guard": guard,
        "funnel": funnel, "changeset_ids": changeset_ids, "computed": computed,
        # Prompt parts stored once per run (design 11.3); `user_prompt` holds markers for them
        "context_parts": context_parts or None,
    }
    log_entry.update({k: v for k, v in review_fields.items() if v is not None})
    storage.save_simple_ai_log(log_entry)
    return log_entry



def get_active_context_window(settings: dict) -> int:
    active_ep = settings.get("active_endpoint")
    if active_ep:
        endpoints = settings.get("endpoints") or {}
        ep = endpoints.get(active_ep)
        if ep and ep.get("context_window"):
            try:
                return int(ep.get("context_window"))
            except ValueError:
                pass
    return int(settings.get("default_context_window") or 8192)


def _build_chat_messages(
    session_id: Optional[str],
    system_prompt: str,
    current_user_msg: str,
    settings: dict,
) -> list[dict]:
    if not session_id:
        return [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": current_user_msg}
        ]

    logs = storage.get_simple_ai_logs()
    filtered_logs = [
        log for log in logs
        if log.get("session_id") == session_id
        and log.get("mode") == "chat"
        and log.get("success", True)
    ]
    filtered_logs.sort(key=lambda x: x.get("timestamp", ""))

    history_turns = int(settings.get("history_turns", 5))
    threshold_pct = 85
    context_window = get_active_context_window(settings)
    threshold_tokens = (threshold_pct / 100.0) * context_window

    history_pairs = filtered_logs[-history_turns:] if history_turns > 0 else []

    while True:
        messages = [{"role": "system", "content": system_prompt}]
        for log in history_pairs:
            messages.append({"role": "user", "content": log.get("instruction", "")})
            messages.append({"role": "assistant", "content": log.get("output", "")})
        messages.append({"role": "user", "content": current_user_msg})

        if not history_pairs:
            break

        # Estimate total tokens: sum(len(content) / 4.0)
        total_tokens = sum(len(msg["content"]) / 4.0 for msg in messages)
        if total_tokens <= threshold_tokens:
            break

        history_pairs.pop(0)

    return messages


def _build_planner_history(session_id: Optional[str], settings: dict) -> str:
    if not session_id:
        return ""
    
    logs = storage.get_simple_ai_logs()
    filtered_logs = [
        log for log in logs
        if log.get("session_id") == session_id
        and log.get("mode") == "edit_plan"
        and log.get("success", True)
    ]
    filtered_logs.sort(key=lambda x: x.get("timestamp", ""))
    
    history_turns = int(settings.get("history_turns", 5))
    recent_logs = filtered_logs[-history_turns:] if history_turns > 0 else []
    
    if not recent_logs:
        return ""
    
    lines = ["RECENT_EDITS:"]
    for idx, log in enumerate(recent_logs):
        instruction = log.get("instruction", "")
        pl_out = log.get("planner_output")
        refined_query = ""
        context_files = []
        if pl_out:
            try:
                if isinstance(pl_out, str):
                    try:
                        pl_dict = json.loads(pl_out)
                    except Exception:
                        start, end = pl_out.find("{"), pl_out.rfind("}") + 1
                        if start != -1 and end > start:
                            pl_dict = json.loads(pl_out[start:end])
                        else:
                            pl_dict = {}
                else:
                    pl_dict = pl_out
                context_files = pl_dict.get("context_needed", [])
                refined_query = pl_dict.get("refined_query", "")
            except Exception:
                pass
        lines.append(f"[Turn {idx + 1}] USER: \"{instruction}\" → REFINED: \"{refined_query}\" → FILES: {json.dumps(context_files)}")
    
    return "\n".join(lines)



def run_planner(
    content: str,
    message: str,
    selected_text: Optional[str] = None,
    cursor_paragraph_text: Optional[str] = None,
    session_id: Optional[str] = None,
    tagged_files: Optional[List[str]] = None,
) -> tuple[dict, str, str, str, Optional[dict], str]:
    system = load_simple_prompt("simple-planner.md")

    user_prompt_lines = [f"USER_INSTRUCTION:\n{message}\n"]

    s = storage.get_settings()

    # Explicit user tags survive the whole pipeline — planner sees them here,
    # and the edit flow unions them into context_needed even if the planner
    # forgets them.
    if tagged_files:
        user_prompt_lines.append(f"TAGGED_FILES (user explicitly attached):\n" + "\n".join(tagged_files) + "\n")

    # Build document outline if enabled
    if s.get("planner_include_outline", False):
        paragraphs = [p for p in content.split('\n\n') if p.strip()]
        outline_lines = []
        for i, p in enumerate(paragraphs):
            preview = p[:60].replace('\n', ' ')
            outline_lines.append(f"[{i}] {preview}...")
        outline_text = "\n".join(outline_lines)
        user_prompt_lines.append(f"DOCUMENT_OUTLINE:\n{outline_text}\n")
    
    if selected_text:
        user_prompt_lines.append(f"SELECTED_TEXT:\n{selected_text}\n")
    elif cursor_paragraph_text:
        user_prompt_lines.append(f"ANCHOR_PARAGRAPH_TEXT:\n{cursor_paragraph_text}\n")
    
    # Inject planner history
    history_str = _build_planner_history(session_id, s)
    if history_str:
        user_prompt_lines.append(f"{history_str}\n")
    
    manifest_sections = []
    ignored_manifests = set(s.get("ignored_ref_files") or [])
    try:
        for f in storage.workspace_dir.glob("*/*.md"):
            folder_name = f.parent.name
            if folder_name.lower() == PLANS_FOLDER:
                continue
            if f.name == f"{folder_name.upper()}.md":
                if is_blocked(f"{folder_name}/{f.name}", ignored_manifests):
                    continue
                raw = f.read_text(encoding="utf-8")
                if raw.strip():
                    manifest_sections.append(f"--- {folder_name.upper()} ---\n{raw.strip()}")
    except Exception as e:
        print(f"Error scanning manifests: {e}")
    if manifest_sections:
        user_prompt_lines.append("AVAILABLE_CONTEXT:\n" + "\n\n".join(manifest_sections))
    
    user = "\n".join(user_prompt_lines)
    client = resolve_simple_assist_client()
    raw = client.generate_to_completion(
        system_prompt=system,
        user_prompt=user,
        temperature=0.1,
        max_tokens=None
    )
    model_used = getattr(client, "last_model_used", client.model)
    
    try:
        return json.loads(raw), system, user, raw, client.last_usage, model_used
    except Exception:
        try:
            start, end = raw.find("{"), raw.rfind("}") + 1
            return json.loads(raw[start:end]), system, user, raw, client.last_usage, model_used
        except Exception:
            return {"context_needed": [], "refined_query": message}, system, user, raw, client.last_usage, model_used




def build_generator_prompts(
    paragraph_before: str,
    target_paragraph: str,
    paragraph_after: str,
    query: str,
    context_needed: List[str],
    available_files: List[Dict[str, str]] = None,
) -> tuple[str, str]:
    system_parts = [_load_writing_prompt("simple-writer.md")]
    
    available = available_files if available_files is not None else []
    # Plans are matched by exact path only: a loose name must not resolve to one.
    available_paths = [f['path'] for f in available if not is_plan_path(f['path'])]
    
    s = storage.get_settings()
    ignored_paths = set(s.get("ignored_ref_files") or [])
    
    for filepath in context_needed:
        actual_path = filepath
        if actual_path not in available_paths and not is_plan_path(actual_path):
            matches = difflib.get_close_matches(filepath, available_paths, n=1, cutoff=0.5)
            if matches:
                actual_path = matches[0]
            else:
                # Fallback: check if the first part of the filename matches (e.g. "kaelen")
                req_base = filepath.split('/')[-1].split('_')[0].lower()
                for p in available_paths:
                    if p.split('/')[-1].lower().startswith(req_base):
                        actual_path = p
                        break
        
        if is_blocked(actual_path, ignored_paths):
            continue
            
        context_injector.inject(filepath, actual_path, system_parts, available_paths, s)
    already_seen = set(context_needed)
    system_parts = _inject_pinned_ref_files(system_parts, already_seen)
    
    user_parts = [
        f"PARAGRAPH_BEFORE:\n{paragraph_before}",
    ]
    if target_paragraph:
        user_parts.append(f"TARGET:\n{target_paragraph}")
        
    user_parts.append(f"PARAGRAPH_AFTER:\n{paragraph_after}")
    user_parts.append(f"INSTRUCTION:\n{query}")
    
    return "\n\n".join(system_parts), "\n\n".join(user_parts)



async def _run_planner_turn(payload: SimpleAssistRequest, edit_mode: str, loop):
    """Run the planner and log the turn. Returns (plan, system, user, raw, usage, model, duration)."""
    tagged = _tagged_paths(payload)
    t0 = time.perf_counter()
    plan, planner_system, planner_user, planner_raw, planner_usage, planner_model = await loop.run_in_executor(
        None,
        lambda: run_planner(
            payload.content,
            payload.message,
            payload.selected_text,
            payload.cursor_paragraph_text,
            payload.session_id,
            tagged,
        )
    )
    planner_duration_s = round(time.perf_counter() - t0, 2)

    await loop.run_in_executor(
        None,
        lambda: _log_simple_assist(
            mode="edit_plan",
            session_id=payload.session_id,
            system_prompt=planner_system,
            user_prompt=planner_user,
            response=planner_raw,
            instruction=payload.message,
            selected_text=payload.selected_text,
            edit_mode=edit_mode,
            success=True,
            model_used=planner_model,
            planner_output=planner_raw,
            prompt_tokens=planner_usage.get("prompt_tokens", 0) if planner_usage else 0,
            completion_tokens=planner_usage.get("completion_tokens", 0) if planner_usage else 0,
            total_tokens=planner_usage.get("total_tokens", 0) if planner_usage else 0,
            duration_s=planner_duration_s,
            planner_duration_s=planner_duration_s,
        )
    )
    return plan, planner_system, planner_user, planner_raw, planner_usage, planner_model, planner_duration_s


def _compose_chat_prompts(payload: SimpleAssistRequest, message: str,
                          include_history: bool = True):
    """Build (full_system, user_message, settings) shared by endpoint + harness chat.

    Harnesses pass include_history=False: one Margin session maps to one
    resumed harness conversation, so assembled history would only duplicate
    (and bloat) what the agent already remembers.
    """
    content = payload.content
    selected_text = payload.selected_text
    cursor_paragraph_text = payload.cursor_paragraph_text
    full_system = _load_writing_prompt("simple-chat.md")

    settings = storage.get_settings()
    if include_history:
        history_str = _build_planner_history(payload.session_id, settings)
        if history_str:
            full_system += f"\n\n{history_str}"

    # Tagged files: inject contents here so chat never drops them. Pinned
    # files are planner/generator concerns; explicit tags belong in chat too.
    tagged = _tagged_paths(payload)
    if tagged:
        ignored = set(settings.get("ignored_ref_files") or [])
        available = [f.get("path", "") for f in (payload.available_files or []) if isinstance(f, dict)]
        parts = [full_system]
        for p in tagged:
            if is_blocked(p, ignored):
                continue
            context_injector.inject(p, p, parts, available, settings)
        full_system = "\n\n".join(parts)

    if content:
        if payload.active_file_path and is_plan_path(payload.active_file_path):
            full_system += (f"\n\nHere is the plan the user is currently viewing: {payload.active_file_path}\n"
                            f"{plan_header(payload.active_file_path)}\n{content}")
        elif payload.active_filename:
            full_system += f"\n\nHere is the file the user is currently viewing: {payload.active_filename}\n{content}"
        else:
            full_system += f"\n\nHere is the user's document for context:\n{content}"

    user_message = message
    if selected_text:
        user_message = f"SELECTED_TEXT:\n{selected_text}\n\nUSER_MESSAGE:\n{user_message}"
    elif cursor_paragraph_text:
        user_message = f"ANCHOR_PARAGRAPH_TEXT:\n{cursor_paragraph_text}\n\nUSER_MESSAGE:\n{user_message}"

    return full_system, user_message, settings


@router.post("/simple")
async def simple_assist(payload: SimpleAssistRequest, request: Request):

    message = payload.message.strip()
    if not message:
        raise HTTPException(status_code=400, detail="Missing message")

    mode = payload.mode.strip().lower()

    async def event_generator():
        planner_system = None
        planner_user = None
        planner_raw = None
        system_prompt = ""
        user_prompt = ""
        edit_mode = "replace" if payload.selected_text else "insert"
        stop_event = threading.Event()
        
        if payload.session_id:
            _active_stop_events[payload.session_id] = stop_event

        mcp_cfg_path = None
        marker_sid: Optional[str] = None  # set once the shared session marker is written
        eq_ticket = None  # the endpoint queue slot (design 8.4), held for the planner and writer calls
        try:
            if payload.harness and payload.harness not in ("api", "none"):
                yield {"data": json.dumps({"status": "generating"})}
                eff_sid = payload.session_id or f"assist_{uuid.uuid4().hex[:8]}"
                endpoint_active = is_endpoint_configured()
                # Chat harnesses edit files too, so they get the bridge (sanitized
                # reads, scene search, delegated explicit edits) just like edit mode.
                if endpoint_active and mode in _BRIDGE_MODES:
                    mcp_cfg_path = create_ephemeral_mcp_config(eff_sid, harness_id=payload.harness)
                else:
                    cleanup_ephemeral_mcp_config(storage.workspace_dir / ".agents" / "mcp_config.json", stale=True)
                # Resolve the active file first and flush the editor buffer
                # so the agent operates on fresh file state.
                active_path = None
                if payload.active_file_path:
                    active_path = next(
                        (f.get("path") for f in (payload.available_files or [])
                         if f.get("path") == payload.active_file_path),
                        payload.active_file_path,
                    )
                elif payload.active_filename:
                    active_path = next(
                        (f.get("path") for f in (payload.available_files or [])
                         if f.get("name") == payload.active_filename),
                        None,
                    )
                if active_path:
                    try:
                        # Guard against cross-file overwrites when a stale buffer from a
                        # different file is submitted alongside a newly selected active_path.
                        should_flush = True
                        incoming = (payload.content or "").strip()
                        if incoming:
                            try:
                                existing_disk = storage.read_input_file(active_path).strip()
                            except Exception:
                                existing_disk = ""
                            if existing_disk and existing_disk != incoming:
                                for other_f in (payload.available_files or []):
                                    other_path = other_f.get("path")
                                    if not other_path or other_path == active_path:
                                        continue
                                    try:
                                        if storage.read_input_file(other_path).strip() == incoming:
                                            should_flush = False
                                            print(
                                                f"Skipping pre-flush for {active_path}: payload content "
                                                f"matches {other_path}, preventing cross-file overwrite."
                                            )
                                            break
                                    except Exception:
                                        continue
                        if should_flush:
                            storage.update_input_file(active_path, payload.content)
                    except Exception as e:
                        print(f"Harness pre-flush failed for {active_path}: {e}")
                loop = asyncio.get_running_loop()
                harness_t0 = time.perf_counter()
                if mode == "edit":
                    # Harnesses plan and fetch context themselves: the endpoint
                    # planner is SLM plumbing (JSON schema drills, file
                    # selection) and the writer template is a splice contract
                    # for text the backend inserts — neither fits an agent that
                    # edits files directly. Minimal briefing instead: the
                    # user's referent, the instruction, and index pointers.
                    yield {"data": json.dumps({
                        "status": "context_resolved",
                        "context_needed": []
                    })}
                    user_parts = []
                    if active_path:
                        user_parts.append(f"ACTIVE_FILE: {active_path}")
                    if payload.selected_text:
                        user_parts.append(f"SELECTED_TEXT:\n{payload.selected_text}")
                    elif payload.cursor_paragraph_text:
                        user_parts.append(f"ANCHOR_PARAGRAPH_TEXT:\n{payload.cursor_paragraph_text}")
                    tagged = _tagged_paths(payload)
                    if tagged:
                        user_parts.append("TAGGED_FILES (user explicitly attached — read them):\n" + "\n".join(tagged))
                    if payload.agreed_text and payload.agreed_text.strip():
                        user_parts.append(_AGREED_HEADER + payload.agreed_text.strip())
                    user_parts.append(f"INSTRUCTION:\n{message}")
                    # No assembled history: one Margin session maps to one
                    # harness conversation, resumed below — the agent keeps
                    # its own context (prior turns, reads, tool results).
                    index_line = _workspace_index_line()
                    if index_line:
                        user_parts.append(index_line)
                    plans_block = _plans_block(active_path)
                    if plans_block:
                        user_parts.append(plans_block)
                        user_parts.append(load_simple_prompt("harness-draft.md").strip())
                    user_prompt = "\n\n".join(user_parts)
                    # Standing instructions (the deliverable — edit files, not
                    # reply — and taste) live in prompts/harness-edit.md,
                    # editable under Settings > Context. Without them agents
                    # answer with prose instead of editing (12 reads, 0 edits
                    # observed on opencode build).
                    system_prompt = _load_writing_prompt("harness-edit.md").strip()
                    nsfw_edit_directive = _bridge_directive("`INSTRUCTION`") if endpoint_active else ""
                    base_harness_prompt = f"{system_prompt}\n\n{user_prompt}" if system_prompt else user_prompt
                    harness_prompt = f"{nsfw_edit_directive}{base_harness_prompt}"
                else:
                    # Same chat composition as the endpoint path minus history
                    # (the resumed harness conversation remembers it), plus a
                    # pointer to the workspace indexes: endpoint chat has no
                    # tools to follow them, a harness does.
                    full_system, user_message, _ = _compose_chat_prompts(
                        payload, message, include_history=False
                    )
                    system_prompt, user_prompt = full_system, user_message
                    parts = [full_system, load_simple_prompt("harness-chat.md").strip()]
                    index_line = _workspace_index_line()
                    if index_line:
                        parts.append(index_line)
                    plans_block = _plans_block(active_path)
                    if plans_block:
                        parts.append(plans_block)
                    parts.append(f"--- USER MESSAGE ---\n{user_message}")
                    harness_prompt = "\n\n".join(parts)
                    if endpoint_active:
                        harness_prompt = _bridge_directive("the USER MESSAGE") + harness_prompt
                # Resume the harness conversation for this Margin session when
                # one exists — follow-ups continue with full context instead
                # of re-reading the workspace. First turns start fresh.
                resume_id = storage.get_harness_session(payload.session_id, payload.harness)
                # Absolute: harnesses scope their writable workspace to the
                # path we pass (agy --add-dir treats a missing/broken dir as
                # "no writable workspace" and edits fall back to its scratch).
                workspace = str(storage.workspace_dir.resolve())
                argv = _resolve_harness_argv(
                    payload.harness, harness_prompt, workspace, mode=mode,
                    resume_id=resume_id,
                    mcp_config_path=str(mcp_cfg_path) if mcp_cfg_path else None,
                )
                loop = asyncio.get_running_loop()
                extra_env = {"MARGIN_WORKSPACE_DIR": workspace}
                extra_env["MARGIN_SESSION_ID"] = eff_sid
                extra_env.update(harness_mcp_env(payload.harness, str(mcp_cfg_path) if mcp_cfg_path else None))
                write_shared_session_marker(eff_sid, Path(workspace))
                marker_sid = eff_sid
                turn = HarnessTurnResult()
                try:
                    async for event in stream_harness_turn(
                        payload.harness, argv, workspace, stop_event, turn,
                        extra_env=extra_env, runner=run_harness,
                    ):
                        yield {"data": json.dumps(event)}
                except Exception:
                    # A failed resumed run must not poison the next attempt
                    if resume_id and payload.session_id:
                        storage.clear_harness_session(payload.session_id, payload.harness)
                    raise
                full_harness_output = turn.output
                full_harness_thinking = turn.thinking
                tool_calls = turn.tool_calls
                usage_prompt = turn.prompt_tokens
                usage_completion = turn.completion_tokens
                if turn.returncode != 0:
                    # A failed resumed run must not poison the next attempt:
                    # drop the mapping so the retry starts a fresh session.
                    if resume_id and payload.session_id:
                        storage.clear_harness_session(payload.session_id, payload.harness)
                    raise exit_error(payload.harness, turn)
                s = storage.get_settings()
                harness_model = ((s.get("harnesses") or {}).get(payload.harness) or {}).get("model")
                # Any harness that reported no usage: fall back to a len/4
                # estimate so token counts are never blank. Documented in
                # docs/configuration/harnesses.md.
                if usage_prompt == 0 and harness_prompt:
                    usage_prompt = max(1, len(harness_prompt) // 4)
                if usage_completion == 0 and full_harness_output:
                    usage_completion = max(1, len(full_harness_output) // 4)
                # Error text with no file writes means the run failed to
                # deliver (e.g. a denied tool aborted the turn): mark it so
                # retries read as failures, not completions.
                run_ok = _harness_run_ok(turn.saw_error_text, turn.did_write)
                if turn.session_id and payload.session_id:
                    storage.set_harness_session(
                        payload.session_id, payload.harness, turn.session_id
                    )
                finish_running_tools(tool_calls, datetime.utcnow().isoformat())
                await loop.run_in_executor(
                    None,
                    lambda: _log_simple_assist(
                        mode="chat" if mode == "chat" else "edit_write",
                        session_id=payload.session_id,
                        # The CLI invocation itself carries model/agent/
                        # workspace; the full prompt is logged as user_prompt.
                        system_prompt=command_for_log(argv),
                        user_prompt=harness_prompt,
                        response=full_harness_output,
                        instruction=payload.message,
                        selected_text=payload.selected_text,
                        ref_files=payload.ref_files,
                        success=run_ok,
                        model_used=f"{payload.harness}:{harness_model or 'default'}",
                        prompt_tokens=usage_prompt,
                        completion_tokens=usage_completion,
                        total_tokens=usage_prompt + usage_completion,
                        thinking_output=full_harness_thinking or None,
                        tool_calls=tool_calls or None,
                        duration_s=round(time.perf_counter() - harness_t0, 2),
                        context_window=HARNESS_DESCRIPTORS.get(payload.harness, {}).get("context_window"),
                    )
                )
                yield {"data": json.dumps({"status": "harness_done", "harness": payload.harness})}
                return

            # Endpoint calls take turns with review runs and thread turns on a single-slot server
            eq_ticket = endpoint_queue.take(endpoint_key(storage.get_settings()))
            async for ahead in wait_for_turn(eq_ticket, stop_event, request.is_disconnected):
                yield {"data": json.dumps({"status": "progress", "message": queued_message(ahead)})}
            if stop_event.is_set():
                yield {"data": json.dumps({"status": "error", "detail": "Stopped while waiting for the endpoint."})}
                return

            if mode == "edit":
                planner_usage = None
                planner_model = None
                planner_dur = None
                if not payload.skip_planner:
                    yield {"data": json.dumps({"status": "planning"})}

                    loop = asyncio.get_running_loop()
                    plan, planner_system, planner_user, planner_raw, planner_usage, planner_model, planner_dur = await _run_planner_turn(payload, edit_mode, loop)

                    context_needed = plan.get("context_needed", []) or []
                    query = plan.get("refined_query") or payload.message
                else:
                    context_needed = []
                    query = payload.message

                # Plans are intentions, not story: an edit uses one only when the author tags it.
                tagged_paths = _tagged_paths(payload)
                context_needed = [p for p in context_needed if not is_plan_path(p) or p in tagged_paths]

                # Union explicit tags so the generator always sees them, even
                # if the planner omitted them. Order: planner picks first,
                # then any missing tagged paths appended.
                for p in tagged_paths:
                    if p not in context_needed:
                        context_needed.append(p)

                yield {"data": json.dumps({
                    "status": "context_resolved",
                    "context_needed": context_needed
                })}

                yield {"data": json.dumps({"status": "generating"})}

                paragraph_before, target_paragraph, paragraph_after, resolved_idx, replace = extract_anchor_context(
                    payload.content, payload.selected_text, payload.cursor_paragraph_text
                )

                system_prompt, user_prompt = build_generator_prompts(
                    paragraph_before, target_paragraph, paragraph_after, query, context_needed, payload.available_files
                )

                max_toks = _pick_writer_max_tokens()
                client = resolve_simple_assist_client()

                queue = asyncio.Queue()
                loop = asyncio.get_running_loop()

                def run_writer_stream():
                    try:
                        gen = client.generate(
                            system_prompt=system_prompt,
                            user_prompt=user_prompt,
                            stream=True,
                            temperature=0.7,
                            max_tokens=max_toks,
                            stop_event=stop_event
                        )
                        for chunk_type, chunk_text in gen:
                            if stop_event.is_set():
                                break
                            loop.call_soon_threadsafe(queue.put_nowait, (chunk_type, chunk_text))
                        loop.call_soon_threadsafe(queue.put_nowait, ("done", None))
                    except Exception as e:
                        loop.call_soon_threadsafe(queue.put_nowait, ("error", e))

                # Start streaming in executor thread
                writer_t0 = time.perf_counter()
                loop.run_in_executor(None, run_writer_stream)

                full_raw = ""
                full_thinking = ""
                while True:
                    msg_type, val = await queue.get()
                    if msg_type == "chunk":
                        full_raw += val
                        yield {"data": json.dumps({"status": "chunk", "chunk": val})}
                    elif msg_type == "thinking":
                        full_thinking += val
                        yield {"data": json.dumps({"status": "thinking_chunk", "chunk": val})}
                    elif msg_type == "done":
                        break
                    elif msg_type == "error":
                        raise val

                actual_model = getattr(client, "last_model_used", client.model)
                writer_usage = client.last_usage or {
                    "prompt_tokens": 0,
                    "completion_tokens": 0,
                    "total_tokens": 0
                }

                clean_raw = full_raw.strip()
                if clean_raw.startswith("```"):
                    lines = clean_raw.splitlines()
                    if lines[0].startswith("```"):
                        lines = lines[1:]
                    if lines and lines[-1].startswith("```"):
                        lines = lines[:-1]
                    clean_raw = "\n".join(lines).strip()

                # Belt-and-suspenders: strip any reasoning tags that leaked into the stream
                writer_output = client._clean_reasoning(clean_raw)
                writer_dur = round(time.perf_counter() - writer_t0, 2)
                total_dur = round((planner_dur or 0.0) + writer_dur, 2)

                await loop.run_in_executor(
                    None,
                    lambda: _log_simple_assist(
                        mode="edit_write",
                        session_id=payload.session_id,
                        system_prompt=system_prompt,
                        user_prompt=user_prompt,
                        response=full_raw,
                        instruction=payload.message,
                        selected_text=payload.selected_text,
                        text_before=paragraph_before,
                        text_after=paragraph_after,
                        ref_files=payload.ref_files,
                        edit_mode="replace" if replace else "insert",
                        planner_system_prompt=planner_system,
                        planner_user_prompt=planner_user,
                        planner_output=planner_raw,
                        success=True,
                        cursor_paragraph_index=resolved_idx,
                        model_used=actual_model,
                        prompt_tokens=writer_usage.get("prompt_tokens", 0),
                        completion_tokens=writer_usage.get("completion_tokens", 0),
                        total_tokens=writer_usage.get("total_tokens", 0),
                        thinking_output=full_thinking or None,
                        duration_s=total_dur,
                        planner_duration_s=planner_dur,
                        writer_duration_s=writer_dur,
                        planner_tokens=planner_usage,
                        planner_model=planner_model,
                    )
                )

                yield {"data": json.dumps({
                    "status": "applied",
                    "output": writer_output,
                    "cursor_paragraph_index": resolved_idx,
                    "model_used": actual_model
                })}

            else:  # chat
                yield {"data": json.dumps({"status": "generating"})}

                system_prompt = load_simple_prompt("simple-chat.md")
                client = resolve_simple_assist_client()
                full_system, user_message, settings = _compose_chat_prompts(payload, message)

                messages = _build_chat_messages(payload.session_id, full_system, user_message, settings)

                user_prompt = ""
                for msg in messages:
                    if msg["role"] == "user":
                        user_prompt += f"User: {msg['content']}\n\n"
                    elif msg["role"] == "assistant":
                        user_prompt += f"Assistant: {msg['content']}\n\n"
                user_prompt = user_prompt.strip()

                system_prompt = full_system

                loop = asyncio.get_running_loop()
                queue = asyncio.Queue()

                def run_chat_stream():
                    try:
                        gen = client.generate_stream_with_history(
                            messages=messages,
                            temperature=0.7,
                            max_tokens=_pick_writer_max_tokens(),
                            stop_event=stop_event
                        )
                        for chunk_type, chunk_text in gen:
                            if stop_event.is_set():
                                break
                            loop.call_soon_threadsafe(queue.put_nowait, (chunk_type, chunk_text))
                        loop.call_soon_threadsafe(queue.put_nowait, ("done", None))
                    except Exception as e:
                        loop.call_soon_threadsafe(queue.put_nowait, ("error", e))

                # Start streaming in executor thread
                chat_t0 = time.perf_counter()
                loop.run_in_executor(None, run_chat_stream)

                full_chat = ""
                full_thinking = ""
                while True:
                    msg_type, val = await queue.get()
                    if msg_type == "chunk":
                        full_chat += val
                        yield {"data": json.dumps({"status": "chunk", "chunk": val})}
                    elif msg_type == "thinking":
                        full_thinking += val
                        yield {"data": json.dumps({"status": "thinking_chunk", "chunk": val})}
                    elif msg_type == "done":
                        break
                    elif msg_type == "error":
                        raise val

                actual_model = getattr(client, "last_model_used", client.model)
                chat_usage = client.last_usage or {
                    "prompt_tokens": 0,
                    "completion_tokens": 0,
                    "total_tokens": 0
                }
                chat_dur = round(time.perf_counter() - chat_t0, 2)
                
                await loop.run_in_executor(
                    None,
                    lambda: _log_simple_assist(
                        mode="chat",
                        session_id=payload.session_id,
                        system_prompt=full_system,
                        user_prompt=user_prompt,
                        response=full_chat,
                        instruction=message,
                        ref_files=payload.ref_files,
                        selected_text=payload.selected_text,
                        success=True,
                        model_used=actual_model,
                        prompt_tokens=chat_usage.get("prompt_tokens", 0),
                        completion_tokens=chat_usage.get("completion_tokens", 0),
                        total_tokens=chat_usage.get("total_tokens", 0),
                        thinking_output=full_thinking or None,
                        duration_s=chat_dur,
                    )
                )

                yield {"data": json.dumps({
                    "status": "chat",
                    "output": full_chat,
                    "model_used": actual_model
                })}
        except Exception as e:
            try:
                loop = asyncio.get_running_loop()
                await loop.run_in_executor(
                    None,
                    lambda: _log_simple_assist(
                        mode=mode,
                        session_id=payload.session_id,
                        system_prompt=system_prompt or "",
                        user_prompt=user_prompt or payload.message,
                        response=f"Error: {str(e)}",
                        instruction=payload.message,
                        selected_text=payload.selected_text,
                        text_before=locals().get('paragraph_before', None),
                        text_after=locals().get('paragraph_after', None),
                        ref_files=payload.ref_files,
                        edit_mode=edit_mode if mode == "edit" else None,
                        success=False,
                        prompt_tokens=0,
                        completion_tokens=0,
                        total_tokens=0,
                    )
                )
            except Exception as log_ex:
                print(f"Failed to log error simple assist: {log_ex}")

            yield {"data": json.dumps({
                "status": "error",
                "detail": str(e)
            })}
        finally:
            if eq_ticket is not None:
                endpoint_queue.release(eq_ticket)
            if payload.session_id and payload.session_id in _active_stop_events:
                del _active_stop_events[payload.session_id]
            if mcp_cfg_path:
                cleanup_ephemeral_mcp_config(mcp_cfg_path)
            if marker_sid:
                clear_shared_session_marker(marker_sid)

    return EventSourceResponse(event_generator())


class PromptSaveRequest(BaseModel):
    content: str


@router.get("/prompts")
def list_prompts():
    """Retrieve all available markdown prompt files from the prompts directory."""
    return prompt_files.list_prompts()


@router.get("/prompts/{filename:path}")
def get_prompt_content(filename: str):
    """Retrieve the content of a specific markdown prompt file."""
    try:
        return {"content": prompt_files.read_prompt(filename)}
    except prompt_files.InvalidPromptName as e:
        raise HTTPException(status_code=400, detail=str(e))
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Prompt file not found")
    except OSError as e:
        logger.error("Failed to read prompt %r: %s", filename, e)
        raise HTTPException(status_code=500, detail="Failed to read prompt.")


@router.post("/prompts/{filename:path}")
def save_prompt_content(filename: str, payload: PromptSaveRequest):
    """Save a markdown prompt file (created if missing), with LF line endings."""
    try:
        prompt_files.write_prompt(filename, payload.content)
        return {"status": "success"}
    except prompt_files.InvalidPromptName as e:
        raise HTTPException(status_code=400, detail=str(e))
    except OSError as e:
        logger.error("Failed to save prompt %r: %s", filename, e)
        raise HTTPException(status_code=500, detail="Failed to save prompt.")
