"""Rulings from review threads, saved to the plan (docs/design/review-automation.md, section 4).

    GET  /api/assist/review/runs/{run_id}/rulings                         what was offered and saved, and where one can go
    POST /api/assist/review/runs/{run_id}/threads/{issue_id}/rulings      save one
    POST /api/assist/review/runs/{run_id}/threads/{issue_id}/rulings/decline
    POST /api/assist/review/runs/{run_id}/rulings/{ruling_id}/undo
"""
from dataclasses import asdict
from typing import Any, Callable, Dict, Tuple

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from api.routers.review_threads import _issue_or_404, _load_run
from api.services import plan_rulings as rulings

router = APIRouter(prefix="/api/assist/review", tags=["review-rulings"])


class SaveRulingRequest(BaseModel):
    turn: int = Field(ge=1)
    text: str = Field(max_length=4000)
    path: str = Field("", max_length=500)       # "" is the chapter plan that doesn't exist yet
    section: str = Field("", max_length=100)
    offered: bool = False
    edited: bool = False


class DeclineRulingRequest(BaseModel):
    turn: int = Field(ge=1)


def _target(run: Dict[str, Any]) -> str:
    return str((run.get("run") or {}).get("target") or "")


def _change(action: Callable[[], Tuple[Dict[str, Any], Dict[str, str]]]) -> Dict[str, Any]:
    try:
        record, updated = action()
    except (rulings.RulingConflict, FileExistsError) as e:
        blocked = "A plan with that name exists but is blocked in Settings, or names another chapter."
        raise HTTPException(status_code=409, detail=str(e) if isinstance(e, rulings.RulingConflict) else blocked)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="The file with that ruling no longer exists.")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except OSError:
        raise HTTPException(status_code=500, detail="The plan could not be written.")
    return {"ruling": record, "updated_file": updated}


@router.get("/runs/{run_id}/rulings")
def list_rulings(run_id: str):
    run = _load_run(run_id)
    return {"rulings": rulings.load_records(run_id), "places": [asdict(p) for p in rulings.places(_target(run))]}


@router.post("/runs/{run_id}/threads/{issue_id}/rulings")
def save_ruling(run_id: str, issue_id: str, req: SaveRulingRequest):
    run = _load_run(run_id)
    _issue_or_404(run, issue_id)
    return _change(lambda: rulings.save(run_id, issue_id, req.turn, _target(run), req.text, req.path, req.section,
                                        req.offered, req.edited))


@router.post("/runs/{run_id}/threads/{issue_id}/rulings/decline")
def decline_ruling(run_id: str, issue_id: str, req: DeclineRulingRequest):
    _issue_or_404(_load_run(run_id), issue_id)
    return {"ruling": rulings.decline(run_id, issue_id, req.turn)}


@router.post("/runs/{run_id}/rulings/{ruling_id}/undo")
def undo_ruling(run_id: str, ruling_id: str):
    _load_run(run_id)
    return _change(lambda: rulings.undo(run_id, ruling_id))
