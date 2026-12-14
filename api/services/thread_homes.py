"""Where a thread's files live: its turns, changesets and stored prompt parts.

    outputs/reviews/<run_id>/       issue threads of one review run
    outputs/plans/<thread_id>/      one planning thread

Both homes have the same layout inside, so storage, change cards and the prompt
inspector work on a home id without knowing which kind it is.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import List

from api.services import review_runs

PLAN_THREAD_RE = re.compile(r"^pln_[0-9a-f]{12}$")


def is_plan_thread(home_id: str) -> bool:
    return bool(PLAN_THREAD_RE.match(home_id or ""))


def plan_threads_root() -> Path:
    return review_runs.reviews_root().parent / "plans"


def home_dir(home_id: str) -> Path:
    """The folder of a planning thread, or of a review run (ValueError for an invalid id)."""
    if is_plan_thread(home_id):
        return plan_threads_root().resolve() / home_id
    return review_runs.run_dir(home_id)


def all_home_dirs() -> List[Path]:
    """Every existing home: review runs first, then planning threads, each sorted by name."""
    roots = (review_runs.reviews_root(), plan_threads_root())
    return [d for root in roots if root.is_dir() for d in sorted(root.iterdir()) if d.is_dir()]
