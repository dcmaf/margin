"""Planning documents: create a plan in the workspace's `plans/` folder."""
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from api.services.file_storage import storage
from api.services.plan_docs import create_plan

router = APIRouter(prefix="/api/plans", tags=["plans"])


class CreatePlanRequest(BaseModel):
    title: str = Field(max_length=300)
    type: Literal["arc", "chapter", "topic"]
    #: Chapter plans only: the chapter's file name, which need not exist yet.
    chapter: str = Field(default="", max_length=300)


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
