"""Planning documents: list and create plans in the workspace's `plans/` folder."""
from dataclasses import asdict
from typing import Any, Dict, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from api.services.file_storage import storage
from api.services.plan_docs import Plan, create_plan
from api.services.plan_draft import chapters_to_draft
from api.services.plan_threads import workspace_plans

router = APIRouter(prefix="/api/plans", tags=["plans"])


class CreatePlanRequest(BaseModel):
    title: str = Field(max_length=300)
    type: Literal["arc", "chapter", "topic"]
    #: Chapter plans only: the chapter's file name, which need not exist yet.
    chapter: str = Field(default="", max_length=300)


def _listed(plan: Plan) -> Dict[str, Any]:
    to_draft, to_redraft = chapters_to_draft(plan)
    return {**asdict(plan), "word_limit": plan.word_limit, "to_draft": to_draft, "to_redraft": to_redraft}


@router.get("")
def list_plans():
    """Every plan with the status, chapters and size read from its file, the chapters still to be written, and
    those that can get a new version."""
    return {"plans": [_listed(p) for p in workspace_plans()]}


@router.post("")
def create_plan_endpoint(req: CreatePlanRequest):
    try:
        return create_plan(storage, req.title, req.type, req.chapter)
    except FileExistsError:
        raise HTTPException(status_code=409, detail="That plan already exists. Open it from the plans folder.")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except PermissionError:
        raise HTTPException(status_code=403, detail="Access denied.")
    except OSError:
        raise HTTPException(status_code=500, detail="The plan could not be created.")
