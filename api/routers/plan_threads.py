"""Planning threads (Chat mode, Plans tab).

    GET    /api/plans/threads                   threads, most recently used first
    POST   /api/plans/threads                   start one on existing plans
    GET    /api/plans/threads/{id}              its turns, settings and changesets
    PATCH  /api/plans/threads/{id}              title, plans, keep-updated
    DELETE /api/plans/threads/{id}              the conversation only; plans stay
    POST   /api/plans/threads/{id}/turn         one turn (SSE): discuss, update the plan, interview, or draft a chapter
    POST   /api/plans/threads/{id}/stop         stop the running turn

Change cards use the changeset routes in `review_threads`, with the thread id as `run_id`.
"""
from __future__ import annotations

from typing import Any, AsyncIterator, Dict, List, Literal, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from api.routers import assist
from api.services import plan_draft, plan_threads, review_changesets as cs, review_threads as threads
from api.services.agent_turn import (
    AgentTurn,
    TurnBusy,
    claim_turn,
    release_turn,
    run_agent_turn,
    running_turns,
    sse,
    stop_turn,
    turn_record,
)
from api.services.error_text import safe_error
from api.services.harness_registry import HARNESS_DESCRIPTORS
from api.services.plan_check_turn import harness_check
from api.services.plan_docs import Plan
from api.services.plan_draft_turn import prepare, run_endpoint_draft

router = APIRouter(prefix="/api/plans/threads", tags=["plans"])


INTERVIEW_WALL_CLOCK_S = 10 * 60.0   # reading the plan and its chapters before the questions
DRAFT_WALL_CLOCK_S = 30 * 60.0       # reading the sources, then writing a whole chapter
DRAFT_NO_PROGRESS_S = 10 * 60.0      # an agent shows nothing while it composes one long file


class CreatePlanThreadRequest(BaseModel):
    docs: List[str] = Field(..., max_length=plan_threads.MAX_DOCS)
    title: str = Field("", max_length=300)
    #: Text of an ordinary chat to start from ("Turn into a plan")
    chat: str = Field("", max_length=500_000)


class UpdatePlanThreadRequest(BaseModel):
    title: Optional[str] = Field(None, max_length=300)
    docs: Optional[List[str]] = Field(None, max_length=plan_threads.MAX_DOCS)
    keep_updated: Optional[bool] = None


class PlanTurnRequest(BaseModel):
    message: str = Field(..., max_length=threads.MAX_MESSAGE_CHARS)
    mode: Literal["discuss", "update", "draft", "interview", "answers"] = "discuss"
    #: Draft only: path of the chapter to write, as read from the plan's Chapters line
    chapter: str = Field("", max_length=500)
    harness: str = ""
    selected_text: Optional[str] = Field(None, max_length=threads.MAX_SELECTION_CHARS)
    content: Optional[str] = None                   # unsaved editor text of `active_file`
    active_file: Optional[str] = None


def _by_endpoint(req: PlanTurnRequest) -> bool:
    return req.harness in ("", "none", "api")


def _sid(thread_id: str) -> str:
    return threads.thread_session_id(thread_id, plan_threads.KEY)


def _meta(thread_id: str) -> Dict[str, Any]:
    try:
        return plan_threads.get_meta(thread_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except plan_threads.PlanThreadNotFound:
        raise HTTPException(status_code=404, detail="Planning thread not found.")


@router.get("")
def list_plan_threads():
    running = running_turns()
    return {"threads": [{**t, "running": t["session_id"] in running} for t in plan_threads.list_threads()]}


@router.post("")
def create_plan_thread(req: CreatePlanThreadRequest):
    try:
        return plan_threads.create_thread(req.docs, req.title, req.chat)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except OSError:
        raise HTTPException(status_code=500, detail="The planning thread could not be created.")


@router.get("/{thread_id}")
def get_plan_thread(thread_id: str):
    meta = _meta(thread_id)
    return {**meta, "session_id": _sid(thread_id), "running": _sid(thread_id) in running_turns(),
            "turns": threads.load_turns(thread_id, plan_threads.KEY), "changesets": cs.list_changesets(thread_id)}


@router.patch("/{thread_id}")
def update_plan_thread(thread_id: str, req: UpdatePlanThreadRequest):
    _meta(thread_id)
    try:
        return plan_threads.update_thread(thread_id, title=req.title, docs=req.docs, keep_updated=req.keep_updated)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.delete("/{thread_id}")
def delete_plan_thread(thread_id: str):
    _meta(thread_id)
    sid = _sid(thread_id)
    try:
        claim_turn(sid)  # no turn may start while the folder is being removed
    except TurnBusy:
        raise HTTPException(status_code=409, detail="This thread is answering. Stop it before deleting it.")
    try:
        plan_threads.delete_thread(thread_id)
    except OSError:
        raise HTTPException(status_code=500, detail="The planning thread could not be deleted.")
    finally:
        release_turn(sid)
    return {"success": True}


@router.post("/{thread_id}/stop")
def stop_plan_thread(thread_id: str):
    return {"status": "ok", "running": stop_turn(_sid(_meta(thread_id)["id"]))}


# ---------------------------------------------------------------------------
# Turns
# ---------------------------------------------------------------------------

def _agent_turn(meta: Dict[str, Any], req: PlanTurnRequest, plan: Optional[Plan] = None) -> AgentTurn:
    """`plan` is set for a Draft turn, which writes `req.chapter` from it."""
    thread_id = meta["id"]
    chapter = req.chapter if plan else ""
    limits = {"wall_clock_s": DRAFT_WALL_CLOCK_S, "no_progress_s": DRAFT_NO_PROGRESS_S} if plan else {}
    if req.mode in plan_threads.INTERVIEW_MODES:
        limits = {"wall_clock_s": INTERVIEW_WALL_CLOCK_S}
    instructions = (lambda filtered: plan_draft.harness_instructions(chapter, plan, filtered)) if plan else None
    return AgentTurn(
        home_id=thread_id, key=plan_threads.KEY, harness_id=req.harness, mode=req.mode, message=req.message,
        selected_text=req.selected_text, content=req.content, active_file=req.active_file,
        log_mode="plan_thread", label=meta["title"],
        build_prompt=lambda ctx: plan_threads.build_prompt(
            meta, req.mode, req.message, req.selected_text, req.active_file, ctx, instructions),
        finish=lambda record: plan_threads.finish_turn(
            thread_id, plan_draft.with_word_count(record, chapter, plan) if plan else record),
        follow_up=harness_check(chapter, plan) if plan else None,
        writes=plan_threads.writes(req.mode, meta["keep_updated"]),
        check_changes=lambda manifest, written: plan_threads.check_changes(manifest, written, chapter),
        **limits,
    )


def _plan_to_draft(meta: Dict[str, Any], req: PlanTurnRequest) -> Plan:
    """The plan for `req.chapter`, once the chapter is known to have no text yet."""
    req.chapter = req.chapter.replace("\\", "/").strip("/")
    unsaved = req.content if req.active_file == req.chapter else None
    plan = plan_draft.draft_plan(meta["docs"], plan_threads.workspace_plans(), req.chapter)
    plan_draft.check_empty(req.chapter, unsaved)
    return plan


def _draft_turn(meta: Dict[str, Any], req: PlanTurnRequest):
    """Check a Draft turn; returns a function that starts it, given (stop, request)."""
    note = req.message.strip()
    try:
        plan = _plan_to_draft(meta, req)
        req.message = note or f"Draft {req.chapter} from its plan."
        if not _by_endpoint(req):
            return lambda stop, request: run_agent_turn(_agent_turn(meta, req, plan), stop, request)
        client = assist.resolve_simple_assist_client()
        draft = prepare(meta, req, note, plan)
    except plan_draft.DraftError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return lambda stop, request: run_endpoint_draft(draft, client, stop, request)


async def _guarded(stream: AsyncIterator[Dict[str, str]], req: PlanTurnRequest, thread_id: str) -> AsyncIterator[Dict[str, str]]:
    """Errors end the stream with an `error` event, and the author's message is kept as a failed turn."""
    try:
        async for event in stream:
            yield event
    except Exception as e:
        detail = safe_error(e)
        try:
            plan_threads.finish_turn(thread_id, turn_record(req, reply="", status="failed", tier="agent", note=detail))
        except (OSError, ValueError) as store_error:
            print(f"[Plan thread] failed turn not stored: {type(store_error).__name__}")
        yield sse({"status": "error", "detail": detail})
    finally:
        release_turn(_sid(thread_id))


@router.post("/{thread_id}/turn")
async def plan_thread_turn(thread_id: str, req: PlanTurnRequest, request: Request):
    drafting = req.mode == "draft"
    if req.mode == "interview":
        req.message = req.message.strip() or plan_threads.INTERVIEW_REQUEST
    if not drafting and not req.message.strip():
        raise HTTPException(status_code=400, detail="Write a message first.")
    if not drafting and _by_endpoint(req):
        raise HTTPException(status_code=400, detail="Planning conversations and interviews need an agent helper, such as Claude Code.")
    if not _by_endpoint(req) and req.harness not in HARNESS_DESCRIPTORS:
        raise HTTPException(status_code=400, detail="Unknown harness.")
    meta = _meta(thread_id)
    start = _draft_turn(meta, req) if drafting else (
        lambda stop, request: run_agent_turn(_agent_turn(meta, req), stop, request))
    try:
        stop = claim_turn(_sid(thread_id))
    except TurnBusy as e:
        raise HTTPException(status_code=409, detail=str(e))
    return EventSourceResponse(_guarded(start(stop, request), req, thread_id))
