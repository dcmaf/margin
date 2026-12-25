"""Runs the check of a new draft against its plan, and one repair of what is broken.

With an agent harness the check is a new conversation and the repair continues the drafter's, all
before the turn's changes are captured, so the author gets one change card. An endpoint only reports.
Whatever goes wrong here, the draft is kept and the reply says what wasn't checked.
"""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Callable, Dict, List, Optional, Sequence, Tuple

from fastapi import Request

from api.routers import assist
from api.services import plan_check, plan_draft, plan_threads, review_threads as threads
from api.services.agent_turn import TurnRun, sse
from api.services.assist_helpers import load_simple_prompt
from api.services.endpoint_queue import endpoint_key, endpoint_queue, queued_message, wait_for_turn
from api.services.error_text import safe_error
from api.services.file_storage import storage
from api.services.harness_privacy import IsPrivate, fail_closed
from api.services.harness_turn import HarnessTurnResult
from api.services.plan_docs import Plan
from api.services.review_pipeline import harness_private_text
from api.services.review_service import CHARS_PER_TOKEN, CallResult, stream_model_call
from api.services.writing_preferences import load_preferences, with_preferences

CHECK_WALL_CLOCK_S = 10 * 60.0
REPAIR_WALL_CLOCK_S = 15 * 60.0
RECHECK_WALL_CLOCK_S = 5 * 60.0
NO_PROGRESS_S = 5 * 60.0
ENDPOINT_TIMEOUT_S = 300.0

CHECKING = "Checking the draft against the plan..."
UNREADABLE = "the check's answer couldn't be read."
PUT_BACK = "it removed much of the chapter, so Margin put the draft back."


class CheckFailed(Exception):
    """The check gave no result; the message says why, for the author."""


@dataclass
class _Check:
    """What one check works with and what it found."""
    chapter: str
    plan: Plan
    plan_text: str
    points: List[plan_check.Point]       # everything the plan asks for
    is_private: IsPrivate = None
    results: Dict[str, plan_check.Result] = field(default_factory=dict)
    limits: List[plan_check.Limit] = field(default_factory=list)
    #: The first check: every point with what Margin counts, its results, and what a repair is asked to fix
    every: List[plan_check.Point] = field(default_factory=list)
    first: Dict[str, plan_check.Result] = field(default_factory=dict)
    broken: List[plan_check.Point] = field(default_factory=list)
    repaired: bool = False
    #: The chapter before and after the repair
    drafts: Tuple[str, str] = ("", "")

    def unfinished(self, reason: str) -> str:
        """The report when the repair, or the check after it, didn't get to its end."""
        if self.repaired:
            last = plan_check.as_repaired(self.broken, self.first)
            return (f"{plan_check.report(self.every, self.first, last)}\n\n"
                    f"The repaired passages weren't checked again: {reason}")
        return f"{plan_check.report(self.every, self.first)}\n\nThe repair wasn't finished: {reason}"


def _draft_text(chapter: str) -> str:
    return plan_draft.read_file(chapter) or ""


def _instructions(is_private: IsPrivate = None) -> str:
    return with_preferences(load_simple_prompt("plan-check.md"), storage.workspace_dir, storage.get_settings(),
                            is_private)


def _has_preferences() -> bool:
    return bool(load_preferences(storage.workspace_dir, storage.get_settings()))


# ---------------------------------------------------------------------------
# Agent harness: check, repair once, check again
# ---------------------------------------------------------------------------

def _raise_unfinished(answer: HarnessTurnResult) -> None:
    if answer.stopped:
        raise CheckFailed(plan_check.STOPPED)
    if answer.watchdog_reason:
        raise CheckFailed(f"it was cut short. {answer.watchdog_reason}")


async def _ask(run: TurnRun, job: _Check, points: Sequence[plan_check.Point], wall_clock_s: float,
               found: List[plan_check.Answer]) -> AsyncIterator[Dict[str, Any]]:
    """One check in a conversation of its own; its answer is added to `found`."""
    message = plan_check.harness_message(points, job.chapter, job.plan, threads.blocked_paths())
    bridge = plan_threads.bridge_block(run.endpoint) if run.has_bridge else ""
    prompt = "\n\n".join(p for p in (bridge, _instructions(job.is_private), message) if p)
    answer = HarnessTurnResult()
    async for event in run.ask(prompt, answer, stage="draft_check", label="Check the draft against its plan",
                               wall_clock_s=wall_clock_s, no_progress_s=NO_PROGRESS_S):
        yield event
    _raise_unfinished(answer)
    parsed = plan_check.parse_answer(answer.output, points, job.plan_text)
    if parsed is None:
        raise CheckFailed(UNREADABLE)
    found.append(parsed)


def _put_back(chapter: str, before: str) -> bool:
    """Undo a repair that threw much of the draft away; True when it did."""
    if not plan_check.lost_the_draft(before, _draft_text(chapter)):
        return False
    plan_draft.restore(chapter, before)
    return True


def _with_breaks(chapter: str, before: str) -> str:
    """The repaired chapter, with any paragraph break the repair swallowed put back."""
    after = _draft_text(chapter)
    whole = plan_check.keep_paragraph_breaks(before, after)
    if whole != after:
        plan_draft.restore(chapter, whole)
    return whole


async def _repair(run: TurnRun, job: _Check) -> AsyncIterator[Dict[str, Any]]:
    """Let the drafter fix the broken points, then check those again. `job.results` follows."""
    before = _draft_text(job.chapter)
    message = plan_check.repair_message(job.chapter, job.plan, job.broken, job.results)
    bridge = plan_threads.bridge_block(run.endpoint) if run.has_bridge else ""
    answer = HarnessTurnResult()
    try:
        async for event in run.ask("\n\n".join(p for p in (bridge, message) if p), answer, stage="draft_repair",
                                   label="Fix what the check found", wall_clock_s=REPAIR_WALL_CLOCK_S,
                                   no_progress_s=NO_PROGRESS_S, edits=True):
            yield event
    except BaseException as e:           # a crash or a closed page must not cost the draft either
        if _put_back(job.chapter, before) and isinstance(e, Exception):
            raise CheckFailed(PUT_BACK) from e
        raise
    if _put_back(job.chapter, before):
        raise CheckFailed(PUT_BACK)
    _raise_unfinished(answer)
    after = _with_breaks(job.chapter, before)
    if after == before:
        return
    job.drafts = (before, after)
    job.repaired = True
    run.report = job.unfinished(plan_check.STOPPED)
    again = plan_check.askable(plan_check.to_recheck(job.points, job.broken, bool(job.limits)), job.is_private)
    yield {"status": "progress", "message": "Checking the repaired passages..."}
    found: List[plan_check.Answer] = []
    async for event in _ask(run, job, again, RECHECK_WALL_CLOCK_S, found):
        yield event
    merged = plan_check.Answer({**job.results, **{p.id: plan_check.Result("not_checked") for p in again},
                                **plan_check.as_repaired(job.broken, job.first), **found[0].results}, job.limits)
    _, job.results = plan_check.measure(merged, job.points, job.plan, after)


async def _check_and_repair(run: TurnRun, job: _Check) -> AsyncIterator[Dict[str, Any]]:
    yield {"status": "progress", "message": CHECKING}
    found: List[plan_check.Answer] = []
    async for event in _ask(run, job, plan_check.askable(job.points, job.is_private), CHECK_WALL_CLOCK_S, found):
        yield event
    job.limits = found[0].limits
    job.every, job.first = plan_check.measure(found[0], job.points, job.plan, _draft_text(job.chapter))
    job.results = job.first
    job.broken = plan_check.to_repair(job.every, job.first)
    if not job.broken:
        run.report = plan_check.report(job.every, job.first)
        return
    run.report = job.unfinished(plan_check.STOPPED)  # what stands if the page is closed meanwhile
    count = "1 point" if len(job.broken) == 1 else f"{len(job.broken)} points"
    yield {"status": "progress", "message": f"Fixing {count} the plan disagrees with..."}
    try:
        async for event in _repair(run, job):
            yield event
        run.report = plan_check.report(job.every, job.first, job.results, drafts=job.drafts)
    except Exception as e:  # the first check still stands
        run.report = job.unfinished(str(e) if isinstance(e, CheckFailed) else safe_error(e))


def _prepare(chapter: str, plan: Plan, endpoint: bool) -> _Check:
    plan_text = plan_draft.read_file(plan.path) or ""
    has_style = any(f.stem.lower() != "styles" for f in (storage.workspace_dir / "styles").glob("*.md"))
    return _Check(chapter, plan, plan_text, plan_check.checklist(plan_text, has_style, _has_preferences()),
                  fail_closed(harness_private_text(endpoint)))


def harness_check(chapter: str, plan: Plan, replaced: Optional[str] = None) -> Callable[[TurnRun], AsyncIterator[Dict[str, Any]]]:
    """The step a harness Draft turn runs after the draft is written. `replaced`: the text a new version
    was to replace, which is never checked or repaired itself."""
    async def follow_up(run: TurnRun) -> AsyncIterator[Dict[str, Any]]:
        try:
            if not plan_draft.has_story_text(_draft_text(chapter)) or _draft_text(chapter) == replaced:
                return                   # the agent answered instead of drafting
            run.report = plan_check.not_checked(plan_check.STOPPED)  # what stands if the page is closed meanwhile
            if run.endpoint and not run.has_bridge:
                raise CheckFailed("the content filter wasn't available.")
            job = _prepare(chapter, plan, run.endpoint)
            if not plan_check.askable(job.points, job.is_private):
                raise CheckFailed("the plan has nothing to check it with.")
            async for event in _check_and_repair(run, job):
                yield event
        except Exception as e:
            run.report = plan_check.not_checked(str(e) if isinstance(e, CheckFailed) else safe_error(e))
    return follow_up


# ---------------------------------------------------------------------------
# Endpoint: report only
# ---------------------------------------------------------------------------

@dataclass
class _EndpointPrompt:
    system: str
    user: str
    max_tokens: int
    points: List[plan_check.Point]
    left_out: List[str]


def _endpoint_prompt(draft: Any, story: str) -> _EndpointPrompt:
    """`draft` is a `plan_draft_turn.Draft`. References that don't fit are left out; a draft that doesn't is CheckFailed."""
    system = _instructions()
    points = plan_check.askable(plan_check.checklist(draft.plan_text, True, _has_preferences()))
    max_tokens = min(max(2000, 150 * len(points)), draft.window // 3)
    bare = plan_check.endpoint_message(points, draft.plan_text, story, [])
    room = int((draft.window * 0.9 - max_tokens) * CHARS_PER_TOKEN) - len(system) - len(bare)
    if room < 0:
        raise CheckFailed("the draft and its plan don't fit the endpoint's context window together.")
    blocks, left_out = plan_draft.fit([("REFERENCE", rel, text) for rel, text in draft.references], room)
    if not any(b.startswith("REFERENCE: styles/") for b in blocks):
        points = [p for p in points if p.id != "style"]
    return _EndpointPrompt(system, plan_check.endpoint_message(points, draft.plan_text, story, blocks), max_tokens,
                           points, left_out)


def _log_endpoint_check(draft: Any, client: Any, prompt: _EndpointPrompt, result: CallResult, started: float) -> None:
    assist._log_simple_assist(
        mode="plan_thread", session_id=draft.sid, system_prompt=prompt.system, user_prompt=prompt.user,
        response=result.content, instruction="Check the draft against its plan", success=bool(result.content.strip()),
        model_used=getattr(client, "last_model_used", None) or getattr(client, "model", None),
        prompt_tokens=result.prompt_tokens, completion_tokens=result.completion_tokens,
        total_tokens=result.prompt_tokens + result.completion_tokens, thinking_output=result.thinking or None,
        duration_s=round(time.perf_counter() - started, 2), context_window=draft.window,
        run_id=draft.meta["id"], issue_id=plan_threads.KEY, thread_id=draft.sid, stage="draft_check", tier="endpoint",
    )


async def _call_endpoint(client: Any, prompt: _EndpointPrompt, result: CallResult, stop: threading.Event,
                         request: Request) -> AsyncIterator[Dict[str, str]]:
    """Run the check behind other requests to the endpoint. Its answer isn't shown while it streams."""
    from api.routers.review import _with_heartbeat
    ticket = endpoint_queue.take(endpoint_key(storage.get_settings()))
    try:
        async for ahead in wait_for_turn(ticket, stop, request.is_disconnected):
            yield sse({"status": "queued", "position": ahead, "message": queued_message(ahead)})
        if stop.is_set():
            return
        yield sse({"status": "progress", "message": CHECKING})
        async for _ in _with_heartbeat(stream_model_call(
            client, prompt.system, prompt.user, result, max_tokens=prompt.max_tokens, temperature=0.1,
            reasoning="off", stop_event=stop, timeout_s=ENDPOINT_TIMEOUT_S,
        )):
            if await request.is_disconnected():
                stop.set()
                return
    finally:
        endpoint_queue.release(ticket)


async def endpoint_check(draft: Any, client: Any, stop: threading.Event, request: Request,
                         reports: List[str]) -> AsyncIterator[Dict[str, str]]:
    """Check a finished endpoint draft; the report is added to `reports`."""
    try:
        story = "\n\n".join(draft.written)
        prompt = _endpoint_prompt(draft, story)
        result, started = CallResult(), time.perf_counter()
        async for event in _call_endpoint(client, prompt, result, stop, request):
            yield event
        if stop.is_set():
            raise CheckFailed(plan_check.STOPPED)
        _log_endpoint_check(draft, client, prompt, result, started)
        answer = plan_check.parse_answer(result.content, prompt.points, draft.plan_text)
        if answer is None:
            raise CheckFailed(UNREADABLE)
        every, found = plan_check.measure(answer, prompt.points, draft.plan, story)
        text = plan_check.report(every, found, broken_title="To look at")
        if prompt.left_out:
            text += f"\n\nChecked without {', '.join(prompt.left_out)}, which didn't fit the context window."
        reports.append(text)
    except Exception as e:
        reports.append(plan_check.not_checked(str(e) if isinstance(e, CheckFailed) else safe_error(e)))
