import asyncio
import os
import json
import re
import time
import uuid
import threading
from collections import Counter
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from sse_starlette.sse import EventSourceResponse

from api.services.file_storage import storage
from api.services.assist_helpers import load_simple_prompt
from api.services.folder_rules import reference_file_header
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
from api.routers.review_runs import harness_directive, scoped_text
from api.services import review_runs
from api.services.endpoint_queue import endpoint_key, endpoint_queue, queued_message, wait_for_turn
from api.services.harness_registry import HARNESS_DESCRIPTORS
from api.services.harness_mcp import (
    clear_shared_session_marker,
    write_shared_session_marker,
    create_ephemeral_mcp_config,
    cleanup_ephemeral_mcp_config,
    harness_mcp_env,
    is_endpoint_configured,
)
from api.services.review_capabilities import lower_tier
from api.services.review_letter import (
    LETTER_THINK_TOKENS,
    assemble_letter,
    build_letter_user_prompt,
    fill_margin_sections,
    letter_max_tokens,
    letter_sections,
    letter_thinking_requested,
    model_sections,
    parse_letter,
    word_count,
)
from api.services.review_pipeline import (
    SUMMARY_WORD_LIMIT,
    RunContext,
    RunSetupError,
    build_run_context,
    choose_run_id,
    criteria_lines,
    endpoint_history_chars,
    finalize_issue,
    harness_issues,
    harness_private_text,
    has_suggestion,
    init_review_session,
    is_composable,
    mechanical_findings,
    merge_composed,
    read_session_issues,
    read_session_summary,
    review_limits,
    run_meta,
    scope_note,
    session_issue_count,
    set_aside_note,
    settled_note,
    split_set_aside,
    triage_issue,
)
from api.services.review_rank import rank_findings
from api.services.review_suggest import without_replacement
from api.services.suggestion_writer import Outcome, SuggestionPool, SuggestionWriter, prioritize
from api.services.error_text import safe_error, scrub_paths
from pydantic import ValidationError
from api.services.review_service import (
    passage_bounds,
    MEASURE_PHRASE_LIMIT,
    ReviewRequest,
    ReviewRegenerateRequest,
    build_review_planner_prompts,
    parse_review_plan,
    parse_review_issues,
    resolve_file_with_path,
    RepetitionDetector,
    ThinkingGuard,
    CallResult,
    TriageFinding,
    CHARS_PER_TOKEN,
    COMPOSE_ECHO_RATIO_LIMIT,
    COMPOSE_MIN_THINK_TOKENS,
    COMPOSE_WINDOW_STEPS,
    NumberedChapter,
    ReviewContextError,
    check_chapter_review_context,
    check_review_context,
    compose_allowance,
    compose_plan,
    findings_text,
    estimate_tokens,
    compose_think_tokens,
    fit_reference_chapters,
    fit_triage_chunks,
    is_context_length_error,
    locate_refine_target,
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
from api.services.review_templates import file_blocked, reading_order, render_template
from api.services import audits, review_search, review_search_check
from api.services.writing_preferences import with_preferences
from api.services.review_watchdog import CONTINUE_WALL_CLOCK_S, HarnessWatchdog, watchdog_limits

router = APIRouter(prefix="/api/assist", tags=["review"])

_active_stop_events: Dict[str, threading.Event] = {}

# A context-length error shrinks the window this much for the one retry a run gets (design 8.2)
CONTEXT_RETRY_FACTOR = 0.6
# The letter call: no thinking unless the template asks; a short wall clock either way
LETTER_TIMEOUT_S = 180.0
AUDIT_TIMEOUT_S = 120.0
AUDIT_FACTS_SHARE = 0.08     # of the window, for the timeline facts given to a Continuity review
AUDIT_FACTS_MAX_CHARS = 3000
# Seconds a resumed harness turn may take to write the presented findings' suggestions
HARNESS_SUGGESTIONS_TIMEOUT_S = 300.0
CONTINUE_PROMPT = "Finish recording, then stop."


def _sse(payload: Dict[str, Any]) -> Dict[str, str]:
    return {"event": "message", "data": json.dumps(payload)}


def _format_triage_line(line: str) -> Optional[str]:
    """Readable analysis-pane bullet for one finished triage line, or None if it is not a finding."""
    m = _TRIAGE_LINE.match(line)
    if not m:
        return None
    sid, category, _severity, quote, note = m.groups()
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
NATIVE_BRIDGE_ACQUISITION = (
    "DATA ACQUISITION WITH NATIVE TOOLS AND THE MARGIN BRIDGE:\n"
    "2. Chapter Inspection & Scene Search:\n"
    "   - Read the target chapter, earlier/later chapters in `chapters/`, and reference files directly with your native file reading tools (e.g. `view_file`).\n"
    "   - The `margin-nsfw-bridge` MCP server is attached with search and recording tools only:\n"
    "     * `margin_get_manifests(folder=\"\")`: every `<subdir>/<SUBDIR_UPPER>.md` manifest, plus any unindexed folders, in one call.\n"
    "     * `margin_search(query=\"...\", up_to_chapter=\"chapters/...\", folder=\"\", limit=8)`: keyword search across every scene in the workspace. "
    "Returns ranked snippets with each scene's `path` and `lines`. Manifests summarize chapters in one line each; use this tool to find the specific "
    "detail a summary omits (an object, an injury, a promise, a place, a minor character) instead of reading whole chapters. "
    "A summary that doesn't mention a detail is not evidence that the detail is consistent.\n"
    "       - Query with the distinctive words the detail would be written with (names, objects, places), not with descriptions of meaning: "
    "matching is by keyword with stemming, so \"argue\" finds \"argued\" but \"fight\" does not find \"quarrel\". Try a second phrasing when the first finds nothing.\n"
    "       - For continuity checks, pass the target chapter as `up_to_chapter` so later chapters (events the story has not reached yet) are excluded. "
    "Omit it when checking whether a setup is paid off later.\n"
    "       - Then read the scene's `lines` in the file it names, and cite that file in the finding. A snippet alone is not enough evidence for an issue.\n"
    "   - The bridge's other tools (sanitized documents, audits, fact extraction, scene editing) are not available in this run; do not call them.\n"
    "   - Tool invocation: `call_mcp_tool(ServerName=\"margin-nsfw-bridge\", ToolName=\"<tool_name>\", Arguments={...})`, "
    "or `<tool_name>(...)` when the tools are exposed directly in your tool registry.\n\n"
)

NATIVE_BRIDGE_PERSISTENCE = (
    "5. Structured Issues Persistence:\n"
    "   - RECORD AS YOU GO: call `margin_record_review_issues(chapter_file=\"chapters/...\", issues=[...])` for each finding as soon as you "
    "identify it (one finding or a few per call), with the `exact_quote` copied verbatim from the chapter file, a `category`, a `severity` "
    "(minor, major or critical) and a one- or two-sentence `diagnosis`. Only find the problems: do not write replacement text. Margin asks for the "
    "fix of each finding it presents afterwards, one at a time. If the tool reports `unanchored_count`, a quote was not verbatim: copy it exactly and record that finding again. "
    "Never hold findings back to compile, compare or rank them at the end.\n"
    "   - MARGIN COUNTS, MEASURES AND RANKS: word counts, repetition counts and length checks are given to you as COMPUTED FACTS, and Margin ranks "
    "your findings and decides which ones the author sees. Never count words, measure length, write scripts to tally anything, or rank and re-rank findings.\n"
    "   - CAPS: the run header says how many findings to record. When `margin_record_review_issues` answers `\"status\": \"cap_reached\"`, stop recording "
    "and finish with your summary.\n"
    "   - LETTER: when the review type asks for a letter (an edit letter, verdict or notes), record it once with `margin_record_review_summary(markdown=...)` "
    "under its word limit (1,500 words unless the run header says otherwise). If the tool answers `\"status\": \"rejected\"`, shorten it to the verdict "
    "and the top items and call it again.\n"
    "   - At the very end of your response, output `[]` inside a ```json ... ``` code fence, or only the findings you could not record.\n\n"
)


def _suppress_nsfw_endpoint_directions(prompt: str, native_bridge: bool = False) -> str:
    """When the NSFW endpoint is disabled or not configured, suppress directions
    instructing the harness to use the margin-nsfw-bridge MCP server's model-backed tools,
    replacing them with direct native workspace inspection instructions.

    `native_bridge`: the bridge is still attached with its search and recording tools
    (MARGIN_BRIDGE_TOOLS=native), so those directions are kept in a native form.
    """
    # 1. Remove MCP server access claim from preamble and Section 1
    prompt = re.sub(
        r"You have access to the workspace repository and the `margin-nsfw-bridge` MCP server\.",
        "You have access to the workspace repository and the `margin-nsfw-bridge` MCP server (search and recording tools)."
        if native_bridge else "You have access to the workspace repository.",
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
    prompt = mcp_section_pattern.sub(lambda _m: NATIVE_BRIDGE_ACQUISITION if native_bridge else native_inspection_text, prompt)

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
        "   - At the very end of your response, output all actionable editorial issues directly as a JSON array inside a ```json ... ``` code fence.\n"
        "   - If the user only requested analysis/feedback and no line edits are needed, or if no issues were found, output `[]`.\n"
        "   - Give each issue a `severity` (minor, major or critical). Only find the problems: do not write replacement text; Margin asks for each fix afterwards. List findings in the order you found them: Margin counts, measures and ranks them, so never rank, recount or measure length yourself.\n"
        "   - If the review asks for a letter, write it above the JSON fence, briefly (at most 1,500 words).\n\n"
    )
    prompt = persistence_pattern.sub(lambda _m: NATIVE_BRIDGE_PERSISTENCE if native_bridge else direct_json_output_text, prompt)
    return _findings_only(prompt)


def _findings_only(prompt: str) -> str:
    """The review only finds problems: each suggestion gets a prompt of its own afterwards."""
    prompt = re.sub(r'^ *"(?:suggested_replacement|alternatives)": .*\n', "", prompt, flags=re.MULTILINE)
    prompt = re.sub(r"\n*ALTERNATIVE SUGGESTIONS:\n(?:- .*(?:\n|$))+", "\n", prompt)
    return prompt.replace("A suggested replacement is optional.", "Do not write a replacement.")



# ---------------------------------------------------------------------------
# Runs: persistence and stage telemetry (design 11, 12)
# ---------------------------------------------------------------------------

def _usage_tokens(result: CallResult, system_prompt: str = "", user_prompt: str = "") -> Tuple[int, int]:
    """Prompt/completion tokens of a call, estimated when the endpoint sent no usage."""
    prompt = int(result.usage.get("prompt_tokens") or 0) or estimate_tokens(len(system_prompt) + len(user_prompt))
    completion = int(result.usage.get("completion_tokens") or 0) or estimate_tokens(len(result.thinking) + len(result.content))
    return prompt, completion


class _RunRecorder:
    """One review run's storage: run.json, issues, summary and per-stage telemetry.

    Storage failures never stop a review: they are printed and the run carries on unsaved.
    """

    def __init__(self, ctx: RunContext):
        self.ctx = ctx
        self.run_id = ctx.run_id
        self.ok = False
        self.stages: Dict[str, Dict[str, Any]] = {}
        self.guard_trips: List[Dict[str, Any]] = []
        self.log_ids: List[str] = []

    def _safe(self, fn, *args) -> Any:
        if not self.ok and fn is not review_runs.create_run:
            return None
        try:
            return fn(*args)
        except (OSError, ValueError) as e:
            print(f"[Review] Run storage failed ({getattr(fn, '__name__', 'call')}): {e}")
            return None

    def start(self) -> None:
        self.ok = True
        if self._safe(review_runs.create_run, run_meta(self.ctx)) is None:
            self.ok = False

    def add_call(self, stage: str, result: CallResult, system_prompt: str = "", user_prompt: str = "",
                 retried: bool = False) -> None:
        """Aggregate one model call into its stage; a cut-off call becomes a guard trip."""
        s = self.stages.setdefault(stage, {"stage": stage, "calls": 0, "prompt_tokens": 0, "completion_tokens": 0,
                                           "duration_s": 0.0, "guard_trips": []})
        prompt, completion = _usage_tokens(result, system_prompt, user_prompt)
        s["calls"] += 1
        s["prompt_tokens"] += prompt
        s["completion_tokens"] += completion
        s["duration_s"] = round(s["duration_s"] + (result.duration or 0.0), 3)
        if result.tripped or result.finish_reason == "length":
            trip = {"reason": result.tripped or "finish_reason: length", "retried": retried,
                    "salvaged": bool(result.content.strip())}
            s["guard_trips"].append(trip)
            self.guard_trips.append({"stage": stage, **trip})

    def computed(self, stage: str, response: str, duration: float, funnel: Optional[Dict[str, Any]] = None) -> None:
        """A zero-token step (metrics, rank): its own telemetry entry with `computed: true`."""
        log_id = None
        try:
            entry = _log_simple_assist(
                mode="review_computed", session_id=self.run_id, system_prompt="", user_prompt="",
                response=response, instruction=f"[Computed] {stage}", duration_s=round(duration, 3),
                run_id=self.run_id, stage=stage, tier=self.ctx.tier, template=self.ctx.template_ref,
                funnel=funnel, computed=True,
            )
            log_id = str(entry.get("id")) if isinstance(entry, dict) and entry.get("id") is not None else None
        except Exception as e:  # telemetry is best-effort
            print(f"[Review] Failed to log computed {stage}: {e}")
        if log_id:
            self.log_ids.append(log_id)
        self.stages.setdefault(stage, {"stage": stage, "calls": 1, "prompt_tokens": 0, "completion_tokens": 0,
                                       "duration_s": round(duration, 3), "guard_trips": [], "log_id": log_id})

    def guard_summary(self) -> Optional[Dict[str, Any]]:
        if not self.guard_trips:
            return None
        first = self.guard_trips[0]
        return {"tripped": True, "reason": first["reason"], "retried": any(t["retried"] for t in self.guard_trips),
                "salvaged": any(t["salvaged"] for t in self.guard_trips), "count": len(self.guard_trips)}

    def flush_stages(self, run_log_id: Optional[str] = None) -> None:
        for entry in self.stages.values():
            entry = dict(entry)
            if run_log_id and not entry.get("log_id"):
                entry["log_id"] = run_log_id
            self._safe(review_runs.record_stage, self.run_id, entry)
        self.stages = {}

    def save(self, queue: List[Dict[str, Any]], held: List[Dict[str, Any]]) -> None:
        self._safe(review_runs.save_issues, self.run_id, queue, held)

    def append(self, issues: List[Dict[str, Any]], placement: str) -> None:
        if issues:
            self._safe(review_runs.append_issues, self.run_id, issues, placement)

    def summary(self, markdown: str) -> None:
        if markdown:
            self._safe(review_runs.save_summary, self.run_id, markdown)

    def update(self, **patch: Any) -> None:
        self._safe(review_runs.update_run, self.run_id, patch)

    def finish(self, status: str, notes: List[str], funnel: Optional[Dict[str, Any]], log_id: Optional[str]) -> None:
        ids = [i for i in self.log_ids + [log_id] if i]
        self.flush_stages(log_id)
        self.update(status=status, notes=notes, funnel=funnel, log_ids=ids)


def _run_event(ctx: RunContext, notes: List[str]) -> Dict[str, str]:
    return _sse({"status": "run", "run_id": ctx.run_id, "tier": ctx.tier, "notes": notes, "template": ctx.template_ref})


def _register_stop(stop_event: threading.Event, *ids: Optional[str]) -> List[str]:
    """The stop endpoint accepts the run id and the client's session id alike."""
    keys = [i for i in dict.fromkeys(ids) if i]
    for key in keys:
        _active_stop_events[key] = stop_event
    return keys


def _unregister_stop(keys: List[str], stop_event: threading.Event) -> None:
    for key in keys:
        if _active_stop_events.get(key) is stop_event:
            del _active_stop_events[key]


# ---------------------------------------------------------------------------
# Ranking (design 9.2): computed, then presented / held
# ---------------------------------------------------------------------------

class _Ranked:
    def __init__(self, presented: List[Dict[str, Any]], held: List[Dict[str, Any]], funnel: Dict[str, Any]):
        self.presented = presented
        self.held = held
        self.funnel = funnel


def _rank(ctx: RunContext, recorder: _RunRecorder, findings: List[Dict[str, Any]], show: Optional[int] = None) -> _Ranked:
    """Findings in rank order. Those the author already settled, and those outside the review type,
    go to the end of the held list instead of being ranked."""
    started = time.time()
    findings, aside = split_set_aside(findings, ctx)
    result = rank_findings(findings, show=ctx.show if show is None else show, min_severity=ctx.min_severity,
                           section_weights=ctx.tpl.section_weights(), focus_text=ctx.author_focus, text=ctx.text)
    if aside:
        reasons = Counter(i["held_reason"] for i in aside)
        result.funnel.update(reasons, found=result.funnel["found"] + len(aside), held=result.funnel["held"] + len(aside))
        result.held.extend(aside)
    recorder.computed("rank", json.dumps(result.funnel), time.time() - started, funnel=result.funnel)
    return _Ranked(result.presented, result.held, result.funnel)


def _mechanical(ctx: RunContext, recorder: _RunRecorder) -> List[Dict[str, Any]]:
    started = time.time()
    found = mechanical_findings(ctx)
    recorder.computed("metrics", f"{ctx.facts}\n\n{len(found)} mechanical finding(s).", time.time() - started)
    return found


# ---------------------------------------------------------------------------
# Endpoint pipeline (design 8.3, 9.2, 10.1-10.2)
# ---------------------------------------------------------------------------

class _EndpointRun:
    """Shared state of one endpoint review: the client, the window, the calls made so far."""

    def __init__(self, ctx: RunContext, client: Any, settings: Dict[str, Any], recorder: _RunRecorder,
                 stop_event: threading.Event, request: Optional[Request] = None):
        self.ctx = ctx
        self.client = client
        self.recorder = recorder
        self.stop_event = stop_event
        self.request = request
        self.calls = _ReviewCallLog()
        self.window = get_active_context_window(settings)
        self.ep_name = settings.get("active_endpoint") or "active"
        self.tier = ctx.tier
        self.notes = list(ctx.notes)
        self.stepped_down = False
        self.planner: Dict[str, Any] = {"sys": "", "user": "", "raw": "", "thinking": "", "dur": 0.0,
                                        "tokens": None, "plan": None, "reasoning": ""}
        self.triage_sys = ""
        self.compose_sys = ""
        self.letter_sys = ""
        self.chapter: Optional[NumberedChapter] = None
        self.context_text = ""
        self.reference_chapters: List[Tuple[str, str]] = []
        self.reference_text = ""
        self.planned_context: List[str] = []
        self.findings: List[TriageFinding] = []
        self.triage_ran_out = False
        self.found_so_far = 0
        self.issues_sent = 0
        self.composed_chars = 0
        self.compose_error = ""
        self.letter_md = ""
        self.timeline_facts: List[Tuple[str, str]] = []
        self.timeline_cached = 0
        self.timeline_skipped = 0

    async def cancelled(self) -> bool:
        disconnected = await self.request.is_disconnected() if self.request is not None else False
        if self.stop_event.is_set() or disconnected:
            self.stop_event.set()
            return True
        return False

    def finish_call(self, stage: str, label: str, result: CallResult, system_prompt: str = "",
                    user_prompt: str = "", retried: bool = False) -> None:
        self.calls.finish(label, result)
        self.recorder.add_call(stage, result, system_prompt, user_prompt, retried)

    def step_down(self, exc: BaseException) -> bool:
        """One retry a tier lower after a context-length error (design 8.2)."""
        if self.stepped_down or not is_context_length_error(exc):
            return False
        self.stepped_down = True
        old = self.tier
        self.tier = lower_tier(self.tier)
        self.window = int(self.window * CONTEXT_RETRY_FACTOR)
        self.notes.append(
            f"The endpoint rejected a call as too long for its context, so the review retried as "
            f"{self.tier} (was {old}) with a ~{self.window:,}-token window. Check the endpoint's "
            f"context window setting."
        )
        return True

    @property
    def budget(self) -> Dict[str, Any]:
        return {"window": self.window, "budget_tokens": self.ctx.profile.get("budget_tokens"),
                "allowance": self.ctx.profile.get("chapter_tokens"), "used": self.calls.prompt_tokens}


async def _planner_stage(st: _EndpointRun):
    """Stage 1: which reference chapters and context files to load (unchanged from Phase 1)."""
    ctx, client, p = st.ctx, st.client, st.planner
    planner_max_tokens, max_manifest_chars = planner_budget(st.window)
    p["sys"], p["user"] = build_review_planner_prompts(
        active_file=ctx.target, message=ctx.goal, max_manifest_chars=max_manifest_chars,
    )
    if await st.cancelled():
        return
    yield _sse({"status": "planning", "session_id": ctx.run_id})
    started = time.time()
    used_stream = False
    try:
        if hasattr(client, "generate"):
            gen = client.generate(
                system_prompt=p["sys"], user_prompt=p["user"], stream=True, temperature=0.1,
                max_tokens=planner_max_tokens, stop_event=st.stop_event, reasoning="low",
            )
            if hasattr(gen, "__iter__"):
                used_stream = True
                for kind, chunk in gen:
                    if await st.cancelled():
                        return
                    if time.time() - started > 120.0:
                        raise TimeoutError("Stage 1 review planning exceeded 120s wall-clock timeout.")
                    if kind == "thinking":
                        p["thinking"] += chunk
                        yield _sse({"status": "thinking_chunk", "chunk": chunk})
                    elif kind == "chunk":
                        p["raw"] += chunk
    except Exception as stream_err:
        if st.stop_event.is_set():
            return
        if p["raw"] or p["thinking"]:
            raise stream_err
        used_stream = False
    if await st.cancelled():
        return
    if not used_stream or (not p["raw"] and not p["thinking"]):
        p["raw"] = client.generate_to_completion(
            system_prompt=p["sys"], user_prompt=p["user"], temperature=0.1, max_tokens=planner_max_tokens,
        )
    if await st.cancelled():
        return
    p["dur"] = time.time() - started
    p["thinking"] = p["thinking"] or getattr(client, "last_thinking_output", "") or ""
    p["tokens"] = _planner_tokens(getattr(client, "last_usage", None), p)
    p["plan"] = parse_review_plan(p["raw"] or p["thinking"], ctx.target, ctx.goal)
    p["reasoning"] = p["plan"].get("reasoning", "")
    _load_planned_files(st, p["plan"])
    yield _sse({
        "status": "plan_resolved",
        "chapters_needed": [ctx.target] + [path for path, _ in st.reference_chapters],
        "context_needed": st.planned_context,
        "reasoning": p["reasoning"],
    })


def _planner_tokens(usage: Any, p: Dict[str, Any]) -> Dict[str, int]:
    """Endpoints that omit usage still get an estimate, so telemetry never shows zero tokens."""
    if isinstance(usage, dict) and (usage.get("prompt_tokens") or usage.get("completion_tokens")):
        return usage
    prompt = max(1, int((len(p["sys"]) + len(p["user"])) / 3.8))
    completion = max(1, int((len(p["thinking"]) + len(p["raw"])) / 3.8))
    return {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion}


def _load_planned_files(st: _EndpointRun, plan: Dict[str, Any]) -> None:
    """Reference chapters (context only) and context files the planner chose."""
    for ch_path in plan.get("chapters_needed", [st.ctx.target]):
        resolved = resolve_file_with_path(ch_path)
        if resolved is not None and resolved[0] != st.ctx.target and all(resolved[0] != p for p, _ in st.reference_chapters):
            st.reference_chapters.append(resolved)
    context_files = [r for r in (resolve_file_with_path(c) for c in plan.get("context_needed", [])) if r is not None]
    st.planned_context = [p for p, _ in context_files]
    st.context_text = "\n\n".join(f"{reference_file_header(p)}\n{t}" for p, t in context_files)
    st.reference_text = "\n\n".join(f'<chapter file="{p}">\n{t}\n</chapter>' for p, t in st.reference_chapters)


def _template_context(st: _EndpointRun) -> None:
    """With a review type other than Freeform and no planned files, the template's own
    (tier-sized) characters and reference values are the context."""
    values = st.ctx.values
    if st.context_text or st.ctx.tpl.id == "freeform":
        return
    parts = []
    if values.get("characters"):
        parts.append(f"--- CHARACTERS ---\n{values['characters']}")
    if values.get("reference"):
        parts.append(f"--- REFERENCE ---\n{values['reference']}")
    st.context_text = "\n\n".join(parts)


def _triage_inputs(st: _EndpointRun) -> Tuple[List[str], str]:
    """(criteria, computed facts) for triage: Freeform keeps today's prompt."""
    ctx = st.ctx
    if ctx.tpl.id == "freeform":
        return [], ""
    return criteria_lines(ctx.tpl, ctx.focus_sections, ctx.values.get("craft") or ""), ctx.facts


async def _triage_stage(st: _EndpointRun):
    """Stage 2: line-based triage, thinking off, about twice the Show count (design 9.2)."""
    for attempt in range(2):
        st.findings, st.found_so_far, st.triage_ran_out = [], 0, False
        try:
            async for event in _triage_chunks(st):
                yield event
            return
        except Exception as e:
            if st.stop_event.is_set() or not st.step_down(e):
                raise
            st.calls.close_open(f"call failed: {safe_error(e)}")
            yield _sse({"status": "thinking_chunk", "chunk": f"\n\n[{st.notes[-1]}]\n\n"})


def _triage_limits(st: _EndpointRun) -> str:
    return review_limits(st.ctx, endpoint_history_chars(st.window))


def _add_set_aside_note(notes: List[str], funnel: Dict[str, Any]) -> None:
    note = set_aside_note(funnel)
    if note:
        notes.append(note)


def _plan_triage(st: _EndpointRun, criteria: List[str], facts: str):
    ctx, quota = st.ctx, st.ctx.found_cap
    whole = goal_needs_whole_chapter(ctx.goal) or (st.tier in ("whole", "windowed") and not st.stepped_down)
    fixed_chars = len(st.triage_sys) + len(build_triage_user_prompt(
        message=ctx.goal, quota=quota, context_text=st.context_text, reference_chapters_text="",
        chapter_path=st.chapter.path, numbered_text="", chunk_label="part 10 of 10", criteria=criteria, facts=facts,
        limits=_triage_limits(st),
    )) + 60
    chunks, spare = fit_triage_chunks(st.chapter, quota, whole_chapter=whole, context_window=st.window,
                                      fixed_chars=fixed_chars, endpoint_name=st.ep_name)
    if st.tier == "minimal" and len(chunks) > 1:
        # Minimal tier: one short call; the rest of a long selection is left to the mechanical checks
        st.notes.append("Only the start of the selection fit one call; narrow the selection to review the rest.")
        chunks = chunks[:1]
        chunks[0].quota = quota
    return chunks, fit_reference_chapters(st.reference_chapters, spare)


async def _triage_chunks(st: _EndpointRun):
    criteria, facts = _triage_inputs(st)
    chunks, reference = _plan_triage(st, criteria, facts)
    if await st.cancelled():
        return
    yield _sse({"status": "generating"})
    detector = RepetitionDetector(target_chapter_text=st.chapter.text)
    for chunk in chunks:
        part = f"part {chunk.index + 1} of {len(chunks)}" if len(chunks) > 1 else ""
        async for event in _triage_chunk(st, chunk, part, reference, detector, criteria, facts):
            yield event
        if st.stop_event.is_set():
            return
    st.findings = st.findings[: st.ctx.found_cap]


async def _triage_chunk(st, chunk, part, reference, detector, criteria, facts):
    chapter = st.chapter
    yield _sse({"status": "progress", "message": f"Stage 2: Identifying issues{' in ' + part if part else ''}..."})
    yield _sse({"status": "thinking_chunk",
                "chunk": f"Identifying issues in {chapter.path}{' (' + part + ')' if part else ''}...\n\n"})
    numbered = render_numbered(chapter, chunk.sentences)
    allowed = {s.sid for s in chunk.sentences}
    retry_note, found, result = "", [], CallResult()
    for attempt in range(2):
        user_prompt = build_triage_user_prompt(
            message=st.ctx.goal, quota=chunk.quota, context_text=st.context_text, reference_chapters_text=reference,
            chapter_path=chapter.path, numbered_text=numbered, chunk_label=part, retry_note=retry_note,
            criteria=criteria, facts=facts, limits=_triage_limits(st),
        )
        result = CallResult()
        async for event in _triage_call(st, chunk, part, user_prompt, numbered, attempt, detector, result):
            yield event
        if st.stop_event.is_set():
            return
        found = _triage_findings(result, chapter, allowed, chunk.quota)
        if found or not result.ran_out:
            break
        retry_note = ("NOTE: Your previous attempt ran out of room while thinking. "
                      "Do not deliberate: write the finding lines immediately.")
    if not found and result.ran_out:
        st.triage_ran_out = True
    st.findings.extend(sorted(found, key=lambda f: f.start))


def _triage_findings(result: CallResult, chapter: NumberedChapter, allowed: set, quota: int) -> List[TriageFinding]:
    """Parsed lines; a cut-off call keeps every complete line, also from its thinking."""
    found = parse_triage_lines(result.content, chapter, allowed, limit=quota)
    if len(found) < quota and result.thinking:
        taken = [(f.start, f.end) for f in found]
        for f in parse_triage_lines(result.thinking, chapter, allowed):
            if len(found) >= quota:
                break
            if not any(f.start < e and s < f.end for s, e in taken):
                found.append(f)
                taken.append((f.start, f.end))
    return found


async def _triage_call(st, chunk, part, user_prompt, numbered, attempt, detector, result):
    out_tokens, think_tokens = triage_allowance(chunk.quota, len(numbered), retry=attempt > 0)
    max_tokens = min(completion_headroom(st.window, len(st.triage_sys) + len(user_prompt)), out_tokens + think_tokens)
    guard = ThinkingGuard(detector, max_chars=int(think_tokens * CHARS_PER_TOKEN))
    label = f"Triage{' ' + part if part else ''}{' (retry)' if attempt else ''}"
    st.calls.begin(label, user_prompt, result)
    where = f"Stage 2: Identifying issues{' in ' + part if part else ''}"
    line_buffer, streamed, told_waiting, started = "", False, False, time.time()
    async for kind, text in _with_heartbeat(stream_model_call(
        st.client, st.triage_sys, user_prompt, result, max_tokens=max_tokens, temperature=0.2,
        reasoning="off", stop_event=st.stop_event, guard=guard,
    )):
        if await st.cancelled():
            return
        if kind == "heartbeat":
            received = len(result.content) + len(result.thinking)
            elapsed = _elapsed(time.time() - started)
            if not received and not told_waiting:
                told_waiting = True
                yield _sse({"status": "thinking_chunk", "chunk": (
                    f"Waiting for the model to read the ~{estimate_tokens(len(st.triage_sys) + len(user_prompt)):,}"
                    "-token prompt and start answering...\n\n")})
            if not received:
                state = f"waiting for the model to read the prompt, {elapsed}"
            elif st.found_so_far:
                state = f"{st.found_so_far} found, writing more ({received:,} chars, {elapsed})"
            else:
                state = f"model is writing ({received:,} chars, {elapsed})"
            yield _sse({"status": "progress", "message": f"{where} · {state}..."})
        elif kind == "tripped":
            yield _sse({"status": "thinking_chunk", "chunk": f"\n\n[Thinking cut off: {text}. Collecting findings so far...]\n\n"})
        elif kind == "thinking":
            yield _sse({"status": "thinking_chunk", "chunk": text})
        elif kind == "chunk":
            streamed = True
            line_buffer += text
            *done_lines, line_buffer = line_buffer.split("\n")
            for event in _triage_bullets(st, done_lines, where):
                yield event
    for event in _triage_bullets(st, (line_buffer if streamed else result.content).splitlines(), where):
        yield event
    st.finish_call("triage", label, result, st.triage_sys, user_prompt)


def _triage_bullets(st: _EndpointRun, lines: List[str], where: str) -> List[Dict[str, str]]:
    events = []
    for line in lines:
        bullet = _format_triage_line(line)
        if bullet:
            st.found_so_far += 1
            events.append(_sse({"status": "thinking_chunk", "chunk": bullet}))
            events.append(_sse({"status": "progress", "message": f"{where} ({st.found_so_far} found)..."}))
    return events


async def _compose_stage(st: _EndpointRun, pairs: List[Tuple[Dict[str, Any], TriageFinding]], on_issue):
    """Stage 3: diagnosis and suggestion for presented findings only, in batches (existing guards)."""
    findings = [f for _, f in pairs]
    by_ref = {f.ref: issue for issue, f in pairs}
    batch_size, options = compose_plan(st.window, len(st.compose_sys), st.ctx.goal, st.context_text, st.chapter, findings)
    batches = [findings[i: i + batch_size] for i in range(0, len(findings), batch_size)]
    for b_idx, batch in enumerate(batches):
        yield _sse({"status": "progress", "message": f"Stage 3: Writing suggestions ({st.issues_sent}/{len(findings)} ready)..."})
        yield _sse({"status": "thinking_chunk", "chunk": f"\n\n#### Batch {b_idx + 1} of {len(batches)}: "
                    + ", ".join(f"{f.ref} ({f.sid})" for f in batch) + "\n\n"})
        async for event in _compose_batch(st, batch, b_idx, len(batches), len(findings), options, by_ref, on_issue):
            yield event
        if st.stop_event.is_set():
            return


def _compose_prompt(st: _EndpointRun, pending, options, earlier_notes, thinking_on):
    """(user_prompt, max_tokens, think_tokens, thinking_on): output, then thinking, notes, story."""
    ctx, chapter, window = st.ctx, st.chapter, st.window
    base = build_compose_user_prompt(ctx.goal, st.context_text, chapter, pending, max_options=options)
    min_story = len(story_windows(chapter, pending, COMPOSE_WINDOW_STEPS[-1]))
    out_tokens, think_tokens, _, story_chars = compose_allowance(
        window, len(st.compose_sys) + len(base), len(pending), min_story, thinking=thinking_on,
        think_tokens=compose_think_tokens(len(pending), options), options=options,
    )
    if thinking_on and think_tokens < COMPOSE_MIN_THINK_TOKENS:
        thinking_on = False
        out_tokens, think_tokens, _, story_chars = compose_allowance(
            window, len(st.compose_sys) + len(base), len(pending), min_story, thinking=False, options=options,
        )
    notes_max = story_chars - min_story
    bare = build_compose_user_prompt(ctx.goal, st.context_text, chapter, pending, earlier_notes=earlier_notes,
                                     notes_max_chars=notes_max, max_options=options)
    chapter_view, reference_view = compose_story_context(chapter, pending, st.reference_text,
                                                         max(0, story_chars - (len(bare) - len(base))))
    user_prompt = build_compose_user_prompt(
        ctx.goal, st.context_text, chapter, pending, chapter_text=chapter_view, reference_chapters_text=reference_view,
        earlier_notes=earlier_notes, notes_max_chars=notes_max, max_options=options,
    )
    max_tokens = min(completion_headroom(window, len(st.compose_sys) + len(user_prompt)), out_tokens + think_tokens)
    return user_prompt, max_tokens, think_tokens, thinking_on


async def _compose_batch(st, batch, b_idx, n_batches, total, options, by_ref, on_issue):
    chapter = st.chapter
    detector = RepetitionDetector(
        target_chapter_text=chapter.text, echo_limit=COMPOSE_ECHO_RATIO_LIMIT,
        quoted_sentences=[chapter.text[slice(*passage_bounds(chapter, f))] for f in batch],
        cycle_limit=2 * len(batch) + 3, list_limit=len(batch) + 3, input_text=findings_text(chapter, batch),
    )
    pending, earlier_notes, attempt = batch, "", 0
    while attempt < 2:
        user_prompt, max_tokens, think_tokens, thinking_on = _compose_prompt(st, pending, options, earlier_notes, attempt == 0)
        think_seconds = max(150.0, think_tokens / 40)
        guard = ThinkingGuard(detector, max_chars=int(think_tokens * CHARS_PER_TOKEN), max_seconds=think_seconds)
        result = CallResult()
        label = f"Compose batch {b_idx + 1}/{n_batches}{' (retry)' if attempt else ''}"
        st.calls.begin(label, user_prompt, result)
        started = time.time()
        try:
            async for kind, text in _with_heartbeat(stream_model_call(
                st.client, st.compose_sys, user_prompt, result, max_tokens=max_tokens, temperature=0.4,
                reasoning="low" if thinking_on else "off", stop_event=st.stop_event, guard=guard,
                timeout_s=think_seconds + 150.0,
            )):
                if await st.cancelled():
                    return
                event = _compose_event(st, kind, text, result, started, b_idx, n_batches, total, thinking_on)
                if event:
                    yield event
        except Exception as e:
            if st.stop_event.is_set():
                return
            result.tripped = result.tripped or f"call failed: {safe_error(e)}"
            st.finish_call("compose", label, result, st.compose_sys, user_prompt, retried=attempt == 0)
            if st.step_down(e):
                yield _sse({"status": "thinking_chunk", "chunk": f"\n\n[{st.notes[-1]}]\n\n"})
                attempt += 1
                continue
            st.compose_error = safe_error(e, log=False)
            yield _sse({"status": "thinking_chunk", "chunk": f"\n\n[{label} failed: {safe_error(e, log=False)}. Skipping "
                        + ", ".join(f.ref for f in pending) + ".]\n\n"})
            return
        st.finish_call("compose", label, result, st.compose_sys, user_prompt, retried=attempt == 0 and result.ran_out)
        composed = parse_compose_output(result.content)
        for ref, entry in (parse_compose_output(result.thinking) if result.thinking else {}).items():
            composed.setdefault(ref, entry)
        written = []
        for f in pending:
            built = build_issue(chapter, f, composed[f.ref]) if f.ref in composed else None
            if built:
                written.append(on_issue(merge_composed(by_ref[f.ref], built)))
        if written:
            st.issues_sent += len(written)
            yield _sse({"status": "issues", "issues": written})
            yield _sse({"status": "thinking_chunk", "chunk": f"\n\n✓ {len(written)} suggestion"
                        f"{'' if len(written) == 1 else 's'} added to the queue.\n"})
        # Findings the model chose to drop are fine; only retry when the call broke
        broken = result.ran_out or not composed
        pending = [f for f in pending if f.ref not in composed]
        if not pending or not broken:
            return
        # The retry answers without thinking, so hand it the analysis already done
        earlier_notes = result.thinking
        attempt += 1


def _compose_event(st, kind, text, result, started, b_idx, n_batches, total, thinking_on) -> Optional[Dict[str, str]]:
    if kind == "heartbeat":
        elapsed = _elapsed(time.time() - started)
        state = (f"model is working, {elapsed}" if result.content or result.thinking
                 else f"waiting for the model to read the prompt, {elapsed}")
        return _sse({"status": "progress", "message": f"Stage 3: Writing suggestions ({st.issues_sent}/{total} ready)"
                     f" · batch {b_idx + 1} of {n_batches}, {state}..."})
    if kind == "thinking":
        return _sse({"status": "thinking_chunk", "chunk": text})
    if kind == "tripped":
        retry = " Retrying without thinking, from these notes..." if thinking_on else ""
        return _sse({"status": "thinking_chunk", "chunk": f"\n\n[Thinking cut off: {text}.{retry}]\n\n"})
    if kind == "chunk":
        st.composed_chars += len(text)
        return _sse({"status": "chunk", "chunk": text, "char_count": st.composed_chars})
    return None


async def _letter_stage(st: _EndpointRun, presented: List[Dict[str, Any]]):
    """Letter: one short call over the findings and facts; Margin fills its own sections (10.2)."""
    ctx = st.ctx
    sections = letter_sections(ctx.tpl, ctx.focus_sections)
    writable = model_sections(sections)
    parsed: Dict[str, str] = {}
    if writable:
        yield _sse({"status": "progress", "message": "Writing the letter..."})
        result = CallResult()
        try:
            async for event in _letter_call(st, sections, presented, result):
                yield event
        except Exception as e:
            if st.stop_event.is_set():
                return
            result.tripped = result.tripped or f"call failed: {safe_error(e)}"
            st.finish_call("letter", "Letter", result, st.letter_sys)
            st.notes.append(f"The letter call failed ({safe_error(e, log=False)}); its sections are marked not generated.")
        if st.stop_event.is_set():
            return
        parsed = parse_letter(result.content, writable, truncated=result.ran_out)
        if result.ran_out:
            st.notes.append("The letter was cut short; sections it didn't finish are marked not generated.")
    st.letter_md = assemble_letter(sections, parsed, ctx.metrics, presented)
    yield _sse({"status": "letter", "markdown": st.letter_md})


def _load_writing_prompt(filename: str) -> str:
    """A prompt that writes or judges prose, followed by the author's writing preferences."""
    return with_preferences(load_simple_prompt(filename), storage.workspace_dir, storage.get_settings())


def _letter_system_prompt(ctx: RunContext) -> str:
    """The template (without characters and reference, which the letter doesn't need) plus the letter rules."""
    if ctx.prompt_override:
        base = ctx.prompt_override  # "Edit for this run" in Preview prompt
    else:
        base = render_template(ctx.tpl, dict(ctx.values, characters="", reference=""))
    return f"{base.strip()}\n\n{load_simple_prompt('review-letter.md')}".strip()


async def _letter_call(st: _EndpointRun, sections, presented, result: CallResult):
    ctx = st.ctx
    st.letter_sys = _letter_system_prompt(ctx)
    user_prompt = build_letter_user_prompt(
        target=ctx.target, title=ctx.values.get("target_title", ""), summary=ctx.values.get("target_summary", ""),
        facts=ctx.facts, presented=presented, sections=sections,
    )
    thinking = letter_thinking_requested(ctx.tpl)
    think_tokens = LETTER_THINK_TOKENS if thinking else 0
    max_tokens = min(completion_headroom(st.window, len(st.letter_sys) + len(user_prompt)),
                     letter_max_tokens(sections, think_tokens))
    detector = RepetitionDetector(cycle_limit=3, list_limit=3, section_headings=[s.label for s in sections],
                                  measure_limit=MEASURE_PHRASE_LIMIT)
    guard = ThinkingGuard(detector, max_chars=int(max(think_tokens, 300) * CHARS_PER_TOKEN), max_seconds=120.0)
    st.calls.begin("Letter", user_prompt, result)
    async for kind, text in _with_heartbeat(stream_model_call(
        st.client, st.letter_sys, user_prompt, result, max_tokens=max_tokens, temperature=0.4,
        reasoning="low" if thinking else "off", stop_event=st.stop_event, guard=guard,
        timeout_s=LETTER_TIMEOUT_S, guard_output=True,
    )):
        if await st.cancelled():
            return
        if kind == "tripped":
            yield _sse({"status": "thinking_chunk", "chunk": f"\n\n[Letter cut off: {text}. Keeping finished sections.]\n\n"})
        elif kind == "thinking":
            yield _sse({"status": "thinking_chunk", "chunk": text})
    st.finish_call("letter", "Letter", result, st.letter_sys, user_prompt)


def _issue_sink(st: _EndpointRun):
    """Finalizes each presented issue as it is written and keeps it for run storage."""
    def sink(issue: Dict[str, Any]) -> Dict[str, Any]:
        final = finalize_issue(issue, st.ctx, "queue")
        st.queue.append(final)
        return final
    return sink


def _move_to_held(st: _EndpointRun, issues: List[Dict[str, Any]], reason: str) -> List[Dict[str, Any]]:
    moved = []
    for issue in issues:
        held = finalize_issue(dict(issue, held_reason=reason), st.ctx, "held")
        held.pop("priority", None)
        st.held.append(held)
        moved.append(held)
    return moved


async def _present_stage(st: _EndpointRun, mechanical: List[Dict[str, Any]]):
    """Rank in code, send the held list, then write suggestions for the presented findings only."""
    ctx, findings = st.ctx, st.findings
    for i, f in enumerate(findings):
        f.ref = f"F{i + 1}"
    yield _sse({"status": "thinking_chunk",
                "chunk": f"\nIdentified {len(findings)} issue{'' if len(findings) == 1 else 's'} to address.\n"})
    if not findings and st.triage_ran_out:
        raise RuntimeError(
            "Review model exhausted token limits during internal reasoning before listing any findings. "
            "Try requesting fewer issues, a narrower goal, or an endpoint with reasoning disabled."
        )
    triaged = [triage_issue(f, st.chapter, ctx.tpl, ctx.focus_sections) for f in findings]
    by_id = {issue["id"]: f for issue, f in zip(triaged, findings)}
    ranked = _rank(ctx, st.recorder, triaged + mechanical)
    st.funnel = ranked.funnel
    _add_set_aside_note(st.notes, ranked.funnel)
    yield _sse({"status": "funnel", "funnel": ranked.funnel})
    pairs = [(i, by_id[i["id"]]) for i in ranked.presented
             if ctx.writes_suggestions and i["id"] in by_id and is_composable(i)]
    composing = {i["id"] for i, _ in pairs}
    direct = [i for i in ranked.presented if i["id"] not in composing]
    # Lets the queue show how many suggestions are still being written
    yield _sse({"status": "findings", "total": len(pairs) if pairs else len(ranked.presented)})
    sink = _issue_sink(st)
    if direct:
        sent = [sink(i) for i in direct]
        st.issues_sent += len(sent)
        yield _sse({"status": "issues", "issues": sent})
    if ranked.held:
        st.held.extend(finalize_issue(i, ctx, "held") for i in ranked.held)
        yield _sse({"status": "held", "held": st.held})
    if not pairs:
        return
    async for event in _compose_stage(st, pairs, sink):
        yield event
    if st.stop_event.is_set():
        return
    written = {i["id"] for i in st.queue}
    unwritten = [i for i, _ in pairs if i["id"] not in written]
    if unwritten and st.issues_sent:
        yield _sse({"status": "held", "held": _move_to_held(st, unwritten, "not_written")})
    if st.issues_sent == 0:
        raise RuntimeError(
            f"Review found {len(pairs)} passages but the model failed to write suggestions for them."
            + (f" Last error: {st.compose_error}" if st.compose_error else "")
        )


def _log_endpoint_run(st: _EndpointRun, success: bool, response: str) -> Tuple[Optional[str], Optional[Dict[str, Any]]]:
    """The run-level telemetry entry: every triage, compose and letter call, plus the run fields."""
    p, calls, client = st.planner, st.calls, st.client
    if not success:
        p["thinking"] = p["thinking"] or getattr(client, "last_thinking_output", "") or ""
        if calls.outputs:
            response += "\n\nPartial Output:\n" + "\n\n".join(calls.outputs)
        stray = getattr(client, "last_thinking_output", "") or ""
        if not calls.thinking and stray and stray != p["thinking"]:
            calls.thinking.append(stray)
    system = f"{st.triage_sys}\n\n=== COMPOSE ===\n\n{st.compose_sys}" if st.triage_sys else p["sys"]
    if st.letter_sys:
        system += f"\n\n=== LETTER ===\n\n{st.letter_sys}"
    try:
        entry = _log_simple_assist(
            mode="review", session_id=st.ctx.run_id, system_prompt=system,
            user_prompt="\n\n".join(calls.user_prompts) or st.ctx.goal, response=response,
            instruction=st.ctx.goal, duration_s=p["dur"] + calls.duration, planner_duration_s=p["dur"],
            writer_duration_s=calls.duration, planner_system_prompt=p["sys"], planner_user_prompt=p["user"],
            planner_output=json.dumps(p["plan"]) if p["plan"] else (p["raw"] or None),
            thinking_output="\n\n".join(calls.thinking) or (p["reasoning"] if success else "") or None,
            planner_thinking_output=p["thinking"] or None, planner_tokens=p["tokens"],
            planner_model=getattr(client, "model", None),
            model_used=getattr(client, "last_model_used", getattr(client, "model", None)),
            prompt_tokens=calls.prompt_tokens, completion_tokens=calls.completion_tokens,
            total_tokens=calls.prompt_tokens + calls.completion_tokens, context_window=st.window, success=success,
            run_id=st.ctx.run_id, tier=st.tier, budget=st.budget, template=st.ctx.template_ref,
            guard=st.recorder.guard_summary(), funnel=st.funnel,
        )
    except Exception as log_ex:
        print(f"[Review] Error logging review telemetry: {log_ex}")
        return None, None
    if not isinstance(entry, dict):
        return None, None
    raw_id = entry.get("id")
    return (str(raw_id) if raw_id is not None else None), entry


def _endpoint_error_message(e: Exception, client: Any) -> str:
    err_msg = safe_error(e)
    if "readtimeout" in type(e).__name__.lower() or "of inactivity" in err_msg.lower():
        ep_label = getattr(client, "model", getattr(client, "last_model_used", "AI endpoint"))
        err_msg = f"Request to AI endpoint timed out after inactivity ({ep_label}). Please retry or check endpoint availability."
    return err_msg


def _sorted_queue(queue: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return sorted(queue, key=lambda i: (i.get("priority") or 10_000))


def _ignored_refs() -> set:
    return set(storage.get_settings().get("ignored_ref_files") or [])


def _earlier_scenes_stage(st: _EndpointRun) -> None:
    """Endpoint tiers: earlier scenes that share the target's names and focus words, found with
    Margin's scene search (the endpoint can't call `margin_search` itself; design 4.4)."""
    ctx = st.ctx
    budget = review_search.scene_budget(st.window, CHARS_PER_TOKEN, st.tier)
    if ctx.tpl.earlier_scenes <= 0 or budget <= 0:
        return
    started = time.time()
    found = review_search.earlier_scenes(
        storage.workspace_dir, ctx.target, ctx.text, ctx.values.get("author_focus", ""), budget,
        limit=ctx.tpl.earlier_scenes, exclude=[p for p, _ in st.reference_chapters], ignored=_ignored_refs(),
    )
    telemetry, note = review_search.describe(found)
    st.recorder.computed("search", telemetry, time.time() - started)
    if not found.text:
        return
    block = f"--- EARLIER SCENES (Margin's scene search: chapters before this one) ---\n{found.text}"
    st.context_text = f"{st.context_text}\n\n{block}".strip()
    st.notes.append(note)


def _timeline_targets(st: _EndpointRun) -> List[str]:
    folder = st.ctx.target.split("/", 1)[0] if "/" in st.ctx.target else ""
    order = reading_order(storage.workspace_dir, folder, _ignored_refs())[0] if folder else []
    return audits.timeline_chapters(order, st.ctx.target)


async def _timeline_fact(st: _EndpointRun, rel: str, fresh_calls: bool):
    """One chapter's timeline facts: the shared cache, else (Whole/Windowed) one extraction call.
    Yields SSE events; the facts land in `st.timeline_facts`."""
    raw = audits.read_chapter_raw(storage.workspace_dir, rel)
    if not raw or not raw.strip():
        return
    digest = audits.chapter_hash(raw)
    cached = audits.read_cached_fact(storage.workspace_dir, rel, audits.TIMELINE_EXTRACTOR, digest)
    if cached:
        st.timeline_facts.append((rel, cached))
        st.timeline_cached += 1
        return
    user_prompt = audits.timeline_user_prompt(rel, raw)
    prompt_chars = len(audits.TIMELINE_SYSTEM_PROMPT) + len(user_prompt)
    if not fresh_calls or prompt_chars > st.window * CHARS_PER_TOKEN * 0.7:
        st.timeline_skipped += 1
        return
    yield _sse({"status": "progress", "message": f"Auditing the timeline of {rel}..."})
    result = CallResult()
    label = f"Timeline audit: {rel}"
    st.calls.begin(label, user_prompt, result)
    async for _kind, _text in _with_heartbeat(stream_model_call(
        st.client, audits.TIMELINE_SYSTEM_PROMPT, user_prompt, result, max_tokens=audits.TIMELINE_MAX_TOKENS,
        temperature=0.1, reasoning="off", stop_event=st.stop_event, timeout_s=AUDIT_TIMEOUT_S,
    )):
        if await st.cancelled():
            return
    st.finish_call("audit", label, result, audits.TIMELINE_SYSTEM_PROMPT, user_prompt)
    facts = result.content.strip()
    if facts and not result.tripped:
        model = str(getattr(st.client, "model", "") or "endpoint")
        audits.write_cached_fact(storage.workspace_dir, rel, audits.TIMELINE_EXTRACTOR, digest, model, facts)
        st.timeline_facts.append((rel, facts))


async def _timeline_audit_stage(st: _EndpointRun):
    """Cross-chapter templates (Continuity): the timeline of the target and the chapters before it,
    from the audit cache shared with the bridge or, on Whole/Windowed, extracted now (design 8.3, 8.7)."""
    if not st.ctx.tpl.cross_chapter or st.tier == "minimal":
        return
    budget = min(AUDIT_FACTS_MAX_CHARS, int(st.window * CHARS_PER_TOKEN * AUDIT_FACTS_SHARE))
    fresh_calls = st.tier in ("whole", "windowed")
    for rel in _timeline_targets(st):
        try:
            async for event in _timeline_fact(st, rel, fresh_calls):
                yield event
        except Exception as e:
            if st.stop_event.is_set():
                return
            st.calls.close_open(f"call failed: {safe_error(e)}")
            st.notes.append(f"The timeline audit of {rel} failed ({safe_error(e, log=False)}); continuity used the rest.")
        if await st.cancelled():
            return
    block = audits.facts_block(st.timeline_facts, budget)
    if block:
        st.context_text = (f"{st.context_text}\n\n--- ESTABLISHED TIMELINE (Margin's timeline audit; "
                           f"earlier chapters first) ---\n{block}").strip()
    st.notes.append(_timeline_note(st, fresh_calls))


def _timeline_note(st: _EndpointRun, fresh_calls: bool) -> str:
    n = len(st.timeline_facts)
    if n == 0:
        return ("No timeline audit facts were available for this chapter or the ones before it."
                if not fresh_calls else "The timeline audit found nothing to add.")
    cached = f" ({st.timeline_cached} from the audit cache)" if st.timeline_cached else ""
    skipped = (f"; {st.timeline_skipped} chapter{'s' if st.timeline_skipped != 1 else ''} without cached facts "
               "were skipped" if st.timeline_skipped else "")
    return f"Continuity used Margin's timeline audit of {n} chapter{'s' if n != 1 else ''}{cached}{skipped}."


async def _endpoint_stages(st: _EndpointRun):
    """Plan → metrics → triage → rank → compose → letter, each sized to the window."""
    ctx = st.ctx
    if ctx.tier != "minimal":
        async for event in _planner_stage(st):
            yield event
    else:
        yield _sse({"status": "planning", "session_id": ctx.run_id})
    if await st.cancelled():
        return
    _template_context(st)
    _earlier_scenes_stage(st)
    async for event in _timeline_audit_stage(st):
        yield event
    if await st.cancelled():
        return
    st.chapter = number_sentences(ctx.target, ctx.text)
    if not st.chapter.sentences:
        raise RuntimeError(f"Nothing to review: '{ctx.target}' is empty.")
    st.triage_sys = load_simple_prompt("review-triage.md")
    st.compose_sys = _load_writing_prompt("review-compose.md")
    mechanical = _mechanical(ctx, st.recorder)
    async for event in _triage_stage(st):
        yield event
    if await st.cancelled():
        return
    async for event in _present_stage(st, mechanical):
        yield event
    if await st.cancelled():
        return
    if ctx.is_letter and st.tier != "minimal":
        async for event in _letter_stage(st, _sorted_queue(st.queue)):
            yield event


async def _with_endpoint_turn(settings: Dict[str, Any], stop_event: threading.Event, request: Optional[Request],
                              events: AsyncIterator[Dict[str, str]]) -> AsyncIterator[Dict[str, str]]:
    """Run `events` while holding the endpoint's queue slot (design 8.4), so a review and a thread
    turn never hit a single-slot local server at once. Waiting shows as progress."""
    ticket = endpoint_queue.take(endpoint_key(settings))

    async def disconnected() -> bool:
        return bool(request is not None and await request.is_disconnected())

    try:
        async for ahead in wait_for_turn(ticket, stop_event, disconnected):
            yield _sse({"status": "progress", "message": queued_message(ahead)})
        if stop_event.is_set():
            await events.aclose()
            return
        async for event in events:
            yield event
    finally:
        endpoint_queue.release(ticket)


async def _endpoint_review(ctx: RunContext, client: Any, settings: Dict[str, Any], request: Request,
                           session_id: Optional[str]):
    stop_event = threading.Event()
    keys = _register_stop(stop_event, ctx.run_id, session_id)
    recorder = _RunRecorder(ctx)
    recorder.start()
    st = _EndpointRun(ctx, client, settings, recorder, stop_event, request)
    st.queue, st.held, st.funnel = [], [], None
    logged = False
    try:
        yield _run_event(ctx, st.notes)
        async for event in _with_endpoint_turn(settings, stop_event, request, _endpoint_stages(st)):
            yield event
        if st.stop_event.is_set():
            return
        log_id, entry = _log_endpoint_run(st, True, "\n\n".join(st.calls.outputs))
        logged = True
        recorder.save(_sorted_queue(st.queue), st.held)
        recorder.summary(st.letter_md)
        recorder.finish("complete", st.notes, st.funnel, log_id)
        yield _sse({
            "status": "complete", "total_issues": st.issues_sent, "held": len(st.held),
            "prompt_tokens": st.calls.prompt_tokens, "log_id": log_id,
            "log": entry if isinstance(entry, dict) else None, "run_id": ctx.run_id, "notes": st.notes,
        })
    except Exception as e:
        if stop_event.is_set():
            return  # logged as stopped below
        err_msg = _endpoint_error_message(e, client)
        st.calls.close_open(f"call failed: {err_msg}")
        log_id, entry = _log_endpoint_run(st, False, f"Failure: {err_msg}")
        logged = True
        recorder.save(_sorted_queue(st.queue), st.held)
        recorder.finish("failed", st.notes + [f"Failed: {err_msg}"], st.funnel, log_id)
        yield _sse({"status": "error", "detail": err_msg, "log_id": log_id, "log": entry, "run_id": ctx.run_id})
    finally:
        _unregister_stop(keys, stop_event)
        # Stop button, closed tab or cancelled stream: log what the review had got through
        if not logged:
            reason = "stopped by user" if stop_event.is_set() else "stream closed before the review finished"
            st.calls.close_open(reason)
            log_id, _entry = _log_endpoint_run(st, False, (
                f"Stopped: {reason} after {_elapsed(st.planner['dur'] + st.calls.duration)}"
                f" ({len(st.calls.outputs)} call{'' if len(st.calls.outputs) == 1 else 's'} recorded)."))
            recorder.save(_sorted_queue(st.queue), st.held)
            recorder.finish("stopped", st.notes + [f"Stopped: {reason}."], st.funnel, log_id)


# ---------------------------------------------------------------------------
# Harness pipeline (design 9.2, 9.5, 10.3)
# ---------------------------------------------------------------------------

class _HarnessRun:
    """One harness review (or Continue turn): process output, tool calls, watchdog and results."""

    def __init__(self, ctx: RunContext, harness_id: str, settings: Dict[str, Any], recorder: _RunRecorder,
                 stop_event: threading.Event, request: Optional[Request], wall_clock_s: Optional[float] = None):
        self.ctx = ctx
        self.harness_id = harness_id
        self.settings = settings
        self.recorder = recorder
        self.stop_event = stop_event
        self.request = request
        self.watchdog = HarnessWatchdog(watchdog_limits(settings, harness_id, wall_clock_s))
        self.watchdog_reason: Optional[str] = None
        self.workspace = storage.workspace_dir
        self.endpoint_active = False
        self.mcp_cfg_path: Optional[Path] = None
        self.prompt = ""
        self.output = ""
        self.thinking = ""
        self.raw = ""
        self.tool_calls: List[Dict[str, Any]] = []
        self.usage = {"prompt_tokens": 0, "completion_tokens": 0}
        self.returncode = 0
        self.session_id: Optional[str] = None
        self.started = time.time()
        self.notes = list(ctx.notes)
        self.funnel: Optional[Dict[str, Any]] = None
        self.queue: List[Dict[str, Any]] = []
        self.held: List[Dict[str, Any]] = []
        self.letter_md = ""
        self.saved = False
        self.turns = 0
        self.required_searches = 0
        self.turn_output_start = 0                             # where the current turn's text starts in `output`
        self.earlier_stdout_issues: List[Dict[str, Any]] = []  # from the answer text of earlier turns

    @property
    def marker(self) -> Path:
        return self.workspace / "outputs" / "ai_logs" / ".active_review_session"


async def _disconnected(request: Optional[Request]) -> bool:
    return await request.is_disconnected() if request is not None else False


def _bridge_directive_text(native: bool = False) -> str:
    if native:
        return (
            "--- MARGIN MCP BRIDGE ACTIVE (SEARCH & RECORDING) ---\n"
            "The `margin-nsfw-bridge` MCP server is active in your session with its search and recording tools: "
            "`margin_get_manifests`, `margin_search`, `margin_record_review_issues` and `margin_record_review_summary`.\n"
            "Read story files with your own file tools.\n"
            "-----------------------------------------------------\n\n"
        )
    return (
        "--- MARGIN MCP BRIDGE ACTIVE ---\n"
        "The `margin-nsfw-bridge` MCP server is active in your session.\n"
        "Use its tools for privacy-preserving story chapter inspection and structured JSON fact extraction.\n"
        "---------------------------------\n\n"
    )


def _directive_context(ctx: RunContext, settings: Dict[str, Any], workspace: Path,
                       endpoint_active: bool = False) -> Dict[str, Any]:
    """The render context `harness_directive` expects (same header as Preview prompt shows)."""
    from api.services.review_templates import classify_workspace_folders, folder_roles_summary
    roles = classify_workspace_folders(workspace, set(settings.get("ignored_ref_files") or []))
    return {
        "tpl": ctx.tpl, "values": ctx.values, "settings": settings, "tier": ctx.tier, "text": ctx.text,
        "scope_label": ctx.scope_label, "focus_sections": ctx.focus_sections, "show": ctx.show,
        "min_severity": ctx.min_severity, "facts": ctx.facts, "roles_summary": folder_roles_summary(roles),
        "scope_note": scope_note(ctx.tpl, ctx.focus_sections, ctx.out_of_scope),
        "settled": settled_note(ctx, is_private=harness_private_text(endpoint_active)),
    }


def _harness_prompt(st: _HarnessRun) -> str:
    """Bridge note, run header (target, caps, computed facts), the review request, then the directive."""
    ctx = st.ctx
    system_prompt = _load_writing_prompt("harness-review.md").strip()
    native = st.mcp_cfg_path is not None and not st.endpoint_active
    if not st.endpoint_active:
        system_prompt = _suppress_nsfw_endpoint_directions(system_prompt, native_bridge=native)
    request_text = ctx.request_text if st.endpoint_active else _findings_only(ctx.request_text)
    workspace = str(st.workspace.resolve())
    ws_index = _workspace_index_line()
    searches = review_search_check.requirement(ctx.target, st.required_searches) if st.required_searches else ""
    letter = (f"LETTER: record it once, at most {SUMMARY_WORD_LIMIT:,} words; Margin fills word counts, "
              "repetition tallies and the top revisions.\n") if ctx.is_letter else ""
    header = (
        "--- MARGIN EDITORIAL REVIEW DIRECTIVE ---\n"
        f"TARGET CHAPTER: {ctx.target}\n"
        f"WORKSPACE ROOT: {workspace}\n"
        + (f"{ws_index}\n\n" if ws_index else "\n")
        + harness_directive(_directive_context(ctx, st.settings, st.workspace, st.endpoint_active))
        + letter
        + searches
        + f"\nUSER REVIEW REQUEST:\n{request_text}\n\n"
        f"MAXIMUM ISSUES TO RETURN: {ctx.found_cap}\n"
        "-----------------------------------------\n\n"
    )
    bridge_note = _bridge_directive_text(native) if (st.endpoint_active or native) else ""
    return f"{bridge_note}{header}{system_prompt}"


def _setup_bridge(st: _HarnessRun) -> None:
    """Attach the MCP bridge to every harness review. Without an endpoint it offers only the tools
    that never call a model (scene search, manifests, recording), so findings are still recorded
    as they are found and capped."""
    st.endpoint_active = is_endpoint_configured()
    try:
        st.mcp_cfg_path = create_ephemeral_mcp_config(st.ctx.run_id, harness_id=st.harness_id,
                                                      native=not st.endpoint_active)
    except OSError as e:
        print(f"[Review] Could not attach the MCP bridge: {type(e).__name__}")
        st.mcp_cfg_path = None
    st.watchdog.bridge = st.mcp_cfg_path is not None
    st.required_searches = _required_searches(st)


def _required_searches(st: _HarnessRun) -> int:
    """Scene searches this review must run: none without the bridge or without an earlier chapter."""
    minimum = st.ctx.tpl.scene_searches
    if minimum <= 0 or st.mcp_cfg_path is None:
        return 0
    blocked = _ignored_refs()
    earlier = review_search_check.has_earlier_chapters(st.workspace, st.ctx.target, lambda rel: file_blocked(rel, blocked))
    return minimum if earlier else 0


def _write_markers(st: _HarnessRun, keep_issues: bool) -> None:
    """Session markers the MCP bridge reads, and the run's caps in its session file (design 9.5)."""
    run_id = st.ctx.run_id
    try:
        st.marker.parent.mkdir(parents=True, exist_ok=True)
        st.marker.write_text(run_id, encoding="utf-8")
    except OSError as e:
        print(f"[Review] Could not write the review session marker: {e}")
    write_shared_session_marker(run_id, st.workspace.resolve())
    try:
        init_review_session(st.workspace, run_id, cap=st.ctx.found_cap, show=st.ctx.show,
                            summary_words=SUMMARY_WORD_LIMIT, keep_issues=keep_issues, review_limits=review_limits(st.ctx))
        if not keep_issues:
            review_search_check.clear_searches(st.workspace, run_id)
    except OSError as e:
        print(f"[Review] Could not prepare the review session file: {e}")


def _clear_markers(st: _HarnessRun) -> None:
    if st.mcp_cfg_path:
        cleanup_ephemeral_mcp_config(st.mcp_cfg_path)
    try:
        if st.marker.exists() and st.marker.read_text(encoding="utf-8").strip() == st.ctx.run_id:
            st.marker.unlink(missing_ok=True)
    except OSError:
        pass
    clear_shared_session_marker(st.ctx.run_id)


def _tool_event(qval: Dict[str, Any]) -> Dict[str, str]:
    return _sse({
        "status": "tool_call", "tool": qval["tool"], "detail": qval.get("detail", ""),
        "action": qval.get("action", ""), "summary": qval.get("action") or qval.get("detail", ""),
        "state": qval.get("state", "done"), "duration_s": qval.get("duration_s"), "error": qval.get("error"),
        "result": qval.get("result"), "parameters": qval.get("parameters"), "start_time": qval.get("start_time"),
        "end_time": qval.get("end_time"), "path": qval.get("path"), "timestamp": qval.get("timestamp"),
    })


def _harness_line_events(st: _HarnessRun, stream: str, line: str, state: dict) -> List[Dict[str, str]]:
    out = []
    for qtype, qval in _parse_harness_line(stream, line, state):
        if qtype == "chunk":
            st.output += qval
            st.watchdog.on_output(qval)
            out.append(_sse({"status": "chunk", "chunk": qval}))
        elif qtype == "thinking":
            st.thinking += qval
            st.watchdog.on_thinking(qval)
            out.append(_sse({"status": "thinking_chunk", "chunk": qval}))
        elif qtype == "tool":
            _record_tool_call(st.tool_calls, qval)
            st.watchdog.on_tool(qval)
            out.append(_tool_event(qval))
        elif qtype == "session":
            # First id wins: every event in one run belongs to the same conversation
            if st.session_id is None:
                st.session_id = str(qval)
                st.recorder.update(harness_session_id=st.session_id)
        elif qtype == "usage":
            st.usage["prompt_tokens"] += qval.get("prompt_tokens", 0)
            st.usage["completion_tokens"] += qval.get("completion_tokens", 0)
        elif qtype == "error_text":
            st.output += ("\n" if st.output else "") + qval
            out.append(_sse({"status": "chunk", "chunk": "\n" + qval}))
    return out


def _start_harness_task(st: _HarnessRun, argv, hqueue: asyncio.Queue) -> None:
    extra_env = {
        "MARGIN_SESSION_ID": st.ctx.run_id,
        "MARGIN_WORKSPACE_DIR": str(st.workspace.resolve()),
        **harness_mcp_env(st.harness_id, str(st.mcp_cfg_path) if st.mcp_cfg_path else None),
    }
    task = asyncio.get_running_loop().create_task(
        run_harness(argv, str(st.workspace.resolve()), st.stop_event, hqueue, extra_env=extra_env))

    def on_done(t):
        if t.cancelled():
            hqueue.put_nowait(("error", asyncio.CancelledError()))
        elif t.exception():
            hqueue.put_nowait(("error", t.exception()))
    task.add_done_callback(on_done)


def _watchdog_check(st: _HarnessRun, last_poll: float, interval: float) -> Tuple[Optional[str], float]:
    now = time.monotonic()
    if now - last_poll >= interval:
        last_poll = now
        st.watchdog.on_recorded(session_issue_count(st.workspace, st.ctx.run_id))
    return st.watchdog.check(), last_poll


async def _stream_harness(st: _HarnessRun, argv):
    """Run the CLI, relaying its events, until it exits, the author stops it or a watchdog trips."""
    hqueue: asyncio.Queue = asyncio.Queue()
    _start_harness_task(st, argv, hqueue)
    stream = HARNESS_DESCRIPTORS[st.harness_id].get("stream")
    state: dict = {}
    line_buf, last_poll = "", 0.0
    interval = st.watchdog.limits.poll_interval()
    while True:
        if st.stop_event.is_set() or await _disconnected(st.request):
            st.stop_event.set()
            break
        reason, last_poll = _watchdog_check(st, last_poll, interval)
        if reason:
            st.watchdog_reason = reason
            st.stop_event.set()
            yield _sse({"status": "watchdog", "reason": reason, "recorded": st.watchdog.recorded})
            break
        try:
            msg_type, val = await asyncio.wait_for(hqueue.get(), timeout=interval)
        except asyncio.TimeoutError:
            continue
        if msg_type == "chunk":
            st.raw += val
            if not stream:
                text = _strip_ansi(val)
                st.output += text
                st.watchdog.on_output(text)
                yield _sse({"status": "chunk", "chunk": text})
                continue
            line_buf += val
            *complete, line_buf = line_buf.split("\n")
            for line in complete:
                for event in _harness_line_events(st, stream, line, state):
                    yield event
        elif msg_type in ("done", "exit"):
            st.returncode = val if isinstance(val, int) else 0
            break
        elif msg_type == "error":
            raise val
    if line_buf and stream:
        for event in _harness_line_events(st, stream, line_buf, state):
            yield event


def _raise_on_exit_code(st: _HarnessRun) -> None:
    if st.returncode == 0 or st.stop_event.is_set():
        return
    printed_text = st.output[st.turn_output_start:].strip()
    if printed_text:
        tail = "\n".join(printed_text.splitlines()[-5:]).strip()
    else:
        # A CLI that fails at startup says why on its first lines
        printed = _strip_ansi(st.raw).strip().splitlines()
        tail = "\n".join(printed[:5]).strip()[:800] or "no output captured"
    name = HARNESS_DESCRIPTORS.get(st.harness_id, {}).get("name", st.harness_id)
    raise RuntimeError(f"{name} exited with code {st.returncode}. Last output:\n{tail}")


def _recorded_findings(st: _HarnessRun) -> List[Dict[str, Any]]:
    """Findings recorded through the bridge (unsanitized) plus any valid stdout fallback issues."""
    ctx = st.ctx
    try:
        recorded = read_session_issues(st.workspace, ctx.run_id, st.started)
    except OSError as e:
        print(f"[Review] Failed reading local session issues file: {e}")
        recorded = []
    stdout_issues = st.earlier_stdout_issues + parse_review_issues(st.output[st.turn_output_start:], ctx.found_cap)
    found = harness_issues(recorded + stdout_issues, ctx.target, resolve_file_with_path, ctx.tpl,
                           ctx.focus_sections, limit=ctx.found_cap)
    return found if st.endpoint_active else [without_replacement(i) for i in found]


def _findings_for(chapter: NumberedChapter, issues: List[Dict[str, Any]]) -> List[Tuple[Dict[str, Any], TriageFinding]]:
    """Presented span issues as compose findings (located again in the saved chapter)."""
    pairs = []
    for n, issue in enumerate(issues, start=1):
        anchor = (issue.get("anchors") or [{}])[0]
        span = locate_refine_target(chapter.text, anchor.get("exact_quote") or "", anchor.get("prefix") or "",
                                    anchor.get("suffix") or "")
        sentence = next((s for s in reversed(chapter.sentences) if span and s.start <= span[0]), None)
        if span is None or sentence is None:
            continue
        pairs.append((issue, TriageFinding(
            ref=f"F{n}", sid=sentence.sid, category=str(issue.get("category") or "style"),
            quote=chapter.text[span[0]:span[1]], note=str(issue.get("diagnosis") or ""), start=span[0], end=span[1],
            severity=str(issue.get("severity") or "minor"),
        )))
    return pairs


async def _bridge_suggestions(st: _HarnessRun, pairs, sink):
    """Bridge active: wording goes through the endpoint, as review revisions do (design 8.5)."""
    try:
        client = resolve_simple_assist_client()
    except HTTPException as e:
        st.notes.append(f"Suggestions were not written: {e.detail}")
        return
    est = _EndpointRun(st.ctx, client, st.settings, st.recorder, st.stop_event, st.request)
    est.chapter, est.compose_sys = number_sentences(st.ctx.target, st.ctx.full_text), _load_writing_prompt("review-compose.md")
    _template_context(est)
    async for event in _with_endpoint_turn(st.settings, st.stop_event, st.request, _compose_stage(est, pairs, sink)):
        yield event


def _suggestion_bridge(harness_id: str, run_id: str, name: Optional[str] = None) -> Optional[Path]:
    """The bridge for suggestion turns: the same tools, with those that record or change issues refusing."""
    try:
        return create_ephemeral_mcp_config(run_id, harness_id=harness_id, native=True, read_only=True, name=name)
    except OSError as e:
        print(f"[Review] Could not attach the MCP bridge: {type(e).__name__}")
        return None


def _suggestion_writer(run_id: str, harness_id: str, review_session: Optional[str], stop: threading.Event,
                       cfg: Optional[Path]) -> SuggestionWriter:
    def call(prompt: str, result: CallResult, session: Optional[str], fork: bool) -> None:
        _run_harness_call(harness_id, "", prompt, result, timeout_s=HARNESS_SUGGESTIONS_TIMEOUT_S,
                          resume_id=session, fork=fork, stop_event=stop,
                          mcp_config_path=str(cfg) if cfg else None, bridge_session=run_id)

    return SuggestionWriter(run_id, harness_id, call, stop, storage, bridge=cfg is not None, review_session=review_session)


def _log_suggestion(run_id: str, harness_id: str, out: Outcome) -> Optional[Dict[str, Any]]:
    """One telemetry entry per suggestion, with every attempt it took."""
    results = [r for _, r in out.calls]
    if not results:
        return None
    issue = out.issue or {}
    tokens = [_usage_tokens(r, "", prompt) for prompt, r in out.calls]
    prompt_tokens, completion_tokens = sum(t[0] for t in tokens), sum(t[1] for t in tokens)
    answers = "\n\n".join(r.content for r in results if r.content)
    try:
        entry = _log_simple_assist(
            mode="review_suggest", session_id=run_id, run_id=run_id, issue_id=out.issue_id, stage="suggest",
            system_prompt="", user_prompt="\n\n--- RETRY ---\n".join(prompt for prompt, _ in out.calls),
            response=answers if out.written else f"No suggestion written: {out.reason}\n\n{answers}",
            instruction="Write a suggestion", selected_text=issue.get("exact_quote") or None,
            duration_s=round(sum(r.duration for r in results), 2),
            thinking_output="\n\n".join(r.thinking for r in results if r.thinking) or None,
            model_used=_harness_model_label(storage.get_settings(), harness_id),
            prompt_tokens=prompt_tokens, completion_tokens=completion_tokens,
            total_tokens=prompt_tokens + completion_tokens, success=out.written,
        )
    except Exception as e:  # telemetry is best-effort
        print(f"[Review] Failed to log a suggestion: {type(e).__name__}")
        return None
    return entry if isinstance(entry, dict) else None


def _record_suggestion(recorder: _RunRecorder, harness_id: str, out: Outcome) -> None:
    for n, (prompt, result) in enumerate(out.calls):
        recorder.add_call("suggest", result, "", prompt, retried=n > 0)
    entry = _log_suggestion(recorder.run_id, harness_id, out)
    if entry and entry.get("id") is not None:
        recorder.log_ids.append(str(entry["id"]))


def _unwritten_note(outcomes: List[Outcome], total: int, stopped: bool, gave_up: str) -> str:
    left = total - sum(1 for o in outcomes if o.written or not o.reason)
    if left <= 0:
        return ""
    why = "the review was stopped" if stopped else gave_up.rstrip(".") if gave_up else "the issue says why"
    return (f"{left} of {total} suggestions {'was' if left == 1 else 'were'} not written ({why}); "
            "Write suggestion on an issue tries again.")


async def _written_suggestions(st: _HarnessRun, issue_ids: List[str]):
    """One prompt per finding, several at a time. The findings are saved and shown before this starts."""
    yield _sse({"status": "suggestions", "issue_ids": issue_ids})  # first: a stream closed here leaves no file behind
    # The same file, so a resumed conversation finds the bridge it had; the last worker removes it
    cfg = _suggestion_bridge(st.harness_id, st.ctx.run_id)
    if cfg:
        st.mcp_cfg_path = None
    writer = _suggestion_writer(st.ctx.run_id, st.harness_id, st.session_id, st.stop_event, cfg)
    pool = SuggestionPool(writer, issue_ids, on_finished=lambda: cleanup_ephemeral_mcp_config(cfg))
    outcomes: List[Outcome] = []
    async for out in pool.run(lambda: _disconnected(st.request)):
        outcomes.append(out)
        _record_suggestion(st.recorder, st.harness_id, out)
        if out.issue:
            st.queue = [out.issue if q["id"] == out.issue_id else q for q in st.queue]
        yield _sse({"status": "suggestion", "issue_id": out.issue_id, "issue": out.issue})
    note = _unwritten_note(outcomes, len(issue_ids), st.stop_event.is_set(), pool.gave_up)
    if note:
        st.notes.append(note)


def _wants_suggestion(st: _HarnessRun, issue: Dict[str, Any]) -> bool:
    return st.ctx.writes_suggestions and is_composable(issue)


async def _harness_suggestions(st: _HarnessRun, presented: List[Dict[str, Any]], sink):
    """Depth Full with an endpoint: write suggestions for presented findings recorded without one (design 9.2 step 3)."""
    if not st.ctx.writes_suggestions or st.stop_event.is_set():
        return
    pairs = _findings_for(number_sentences(st.ctx.target, st.ctx.full_text), [i for i in presented if is_composable(i)])
    if pairs:
        async for event in _bridge_suggestions(st, pairs, sink):
            yield event


def _harness_letter(st: _HarnessRun, presented: List[Dict[str, Any]]) -> str:
    """The harness's letter (from margin_record_review_summary, or its text without the bridge)
    with Margin's own sections written by code."""
    ctx = st.ctx
    sections = letter_sections(ctx.tpl, ctx.focus_sections)
    markdown = read_session_summary(st.workspace, ctx.run_id)
    if not markdown and not st.endpoint_active:
        fence = st.output.find("```")
        narrative = (st.output[:fence] if fence != -1 else st.output).strip()
        if narrative:
            if word_count(narrative) > SUMMARY_WORD_LIMIT:
                narrative = " ".join(narrative.split()[:SUMMARY_WORD_LIMIT]).rstrip() + "…"
            markdown = narrative
    if not markdown:
        return assemble_letter(sections, {}, ctx.metrics, presented)
    return fill_margin_sections(markdown, sections, ctx.metrics, presented)


async def _harness_results(st: _HarnessRun, mechanical: List[Dict[str, Any]]):
    """Recorded + mechanical findings → rank → presented/held; suggestions; letter."""
    ctx = st.ctx
    ranked = _rank(ctx, st.recorder, _recorded_findings(st) + mechanical)
    st.funnel = ranked.funnel
    _add_set_aside_note(st.notes, ranked.funnel)
    yield _sse({"status": "funnel", "funnel": ranked.funnel})
    present = _bridge_presented if st.endpoint_active else _saved_presented
    async for event in present(st, ranked):
        yield event


def _held_event(st: _HarnessRun, held: List[Dict[str, Any]]) -> Dict[str, str]:
    st.held = [finalize_issue(i, st.ctx, "held") for i in held]
    return _sse({"status": "held", "held": st.held})


def _letter_event(st: _HarnessRun) -> Dict[str, str]:
    st.letter_md = _harness_letter(st, _sorted_queue(st.queue))
    return _sse({"status": "letter", "markdown": st.letter_md})


async def _bridge_presented(st: _HarnessRun, ranked):
    """Endpoint active: a finding is shown once the endpoint has written its suggestion."""
    ctx, sink = st.ctx, _harness_sink(st)
    ready = [i for i in ranked.presented if not (ctx.writes_suggestions and is_composable(i))]
    if ready:
        yield _sse({"status": "issues", "issues": [sink(i) for i in ready]})
    if ranked.held:
        yield _held_event(st, ranked.held)
    pending = [i for i in ranked.presented if i not in ready]
    async for event in _harness_suggestions(st, pending, sink):
        yield event
    sent = {i["id"] for i in st.queue}
    unsent = [i for i in pending if i["id"] not in sent]
    if unsent:
        # Findings still without a suggestion stay in the queue; Regenerate writes one on demand
        yield _sse({"status": "issues", "issues": [sink(i) for i in unsent]})
    if ctx.is_letter:
        yield _letter_event(st)


async def _saved_presented(st: _HarnessRun, ranked):
    """No endpoint: everything is shown and saved first, then the suggestions fill in."""
    sink = _harness_sink(st)
    if ranked.presented:
        yield _sse({"status": "issues", "issues": [sink(i) for i in ranked.presented]})
    if ranked.held:
        yield _held_event(st, ranked.held)
    if st.ctx.is_letter:
        yield _letter_event(st)
    _save_results(st)
    waiting = [i["id"] for i in _sorted_queue(st.queue) if _wants_suggestion(st, i)]
    if waiting and st.recorder.ok and not st.stop_event.is_set():
        async for event in _written_suggestions(st, waiting):
            yield event


def _save_results(st: _HarnessRun) -> None:
    """Save the queue once. From then on the author and the suggestion workers change issues on disk,
    and writing the whole list again would undo that."""
    if st.saved:
        return
    st.saved = True
    st.recorder.save(_sorted_queue(st.queue), st.held)
    st.recorder.summary(st.letter_md)


def _harness_sink(st: _HarnessRun):
    def sink(issue: Dict[str, Any]) -> Dict[str, Any]:
        final = finalize_issue(issue, st.ctx, "queue")
        st.queue = [q for q in st.queue if q["id"] != final["id"]] + [final]
        return final
    return sink


def _finalize_tool_calls(tool_calls: List[Dict[str, Any]], error: Optional[str] = None) -> None:
    """Close tool calls left running: done after a normal end, error after a failure."""
    for tc in tool_calls:
        if tc.get("state") != "running":
            continue
        tc["state"] = "error" if error else "done"
        if error and not tc.get("error"):
            tc["error"] = error
        if not tc.get("end_time"):
            tc["end_time"] = datetime.utcnow().isoformat()
        if tc.get("duration_s") is None and tc.get("start_time"):
            try:
                tc["duration_s"] = round(max(0.1, datetime.fromisoformat(tc["end_time"]).timestamp()
                                             - datetime.fromisoformat(tc["start_time"]).timestamp()), 1)
            except (TypeError, ValueError):
                tc["duration_s"] = 0.1


def _cached_entry_in_run(me: Dict[str, Any], session_id: str, started: float) -> bool:
    if not (me.get("cached") or me.get("status") == "cached"):
        return False
    if me.get("session_id") == session_id:
        return True
    if me.get("session_id") is None and me.get("timestamp"):
        try:
            return datetime.fromisoformat(str(me["timestamp"]).replace("Z", "+00:00")).timestamp() >= started - 2.0
        except ValueError:
            return False
    return False


def _mark_cached(tool_calls: List[Dict[str, Any]], me: Dict[str, Any]) -> None:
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


def _enrich_cached_tool_calls(st: _HarnessRun) -> None:
    """Mark tool calls the bridge answered from its cache (mcp_sanitizations.json)."""
    log_file = st.workspace / "outputs" / "ai_logs" / "mcp_sanitizations.json"
    try:
        entries = json.loads(log_file.read_text(encoding="utf-8")) if log_file.exists() else []
    except (OSError, ValueError):
        return
    for me in entries if isinstance(entries, list) else []:
        if isinstance(me, dict) and _cached_entry_in_run(me, st.ctx.run_id, st.started):
            _mark_cached(st.tool_calls, me)


def _activity_trace(tool_calls: List[Dict[str, Any]]) -> str:
    lines = []
    for idx, tc in enumerate(tool_calls, start=1):
        dur = f" [{tc['duration_s']}s]" if tc.get("duration_s") is not None else ""
        cached = " ⚡ [CACHED]" if tc.get("cached") or tc.get("status") == "cached" else ""
        state = f" ({tc['state'].upper()})" if tc.get("state") and tc["state"] != "done" else ""
        action = f" — {tc['action']}" if tc.get("action") else ""
        detail = f": {tc['detail']}" if tc.get("detail") else ""
        err = f" (Error: {tc['error']})" if tc.get("error") else ""
        when = ""
        if tc.get("start_time") and tc.get("end_time") and len(tc["start_time"]) >= 19 and len(tc["end_time"]) >= 19:
            when = f" @ {tc['start_time'][11:19]} → {tc['end_time'][11:19]}"
        elif tc.get("timestamp") and len(tc["timestamp"]) >= 19:
            when = f" @ {tc['timestamp'][11:19]}"
        lines.append(f"{idx}. **{tc['tool']}**{detail}{action}{dur}{cached}{when}{state}{err}")
    return "\n".join(lines)


def _effective_thinking(st: _HarnessRun) -> Optional[str]:
    if st.thinking:
        return st.thinking
    fence = st.output.find("```")
    pre_fence = st.output[:fence].strip() if fence != -1 else st.output.strip()
    trace = _activity_trace(st.tool_calls)
    if trace:
        text = f"### Autonomous Investigation Trace ({len(st.tool_calls)} operations)\n\n{trace}"
        return text + (f"\n\n---\n\n### Narrative Editorial Observations\n\n{pre_fence}" if pre_fence else "")
    return pre_fence or None


def _log_harness_run(st: _HarnessRun, success: bool, response: str, instruction: str) -> Tuple[Optional[str], Optional[Dict[str, Any]]]:
    if not st.usage["prompt_tokens"] and st.prompt:
        st.usage["prompt_tokens"] = max(1, len(st.prompt) // 4)
    if not st.usage["completion_tokens"] and st.output:
        st.usage["completion_tokens"] = max(1, len(st.output) // 4)
    desc = HARNESS_DESCRIPTORS.get(st.harness_id, {})
    window = desc.get("context_window", 1048576)
    guard = st.watchdog.guard_info() if st.watchdog_reason else st.recorder.guard_summary()
    try:
        entry = _log_simple_assist(
            mode="review_harness", session_id=st.ctx.run_id, system_prompt=st.prompt, user_prompt=instruction,
            response=response, instruction=instruction, duration_s=round(time.time() - st.started, 2),
            thinking_output=(_effective_thinking(st) if success else st.thinking) or None,
            tool_calls=st.tool_calls or None, model_used=f"{st.harness_id}:{desc.get('name', st.harness_id)}",
            prompt_tokens=st.usage["prompt_tokens"], completion_tokens=st.usage["completion_tokens"],
            total_tokens=st.usage["prompt_tokens"] + st.usage["completion_tokens"], success=success,
            context_window=window, run_id=st.ctx.run_id, stage="harness", tier=st.ctx.tier,
            budget={"window": window}, template=st.ctx.template_ref, guard=guard, funnel=st.funnel,
        )
    except Exception as log_err:
        print(f"[Review] Failed to save telemetry log: {log_err}")
        return None, None
    if not isinstance(entry, dict):
        return None, None
    return (str(entry["id"]) if entry.get("id") is not None else None), entry


def _record_harness_stage(st: _HarnessRun) -> None:
    trips = []
    if st.watchdog_reason:
        trips.append({"reason": st.watchdog_reason, "retried": False, "salvaged": st.watchdog.recorded > 0})
    st.recorder.stages["harness"] = {
        "stage": "harness", "calls": max(1, st.turns), "prompt_tokens": st.usage["prompt_tokens"],
        "completion_tokens": st.usage["completion_tokens"], "duration_s": round(time.time() - st.started, 3),
        "guard_trips": trips,
    }


def _watchdog_note(st: _HarnessRun) -> None:
    if st.watchdog_reason:
        n = st.watchdog.recorded
        st.notes.append(f"Stopped by a watchdog: {st.watchdog_reason}; {n} finding{'' if n == 1 else 's'} recorded. "
                        "Continue resumes the session.")


async def _run_harness_turn(st: _HarnessRun, prompt: str, resume_id: Optional[str], keep_issues: bool):
    """Markers, argv and the watched event stream of one harness turn."""
    st.prompt = prompt
    st.turns += 1
    _write_markers(st, keep_issues)
    argv = _resolve_harness_argv(harness_id=st.harness_id, prompt=prompt, cwd=str(st.workspace.resolve()),
                                 mode="review", resume_id=resume_id,
                                 mcp_config_path=str(st.mcp_cfg_path) if st.mcp_cfg_path else None)
    yield _sse({"status": "planning", "harness": st.harness_id})
    async for event in _stream_harness(st, argv):
        yield event
    _raise_on_exit_code(st)
    _watchdog_note(st)


async def _scene_search_check(st: _HarnessRun):
    """Continuity reviews: ask the session once more when it skipped the scene searches it needs.
    What the first turn found is kept whatever happens here."""
    needed = st.required_searches
    done = review_search_check.searches_run(st.workspace, st.ctx.run_id)
    if len(done) >= needed:
        return
    room = session_issue_count(st.workspace, st.ctx.run_id) < st.ctx.found_cap
    if st.session_id and room and not st.stop_event.is_set():
        yield _sse({"status": "progress", "message": "Checking details against earlier chapters..."})
        async for event in _search_follow_up(st, review_search_check.follow_up_prompt(st.ctx.target, done, needed)):
            yield event
        done = review_search_check.searches_run(st.workspace, st.ctx.run_id)
    if len(done) < needed:
        st.notes.append(review_search_check.shortfall_note(len(done), needed))


async def _search_follow_up(st: _HarnessRun, prompt: str):
    first_prompt = st.prompt
    st.earlier_stdout_issues = parse_review_issues(st.output, st.ctx.found_cap)
    st.turn_output_start = len(st.output)
    st.raw = ""
    st.watchdog = HarnessWatchdog(watchdog_limits(st.settings, st.harness_id))
    try:
        async for event in _run_harness_turn(st, prompt, st.session_id, keep_issues=True):
            yield event
    except (RuntimeError, OSError, ValueError) as e:
        st.notes.append(f"The extra check against earlier chapters failed ({safe_error(e)}); the review's findings were kept.")
    finally:
        st.prompt = f"{first_prompt}\n\n--- FOLLOW-UP TURN: SCENE SEARCH ---\n{prompt}"


def _has_recorded_findings(st: _HarnessRun) -> bool:
    try:
        return bool(_recorded_findings(st))
    except (OSError, ValueError, KeyError, TypeError) as e:
        print(f"[Review] Could not read recorded findings: {type(e).__name__}: {e}")
        return False


async def _salvage_results(st: _HarnessRun, mechanical: List[Dict[str, Any]]):
    """After a harness failure, rank and present what the session already recorded (design 10.3)."""
    try:
        async for event in _harness_results(st, mechanical):
            yield event
    except Exception as e:  # salvage is best-effort: the run still ends with what was presented
        st.notes.append(f"Some recorded findings could not be presented ({safe_error(e)}).")


def _stopped_status(st: _HarnessRun) -> str:
    """`stopped` after a watchdog, a user Stop or a client disconnect; `complete` otherwise."""
    return "stopped" if st.watchdog_reason or st.stop_event.is_set() else "complete"


async def _harness_failure(st: _HarnessRun, e: Exception, mechanical: List[Dict[str, Any]], goal: str):
    """Salvage recorded findings (run `stopped` with a note) or fail the run when there are none."""
    msg = safe_error(e)
    salvaged = _has_recorded_findings(st)
    _finalize_tool_calls(st.tool_calls, error=msg)
    if salvaged:
        if not st.saved:
            async for event in _salvage_results(st, mechanical):
                yield event
        st.notes.append(f"The harness stopped with an error ({msg}); the findings it had recorded were kept. "
                        "Continue resumes the session.")
    _record_harness_stage(st)
    log_id, entry = _log_harness_run(st, False, st.output or f"Review failed: {msg}", goal)
    _save_results(st)
    if salvaged:
        st.recorder.finish("stopped", st.notes, st.funnel, log_id)
        yield _sse({"status": "complete", "total_issues": len(st.queue), "held": len(st.held), "log_id": log_id,
                    "log": entry if isinstance(entry, dict) else None, "run_id": st.ctx.run_id,
                    "harness_session_id": st.session_id, "notes": st.notes, "partial": True})
        return
    st.recorder.finish("failed", st.notes + [f"Failed: {msg}"], st.funnel, log_id)
    yield _sse({"status": "error", "detail": msg, "log_id": log_id,
                "log": entry if isinstance(entry, dict) else None, "run_id": st.ctx.run_id})


async def _harness_review(ctx: RunContext, harness_id: str, settings: Dict[str, Any], request: Request,
                          session_id: Optional[str]):
    stop_event = threading.Event()
    keys = _register_stop(stop_event, ctx.run_id, session_id)
    recorder = _RunRecorder(ctx)
    recorder.start()
    st = _HarnessRun(ctx, harness_id, settings, recorder, stop_event, request)
    mechanical: List[Dict[str, Any]] = []
    finished = False
    try:
        yield _run_event(ctx, st.notes)
        _setup_bridge(st)
        mechanical = _mechanical(ctx, recorder)
        async for event in _run_harness_turn(st, _harness_prompt(st), None, keep_issues=False):
            yield event
        async for event in _scene_search_check(st):
            yield event
        async for event in _harness_results(st, mechanical):
            yield event
        _finalize_tool_calls(st.tool_calls)
        _enrich_cached_tool_calls(st)
        _record_harness_stage(st)
        log_id, entry = _log_harness_run(st, True, st.output, ctx.goal)
        _save_results(st)
        finished = True
        recorder.finish(_stopped_status(st), st.notes, st.funnel, log_id)
        yield _sse({"status": "complete", "total_issues": len(st.queue), "held": len(st.held), "log_id": log_id,
                    "log": entry if isinstance(entry, dict) else None, "run_id": ctx.run_id,
                    "harness_session_id": st.session_id, "notes": st.notes})
    except Exception as e:
        finished = True
        async for event in _harness_failure(st, e, mechanical, ctx.goal):
            yield event
    finally:
        _unregister_stop(keys, stop_event)
        _clear_markers(st)
        if not finished:  # the client went away (cancelled stream): never leave the run `running`
            stop_event.set()  # ends suggestion workers that are still busy
            _save_results(st)
            recorder.finish("stopped", st.notes + ["Stopped: the stream closed before the review finished."],
                            st.funnel, None)


# ---------------------------------------------------------------------------
# POST /review
# ---------------------------------------------------------------------------

def _review_target(payload: ReviewRequest) -> Tuple[str, str, str, str]:
    """(target path, chapter text, text under review, scope label); HTTPException when unusable."""
    resolved = resolve_file_with_path(payload.active_file)
    target, full_text = resolved if resolved else (payload.active_file.replace("\\", "/").lstrip("/"), "")
    full_text = full_text.replace("\r\n", "\n").replace("\r", "\n")
    under_review, label = scoped_text(full_text, payload.scope)
    return target, full_text, under_review, label


def _prepare_run(payload: ReviewRequest, settings: Dict[str, Any], harness_id: Optional[str]) -> RunContext:
    target, full_text, under_review, label = _review_target(payload)
    try:
        return build_run_context(payload, settings=settings, workspace_dir=storage.workspace_dir, target=target,
                                 full_text=full_text, under_review=under_review, scope_label=label,
                                 harness=harness_id, run_id=choose_run_id(payload.session_id))
    except RunSetupError as e:
        raise HTTPException(status_code=e.status, detail=str(e))


@router.post("/review")
async def review_endpoint(payload: ReviewRequest, request: Request):
    """Editorial review run: the staged endpoint pipeline, or an autonomous harness with MCP tools.

    Every run creates a review run (`outputs/reviews/<run_id>/`), streams a `run` event first,
    finds about twice the Show count, ranks in code, writes suggestions only for presented
    findings (Full depth), holds the rest, and adds a letter for letter templates.
    """
    settings = storage.get_settings()
    if payload.harness and payload.harness != "none":
        if payload.harness not in HARNESS_DESCRIPTORS:
            raise HTTPException(status_code=400, detail=f"Unknown harness: {payload.harness}")
        ctx = _prepare_run(payload, settings, payload.harness)
        return EventSourceResponse(_harness_review(ctx, payload.harness, settings, request, payload.session_id))

    # Reject windows too small before opening the stream; chapter length is not checked here,
    # each stage sizes its calls to the window. Below 8K only a selection or scene can run.
    try:
        check_chapter_review_context(get_active_context_window(settings), settings.get("active_endpoint") or "active",
                                     payload.scope.kind)
    except ReviewContextError as e:
        raise HTTPException(status_code=400, detail=str(e))
    client = resolve_simple_assist_client()
    ctx = _prepare_run(payload, settings, None)
    return EventSourceResponse(_endpoint_review(ctx, client, settings, request, payload.session_id))


@router.post("/review/stop/{session_id}")
def stop_review_generation(session_id: str):
    """Signal stop_event for an active review (by run id or the client's session id)."""
    event = _active_stop_events.get(session_id)
    if event:
        event.set()
    return {"status": "ok"}


# ---------------------------------------------------------------------------
# Held findings and Continue (wave 2 of the runs API)
# ---------------------------------------------------------------------------

def _load_run(run_id: str) -> Dict[str, Any]:
    try:
        return review_runs.get_run(run_id)
    except review_runs.RunNotFound:
        raise HTTPException(status_code=404, detail="Review run or issue not found.")
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid run id.")


def _request_from_run(meta: Dict[str, Any]) -> ReviewRequest:
    scope = meta.get("scope") if isinstance(meta.get("scope"), dict) else {"kind": "chapter"}
    return ReviewRequest(
        active_file=meta.get("target") or "", template_id=meta.get("template_id"),
        author_focus=meta.get("author_focus") or "", scope=scope, show=meta.get("show") or None,
        min_severity=meta.get("min_severity"), depth=meta.get("depth"), harness=meta.get("harness"),
        prompt_override=meta.get("prompt_override") or None, focus_sections=meta.get("focus_sections") or [],
    )


def _context_for_run(meta: Dict[str, Any], settings: Dict[str, Any], harness_id: Optional[str]) -> RunContext:
    """The run's context rebuilt from run.json (HTTPException 400/404/409 when it cannot be)."""
    try:
        payload = _request_from_run(meta)
    except ValidationError:
        raise HTTPException(status_code=400, detail="The saved run settings are no longer valid.")
    target, full_text, under_review, label = _review_target(payload)
    try:
        ctx = build_run_context(payload, settings=settings, workspace_dir=storage.workspace_dir, target=target,
                                full_text=full_text, under_review=under_review, scope_label=label,
                                harness=harness_id, run_id=meta["run_id"])
    except RunSetupError as e:
        raise HTTPException(status_code=e.status, detail=str(e))
    ctx.notes = list(meta.get("notes") or [])
    return ctx


PROMOTE_QUOTE_MISSING = "the quoted text is no longer in the chapter as the review saw it."
PROMOTE_UNUSABLE = "the model did not return a usable one. Try Write suggestion on the issue."


@dataclass
class _PromoteResult:
    """The finding with its suggestion, or why there is none."""
    issue: Optional[Dict[str, Any]] = None
    reason: str = PROMOTE_UNUSABLE

    @property
    def note(self) -> Optional[str]:
        return None if has_suggestion(self.issue or {}) else f"No suggestion written: {self.reason}"


async def _promote_with_endpoint(ctx, client, settings, recorder, issue, request, out: _PromoteResult):
    """One compose call for the promoted finding, with the regular compose guards."""
    st = _EndpointRun(ctx, client, settings, recorder, threading.Event(), request)
    st.chapter = number_sentences(ctx.target, ctx.full_text)
    st.compose_sys = _load_writing_prompt("review-compose.md")
    st.queue = []
    _template_context(st)
    pairs = _findings_for(st.chapter, [issue])
    if not pairs:
        out.reason = PROMOTE_QUOTE_MISSING
        return
    async for event in _with_endpoint_turn(settings, st.stop_event, request, _compose_stage(st, pairs, _issue_sink(st))):
        if json.loads(event["data"]).get("status") != "issues":
            yield event
    out.issue = st.queue[0] if st.queue else None
    if st.compose_error:
        out.reason = f"the model call failed ({st.compose_error})."


def _write_one_suggestion(meta: Dict[str, Any], harness_id: str, issue_id: str) -> Outcome:
    """One suggestion outside a run: Promote and Write suggestion."""
    run_id = meta["run_id"]
    cfg = _suggestion_bridge(harness_id, run_id, name=f"{run_id}-{uuid.uuid4().hex[:8]}")
    session = meta.get("harness_session_id") if meta.get("harness") == harness_id else None
    try:
        return _suggestion_writer(run_id, harness_id, session, threading.Event(), cfg).write(issue_id)
    finally:
        cleanup_ephemeral_mcp_config(cfg)


async def _promote_with_harness(meta, harness_id, recorder, issue) -> _PromoteResult:
    out = await asyncio.to_thread(_write_one_suggestion, meta, harness_id, issue["id"])
    _record_suggestion(recorder, harness_id, out)
    return _PromoteResult(issue=out.issue, reason=out.reason or PROMOTE_UNUSABLE)


def _promote_harness_id(meta: Dict[str, Any]) -> Optional[str]:
    return meta.get("harness") if meta.get("harness") in HARNESS_DESCRIPTORS else None


async def _promote_stream(run: Dict[str, Any], issue: Dict[str, Any], settings: Dict[str, Any], request: Request,
                          ctx: RunContext):
    """Promote after validation (the context is built before the response starts); any failure inside
    the stream is an `error` event with a short message, never an empty stream."""
    try:
        async for event in _promote_events(run, issue, settings, request, ctx):
            yield event
    except Exception as e:
        yield _sse({"status": "error", "detail": safe_error(e), "run_id": ctx.run_id})


async def _promote_events(run: Dict[str, Any], issue: Dict[str, Any], settings: Dict[str, Any], request: Request,
                          ctx: RunContext):
    harness_id = _promote_harness_id(run["run"])
    use_harness = harness_id is not None and not is_endpoint_configured()
    recorder = _RunRecorder(ctx)
    recorder.ok = True
    written, note = None, None
    try:
        if is_composable(issue) and ctx.tpl.output != "letter":
            yield _sse({"status": "progress", "message": "Writing a suggestion for the promoted finding..."})
            if use_harness:
                out = await _promote_with_harness(run["run"], harness_id, recorder, issue)
            else:
                out = _PromoteResult()
                async for event in _promote_with_endpoint(ctx, resolve_simple_assist_client(), settings,
                                                          recorder, issue, request, out):
                    yield event
            written, note = out.issue, out.note
    except HTTPException as e:
        note = f"No suggestion written: {e.detail}"
    except Exception as e:
        note = f"No suggestion written: {safe_error(e)}"
    promoted = dict(written or issue, placement="queue")
    promoted.pop("held_reason", None)
    final = review_runs.normalize_issue(promoted, ctx.run_id, "queue")
    recorder.append([final], "queue")
    recorder.flush_stages()
    yield _sse({"status": "issues", "issues": [final]})
    yield _sse({"status": "complete", "run_id": ctx.run_id, "issue_id": final["id"],
                "written": has_suggestion(final), "note": note})


def _anchor_keys(issue: Dict[str, Any]) -> List[Tuple[Any, Any]]:
    """(file, quote) keys that identify an issue: its current anchor and its original source quote."""
    anchor = (issue.get("anchors") or [{}])[0]
    keys = [(anchor.get("file"), anchor.get("exact_quote"))]
    if issue.get("source_quote"):
        keys.append((anchor.get("file"), issue["source_quote"]))
    return keys


def _new_findings(run: Dict[str, Any], found: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Findings a Continue turn added, deduped on the stored issues' original (source) quotes as well as
    their current anchors, with ids that can't clash with the run's."""
    known = {key for i in run["issues"] + run["held"] for key in _anchor_keys(i)}
    tag = uuid.uuid4().hex[:4]
    fresh = []
    for issue in found:
        if any(key in known for key in _anchor_keys(issue)):
            continue
        fresh.append(dict(issue, id=f"cont_{tag}_{issue['id']}"))
    return fresh


async def _continue_results(st: _HarnessRun, run: Dict[str, Any]):
    ctx = st.ctx
    fresh = _new_findings(run, _recorded_findings(st))
    room = max(0, ctx.show - len(run["issues"]))
    ranked = _rank(ctx, st.recorder, fresh, show=room)
    st.funnel = ranked.funnel
    _add_set_aside_note(st.notes, ranked.funnel)
    yield _sse({"status": "funnel", "funnel": ranked.funnel})
    st.queue = [finalize_issue(i, ctx, "queue") for i in ranked.presented]
    st.held = [finalize_issue(i, ctx, "held") for i in ranked.held]
    if st.queue:
        yield _sse({"status": "issues", "issues": st.queue})
    if st.held:
        yield _sse({"status": "held", "held": st.held})
    st.recorder.append(st.queue, "queue")
    st.recorder.append(st.held, "held")
    st.saved = True
    if ctx.is_letter:
        all_presented = list(run.get("issues") or []) + st.queue
        letter = _harness_letter(st, all_presented)
        if letter:
            st.recorder.summary(letter)
            yield _sse({"status": "letter", "markdown": letter})
    waiting = [i["id"] for i in st.queue if _wants_suggestion(st, i)]
    if waiting and not st.endpoint_active and not st.stop_event.is_set():
        async for event in _written_suggestions(st, waiting):
            yield event


def _merge_funnels(old: Any, new: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Add a Continue turn's funnel counts to the run's stored funnel instead of replacing it."""
    if not isinstance(old, dict):
        return new
    if not new:
        return old
    merged = dict(old)
    for key, value in new.items():
        both = isinstance(value, (int, float)) and not isinstance(value, bool)
        prev = merged.get(key)
        merged[key] = prev + value if both and isinstance(prev, (int, float)) and not isinstance(prev, bool) else value
    return merged


async def _continue_stream(run: Dict[str, Any], settings: Dict[str, Any], request: Request, ctx: RunContext):
    """Resume the stored harness session with "Finish recording, then stop." under the watchdogs."""
    meta = run["run"]
    harness_id = meta["harness"]
    recorder = _RunRecorder(ctx)
    recorder.ok = True
    recorder.log_ids = [str(i) for i in (meta.get("log_ids") or [])]
    stop_event = threading.Event()
    keys = _register_stop(stop_event, ctx.run_id)
    st = _HarnessRun(ctx, harness_id, settings, recorder, stop_event, request, wall_clock_s=CONTINUE_WALL_CLOCK_S)
    st.session_id = meta.get("harness_session_id")
    finished = False
    try:
        recorder.update(status="running")
        yield _run_event(ctx, st.notes)
        _setup_bridge(st)
        async for event in _run_harness_turn(st, CONTINUE_PROMPT, st.session_id, keep_issues=True):
            yield event
        async for event in _continue_results(st, run):
            yield event
        _finalize_tool_calls(st.tool_calls)
        _record_harness_stage(st)
        log_id, entry = _log_harness_run(st, True, st.output, CONTINUE_PROMPT)
        finished = True
        final_status = _stopped_status(st)
        recorder.finish(final_status, st.notes, _merge_funnels(meta.get("funnel"), st.funnel), log_id)
        yield _sse({"status": "complete", "run_status": final_status, "total_issues": len(st.queue),
                    "held": len(st.held), "log_id": log_id,
                    "log": entry if isinstance(entry, dict) else None, "run_id": ctx.run_id, "notes": st.notes})
    except Exception as e:
        finished = True
        msg = safe_error(e)
        _finalize_tool_calls(st.tool_calls, error=msg)
        log_id, entry = _log_harness_run(st, False, st.output or f"Continue failed: {msg}", CONTINUE_PROMPT)
        recorder.finish("stopped", st.notes + [f"Continue failed: {msg}"],
                        _merge_funnels(meta.get("funnel"), st.funnel), log_id)
        yield _sse({"status": "error", "detail": msg, "log_id": log_id, "run_id": ctx.run_id})
    finally:
        _unregister_stop(keys, stop_event)
        _clear_markers(st)
        if not finished:  # the client went away: leave the run `stopped`, not `running`
            stop_event.set()
            recorder.finish("stopped", st.notes + ["Stopped: the stream closed before Continue finished."],
                            _merge_funnels(meta.get("funnel"), st.funnel), None)


@router.post("/review/runs/{run_id}/held/{issue_id}/promote")
async def promote_held_issue(run_id: str, issue_id: str, request: Request):
    """Move a held finding into the queue and write its suggestion (SSE: `issues`, then `complete`)."""
    run = _load_run(run_id)
    issue = next((i for i in run["held"] if i.get("id") == issue_id), None)
    if issue is None:
        raise HTTPException(status_code=404, detail="Held finding not found.")
    settings = storage.get_settings()
    harness_id = run["run"].get("harness")
    if not (harness_id in HARNESS_DESCRIPTORS and not is_endpoint_configured()):
        resolve_simple_assist_client()  # 400 before the stream when no endpoint is configured
    ctx = _context_for_run(run["run"], settings, _promote_harness_id(run["run"]))  # 400/404 before the stream
    return EventSourceResponse(_promote_stream(run, issue, settings, request, ctx))


@router.post("/review/runs/{run_id}/continue")
async def continue_review_run(run_id: str, request: Request):
    """Resume a stopped harness run's session: "Finish recording, then stop." (SSE)."""
    run = _load_run(run_id)
    meta = run["run"]
    if meta.get("harness") not in HARNESS_DESCRIPTORS or not meta.get("harness_session_id"):
        raise HTTPException(status_code=400, detail="Only a harness run with a saved harness session can be continued.")
    if run_id in _active_stop_events:
        raise HTTPException(status_code=409, detail="This run is still running.")
    settings = storage.get_settings()
    ctx = _context_for_run(meta, settings, meta["harness"])  # 400/404 before the stream
    return EventSourceResponse(_continue_stream(run, settings, request, ctx))


# A harness revision is one agent turn: slower than an endpoint call, so it gets longer
HARNESS_REVISION_TIMEOUT_S = 300.0
HARNESS_STOP_POLL_S = 0.25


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
                      timeout_s: float = HARNESS_REVISION_TIMEOUT_S, resume_id: Optional[str] = None,
                      mcp_config_path: Optional[str] = None, bridge_session: str = "", fork: bool = False,
                      stop_event: Optional[threading.Event] = None) -> None:
    """One harness turn for a single-shot task, with its reply, thinking and usage in `result`.

    Runs in chat mode (opencode's read-only plan agent), with file edits refused where the CLI can; `resume_id` continues that harness session, or
    with `fork` a copy of it. `stop_event` ends the call early (`result.tripped`). A resumed session that had the MCP bridge must
    get it again through `mcp_config_path`: Claude Code otherwise records its tools as removed, and
    the issue threads forked from that session then believe they cannot mark an issue resolved.
    Raises RuntimeError when the CLI exits non-zero, with what it printed.
    """
    workspace = str(storage.workspace_dir.resolve())
    argv = _resolve_harness_argv(harness_id, f"{system_prompt}\n\n{user_prompt}".strip(), workspace, mode="chat",
                                 resume_id=resume_id, mcp_config_path=mcp_config_path, fork=fork, read_only=True)
    extra_env = {
        "MARGIN_SESSION_ID": bridge_session, "MARGIN_WORKSPACE_DIR": workspace,
        **harness_mcp_env(harness_id, mcp_config_path),
    } if mcp_config_path else None
    stream = HARNESS_DESCRIPTORS[harness_id].get("stream")
    usage = {"prompt_tokens": 0, "completion_tokens": 0}
    started = time.time()

    def apply(events: list) -> None:
        for kind, val in events:
            if kind in ("chunk", "error_text"):
                result.content += val
            elif kind == "thinking":
                result.thinking += val
            elif kind == "session":
                result.session_id = result.session_id or str(val)
            elif kind == "usage":
                usage["prompt_tokens"] += val.get("prompt_tokens", 0)
                usage["completion_tokens"] += val.get("completion_tokens", 0)

    async def collect() -> Tuple[int, str]:
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()
        stop = threading.Event()
        task = loop.create_task(run_harness(argv, workspace, stop, queue, extra_env=extra_env))
        deadline = loop.time() + timeout_s
        raw, buf, state, returncode = "", "", {}, 0
        try:
            while True:
                if stop_event is not None and stop_event.is_set():
                    result.tripped = "stopped"
                    break
                left = deadline - loop.time()
                if left <= 0:
                    result.tripped = f"exceeded {int(timeout_s)}s"
                    break
                try:
                    kind, val = await asyncio.wait_for(queue.get(), timeout=min(left, HARNESS_STOP_POLL_S))
                except asyncio.TimeoutError:
                    if task.done() and queue.empty():
                        task.result()  # it ended without saying so: raise its error instead of waiting it out
                        break
                    continue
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
    if returncode != 0 and not result.tripped:
        printed = (result.content.strip() or _strip_ansi(raw).strip()).splitlines()
        name = HARNESS_DESCRIPTORS[harness_id].get("name", harness_id)
        raise RuntimeError(f"{name} exited with code {returncode}: " + ("\n".join(printed[-5:])[:800] or "no output"))


def _write_suggestion(run_id: str, issue_id: str, harness_id: str):
    """Write suggestion on a saved issue: the review's own suggestion prompt and checks."""
    run = _load_run(run_id)
    if all(i.get("id") != issue_id for i in run["issues"] + run["held"]):
        raise HTTPException(status_code=404, detail="Review run or issue not found.")
    out = _write_one_suggestion(run["run"], harness_id, issue_id)
    log = _log_suggestion(run_id, harness_id, out)
    log_id = str(log["id"]) if log and log.get("id") is not None else None
    if out.written:
        return {"issue": out.issue, "log_id": log_id, "log": log}
    detail = f"No suggestion written: {out.reason or 'the issue already has one, or was closed.'}"
    return JSONResponse(status_code=500, content={"detail": detail, "issue": out.issue, "log_id": log_id, "log": log})


@router.post("/review/runs/{run_id}/issues/{issue_id}/prioritize")
def prioritize_suggestion(run_id: str, issue_id: str):
    """The author opened an issue whose suggestion is still waiting its turn: write it next."""
    return {"moved": prioritize(run_id, issue_id)}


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
    first_suggestion = not payload.user_guidance.strip() and not payload.previous_replacement.strip()
    if use_harness and first_suggestion and payload.run_id and payload.issue_id:
        return _write_suggestion(payload.run_id, payload.issue_id, harness_id)
    if use_harness:
        context_window = _harness_context_window(settings, harness_id)
    else:
        context_window = get_active_context_window(settings)
        try:
            check_review_context(context_window, settings.get("active_endpoint") or "active")
        except ReviewContextError as e:
            raise HTTPException(status_code=400, detail=str(e))
        client = resolve_simple_assist_client()
    system_prompt = _load_writing_prompt("review-regenerate.md")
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
    context_text = "\n\n".join(f"{reference_file_header(p)}\n{t}" for p, t in context_files_list)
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
            error = f"Harness call failed: {safe_error(e)}"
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
                error = f"Model call failed: {safe_error(e)}"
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
