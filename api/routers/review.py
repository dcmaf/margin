import asyncio
import json
import time
import threading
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
)
from api.services.review_service import (
    passage_bounds,
    ReviewRequest,
    ReviewRegenerateRequest,
    build_review_planner_prompts,
    parse_review_plan,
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


@router.post("/review")
async def review_endpoint(payload: ReviewRequest, request: Request):
    """Editorial review pipeline.

    Stage 1 plans which chapters/context files to load. Stage 2 triages the active chapter
    (numbered sentences, one chunk at a time) into short finding lines. Stage 3 composes the
    diagnosis and replacement for a few findings per call. Each call has a small, bounded job,
    so reasoning models can't burn the whole budget echoing the chapter before answering.
    """
    settings = storage.get_settings()
    client = resolve_simple_assist_client()

    async def event_generator():
        stop_event = threading.Event()
        session_id = payload.session_id or f"rev_{int(time.time()*1000)}"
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

        def log_unfinished(response: str) -> Optional[str]:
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
                    system_prompt=f"{triage_sys}\n\n=== COMPOSE ===\n\n{compose_sys}" if triage_sys else "",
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
                    success=False,
                )
            except Exception as log_ex:
                print(f"Error logging review failure telemetry: {log_ex}")
                return None
            raw_id = log_entry.get("id") if isinstance(log_entry, dict) else None
            return str(raw_id) if raw_id is not None else None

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

            yield _sse({"status": "planning"})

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

            planner_dur = time.time() - start_planner_time
            planner_tokens = getattr(client, "last_usage", None)
            if not planner_thinking:
                planner_thinking = getattr(client, "last_thinking_output", "") or ""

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
            })

        except Exception as e:
            if stop_event.is_set():
                return  # logged as stopped below

            err_msg = str(e)
            if "readtimeout" in type(e).__name__.lower() or "of inactivity" in err_msg.lower():
                ep_label = getattr(client, "model", getattr(client, "last_model_used", "AI endpoint"))
                err_msg = f"Request to AI endpoint timed out after inactivity ({ep_label}). Please retry or check endpoint availability."

            calls.close_open(f"call failed: {err_msg}")
            log_id_val = log_unfinished(f"Failure: {err_msg}")
            yield _sse({"status": "error", "detail": err_msg, "log_id": log_id_val})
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
    """Signal stop_event for an active review session."""
    event = _active_stop_events.get(session_id)
    if event:
        event.set()
    return {"status": "ok"}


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

    raw_model_used = getattr(client, "last_model_used", None) or getattr(client, "model", None)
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
