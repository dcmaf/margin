"""A Draft turn on an endpoint: writes the chapter beat by beat and leaves it as one change card."""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple

from fastapi import Request

from api.routers import assist
from api.services import plan_check, plan_draft, plan_threads, review_changesets as cs, review_threads as threads
from api.services.agent_turn import sse, turn_record
from api.services.endpoint_queue import endpoint_key, endpoint_queue, queued_message, wait_for_turn
from api.services.error_text import safe_error
from api.services.file_storage import storage
from api.services.plan_check_turn import endpoint_check
from api.services.plan_docs import Plan
from api.services.review_service import CallResult, is_context_length_error, stream_model_call

BEAT_TIMEOUT_S = 300.0
CONTEXT_RETRY_FACTOR = 0.6           # the endpoint's real window can be smaller than its setting


@dataclass
class Draft:
    """One running draft."""
    meta: Dict[str, Any]
    req: Any                         # PlanTurnRequest
    note: str                        # what the author added, if anything
    plan: Plan
    plan_text: str
    beats: List[str]
    window: int
    references: List[Tuple[str, str]]
    written: List[str] = field(default_factory=list)
    notes: List[str] = field(default_factory=list)
    left_out: List[str] = field(default_factory=list)
    log_id: Optional[str] = None

    @property
    def chapter(self) -> str:
        return self.req.chapter

    @property
    def sid(self) -> str:
        return threads.thread_session_id(self.meta["id"], plan_threads.KEY)


def prepare(meta: Dict[str, Any], req: Any, note: str, plan: Plan) -> Draft:
    """Read what the draft needs; DraftError when the plan has no usable outline."""
    plan_text = plan_draft.read_file(plan.path) or ""
    beats = plan_draft.outline_beats(plan_draft.sections(plan_text).get("Outline", ""))
    if not beats:
        raise plan_draft.DraftError("An endpoint drafts from the plan's Outline, which is empty. List the chapter's "
                                    "beats there first.")
    if len(beats) > plan_draft.MAX_BEATS:
        raise plan_draft.DraftError(f"The Outline has {len(beats)} beats; an endpoint can draft up to "
                                    f"{plan_draft.MAX_BEATS}. Split the chapter or combine some.")
    s = plan_draft.endpoint_settings()
    return Draft(meta, req, note, plan, plan_text, beats, s["window"],
                 plan_draft.reference_files(plan_text, s["ignored"], s["pinned"]))


# ---------------------------------------------------------------------------
# Writing the beats
# ---------------------------------------------------------------------------

def _log_beat(draft: Draft, client, prompt: plan_draft.BeatPrompt, result: CallResult, number: int,
              started: float) -> None:
    log = assist._log_simple_assist(
        mode="plan_thread", session_id=draft.sid, system_prompt=prompt.system, user_prompt=prompt.user,
        response=result.content, instruction=f"Draft beat {number} of {len(draft.beats)}",
        success=bool(result.content.strip()),
        model_used=getattr(client, "last_model_used", None) or getattr(client, "model", None),
        prompt_tokens=result.prompt_tokens, completion_tokens=result.completion_tokens,
        total_tokens=result.prompt_tokens + result.completion_tokens, thinking_output=result.thinking or None,
        duration_s=round(time.perf_counter() - started, 2), context_window=draft.window,
        run_id=draft.meta["id"], issue_id=plan_threads.KEY, thread_id=draft.sid, stage="draft_beat", tier="endpoint",
    )
    draft.log_id = log.get("id")


async def _stream_beat(client, prompt: plan_draft.BeatPrompt, result: CallResult, stop: threading.Event,
                       request: Request) -> AsyncIterator[Dict[str, str]]:
    from api.routers.review import _with_heartbeat
    # Thinking is off: on a small window it would use up the room the beat needs
    async for kind, text in _with_heartbeat(stream_model_call(
        client, prompt.system, prompt.user, result, max_tokens=prompt.max_tokens, temperature=0.7,
        reasoning="off", stop_event=stop, timeout_s=BEAT_TIMEOUT_S,
    )):
        if await request.is_disconnected():
            stop.set()
            return
        if kind in ("chunk", "thinking"):
            yield sse({"status": "chunk" if kind == "chunk" else "thinking_chunk", "chunk": text})


def _keep_beat(draft: Draft, number: int, prompt: plan_draft.BeatPrompt, result: CallResult) -> bool:
    """Add a finished beat to the draft; False when the model gave no text."""
    text = plan_draft.clean_beat(result.content)
    if not text:
        return False
    if result.finish_reason == "length":
        text = plan_draft.to_last_sentence(text)
        draft.notes.append(f"Beat {number} reached its length limit and may end early.")
    draft.left_out += [name for name in prompt.left_out if name not in draft.left_out]
    draft.written.append(text)
    return True


async def _write_beat(draft: Draft, index: int, client, stop: threading.Event,
                      request: Request) -> AsyncIterator[Dict[str, str]]:
    """Write one beat. `draft.written` grows by one, unless the turn stopped or the model gave no text."""
    words = plan_draft.beat_length(draft.plan, len(draft.beats), draft.written)
    for attempt in range(2):
        prompt = plan_draft.beat_prompt(draft.plan_text, draft.beats, index, "\n\n".join(draft.written),
                                        draft.note, draft.references, draft.window, words)
        result, started = CallResult(), time.perf_counter()
        try:
            async for event in _stream_beat(client, prompt, result, stop, request):
                yield event
            break
        except Exception as e:
            if attempt or result.content or not is_context_length_error(e):
                raise
            draft.window = max(2048, int(draft.window * CONTEXT_RETRY_FACTOR))
            draft.notes.append("The endpoint's context window is smaller than its setting, so less was sent with "
                               "each beat.")
    if stop.is_set():
        return                       # half a beat is not kept
    _log_beat(draft, client, prompt, result, index + 1, started)
    if _keep_beat(draft, index + 1, prompt, result):
        yield sse({"status": "chunk", "chunk": "\n\n"})


async def _write_beats(draft: Draft, client, stop: threading.Event, request: Request) -> AsyncIterator[Dict[str, str]]:
    """Write the beats in order. The endpoint is released between beats, so other requests aren't held up."""
    for index in range(len(draft.beats)):
        ticket = endpoint_queue.take(endpoint_key(storage.get_settings()))
        try:
            async for ahead in wait_for_turn(ticket, stop, request.is_disconnected):
                yield sse({"status": "queued", "position": ahead, "message": queued_message(ahead)})
            if stop.is_set():
                return
            yield sse({"status": "progress", "message": f"Writing beat {index + 1} of {len(draft.beats)}..."})
            async for event in _write_beat(draft, index, client, stop, request):
                yield event
        finally:
            endpoint_queue.release(ticket)
        if stop.is_set():
            return
        if len(draft.written) <= index:
            draft.notes.append(f"The model wrote nothing for beat {index + 1}, so the draft stops there.")
            return


# ---------------------------------------------------------------------------
# Saving
# ---------------------------------------------------------------------------

def _save(draft: Draft, turn_number: int) -> Dict[str, Any]:
    """Write the chapter and record its change card. Text that appeared meanwhile is never overwritten."""
    plan_draft.check_empty(draft.chapter)
    existing = plan_draft.read_file(draft.chapter)
    text = plan_draft.chapter_text(existing, draft.plan, draft.written)
    home, key = draft.meta["id"], plan_threads.KEY
    if existing is not None:
        return cs.create_from_edits(home, key, turn_number, "draft", {draft.chapter: (existing, text)})
    path = Path(draft.chapter)
    folder = "" if path.parent.as_posix() == "." else path.parent.as_posix()
    storage.create_input_file(folder, path.name, text)
    return cs.persist_changeset(home, key, turn_number, "draft",
                                [{"path": draft.chapter, "kind": "created", "before": "", "after": text}])


def _report(draft: Draft) -> str:
    words = sum(len(plan_draft.words_of(t)) for t in draft.written)
    lines = [f"Drafted {len(draft.written)} of {len(draft.beats)} beats in `{draft.chapter}` ({words:,} words)."]
    if draft.plan.length and words > draft.plan.length_max:
        lines.append(f"That is longer than the plan's Length of about {draft.plan.length:,} words.")
    if draft.left_out:
        lines.append(f"Left out because they didn't fit the context window: {', '.join(draft.left_out)}.")
    return "\n\n".join(lines + list(dict.fromkeys(draft.notes)))


def _result(draft: Draft, number: int, stopped: bool) -> Dict[str, Any]:
    """Save the draft and describe it. If it can't be saved, the draft goes in the reply instead."""
    if not draft.written:
        return {"reply": "", "status": "stopped" if stopped else "failed",
                "note": None if stopped else "The model returned no story text."}
    try:
        manifest = _save(draft, number)
    except (plan_draft.DraftError, OSError) as e:
        reason = str(e) if isinstance(e, plan_draft.DraftError) else "The file could not be written."
        return {"reply": "\n\n".join(draft.written), "status": "cut_short",
                "note": f"The draft was not saved to the chapter, so it is in this reply. {reason}"}
    complete = len(draft.written) == len(draft.beats)
    return {"reply": _report(draft), "status": "stopped" if stopped else ("ok" if complete else "cut_short"),
            "changeset_ids": [manifest["id"]], "changeset": manifest}


async def run_endpoint_draft(draft: Draft, client, stop: threading.Event,
                             request: Request) -> AsyncIterator[Dict[str, str]]:
    """Run the draft and yield its SSE events. Beats finished before a stop or an error are kept."""
    home = draft.meta["id"]
    number = len(threads.load_turns(home, plan_threads.KEY)) + 1
    yield sse({"status": "thread_start", "issue_id": plan_threads.KEY, "thread_id": draft.sid, "turn": number})
    lease = cs.workspace_write_lease.take(draft.sid, draft.meta["title"])
    try:
        async for event in cs.wait_for_write_lease(lease, stop, request.is_disconnected):
            yield sse(event)
        if not stop.is_set():
            plan_draft.check_empty(draft.chapter)  # another turn may have written it while this one waited
            try:
                async for event in _write_beats(draft, client, stop, request):
                    yield event
            except Exception as e:
                if not draft.written:
                    raise
                draft.notes.append(f"The draft stopped early: {safe_error(e)}")
        result = _result(draft, number, stop.is_set())
        manifest = result.pop("changeset", None)
        if manifest:
            yield sse({"status": "changeset", "changeset": manifest})
        reports: List[str] = []
        checks = bool(manifest) and result["status"] == "ok"
        try:
            if checks:
                async for event in endpoint_check(draft, client, stop, request, reports):
                    yield event
        finally:                     # the draft is saved, so the turn is stored even if the page closes meanwhile
            if checks and not reports:
                reports.append(plan_check.not_checked(plan_check.STOPPED))
            result["reply"] = "\n\n".join([result["reply"], *reports])
            done = plan_threads.finish_turn(home, turn_record(draft.req, tier="endpoint", log_id=draft.log_id, **result))
        yield sse(done)
    finally:
        cs.workspace_write_lease.release(lease)
