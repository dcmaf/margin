"""The Review fixes window (docs/design/review-automation.md, section 2).

    POST /api/assist/review/runs/{run_id}/fixes/apply            apply the ticked fixes, one changeset each
    POST /api/assist/review/runs/{run_id}/fixes/{cs_id}/undo     take one out again
"""
from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from api.routers.review_threads import _load_run
from api.services import review_batch, review_runs
from api.services import review_changesets as cs
from api.services.passage_place import Beside

router = APIRouter(prefix="/api/assist/review", tags=["review-fixes"])


class CutContext(BaseModel):
    before: str = Field("", max_length=500)
    after: str = Field("", max_length=500)
    block: bool = False


class BesideText(BaseModel):
    before: str = Field("", max_length=1000)
    after: str = Field("", max_length=1000)


class TickedFix(BaseModel):
    """A fix as the window showed it; one that differs by now is skipped."""
    issue_id: str = Field(max_length=200)
    risk: Literal["low", "medium", "high"]          # Margin's level, not the author's own
    action: Literal["replace", "cut"] = "replace"
    exact_quote: str = Field(max_length=50_000)
    replacement: str = Field("", max_length=50_000)
    cut_context: Optional[CutContext] = None
    beside: Optional[BesideText] = None             # the editor's text around the passage


class ApplyFixesRequest(BaseModel):
    fixes: List[TickedFix] = Field(min_length=1, max_length=review_batch.MAX_FIXES)


def _issues(run_id: str, ids: List[str]) -> List[Dict[str, Any]]:
    return [i for i in review_runs.get_run(run_id)["issues"] if i.get("id") in ids]


@router.post("/runs/{run_id}/fixes/apply")
def apply_fixes(run_id: str, req: ApplyFixesRequest):
    _load_run(run_id)
    ticked = [review_batch.Ticked(f.issue_id, f.risk, (f.action, f.exact_quote, "" if f.action == "cut" else f.replacement),
                                  f.cut_context.model_dump() if f.cut_context else None,
                                  Beside(f.beside.before, f.beside.after) if f.beside else None)
              for f in req.fixes]
    try:
        result = review_batch.apply_fixes(run_id, ticked)
    except cs.WorkspaceBusy as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {
        "batch_id": result.batch_id,
        "applied": result.applied,
        "skipped": result.skipped,
        "issues": _issues(run_id, [m["issue_id"] for m in result.applied]),
        "updated_files": [{"path": p, "before": before, "after": after} for p, (before, after) in result.files.items()],
    }


@router.post("/runs/{run_id}/fixes/{cs_id}/undo")
def undo_fix(run_id: str, cs_id: str):
    _load_run(run_id)
    try:
        result = review_batch.undo_fix(run_id, cs_id)
    except cs.WorkspaceBusy as e:
        raise HTTPException(status_code=409, detail=str(e))
    except cs.ChangesetNotFound:
        raise HTTPException(status_code=404, detail="That fix was not found.")
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="The chapter with that fix no longer exists.")
    except ValueError:
        raise HTTPException(status_code=400, detail="That fix can't be undone.")
    except OSError:
        raise HTTPException(status_code=500, detail="The file could not be written.")
    return {
        "changeset": result.manifest,
        "conflict": result.conflict,
        "issues": _issues(run_id, [result.manifest.get("issue_id")]),
        "updated_files": result.updated_files,
    }
