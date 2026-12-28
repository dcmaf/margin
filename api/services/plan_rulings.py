"""Rulings: what the author settles about the story in a review thread, saved where later work reads it
(docs/design/review-automation.md, section 4).

A ruling is one line in a section of the chapter's plan or the story arc, or in the writing preferences.
Margin writes it, never a model, and only after the author's click. Reviews get the lines under
`REVIEW_SECTIONS` and no other plan text, since a plan holds story that isn't written yet. A review that
judges the chapter's structure gets the lines under Decisions too (`decisions` in its template's context).
"""
from __future__ import annotations

import json
import re
import threading
import uuid
from dataclasses import dataclass
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from api.routers import assist
from api.services import review_threads as threads
from api.services.file_storage import storage
from api.services.folder_rules import PLANS_FOLDER
from api.services.harness_privacy import IsPrivate, private_paragraphs, quotes_private
from api.services.plan_docs import ARC_FILE, Plan, create_plan, load_plans, plans_for_chapter
from api.services.plan_draft import section_items, sections
from api.services.review_changesets import _atomic_write_json, workspace_write_lease
from api.services.writing_preferences import MAX_CHARS as PREFERENCES_MAX_CHARS, PREFERENCES_REL, read_length

MUST, RULED_OUT, BACKGROUND = "Must stay true", "Ruled out", "Background"
SECTIONS = (MUST, RULED_OUT, BACKGROUND)
REVIEW_SECTIONS = (MUST, RULED_OUT)
DECISIONS = "Decisions"
ARC_PATH = f"{PLANS_FOLDER}/{ARC_FILE}"
MAX_RULING_CHARS = 500
BLOCK_MAX_CHARS = 5000
#: A finding that argues against a ruling, as the review is told to file it
AGAINST_RULING = "against a ruling"

INTRO = (
    "THE AUTHOR'S RULINGS for this chapter. The author has decided these. Do not report a finding that argues "
    "against one, and do not suggest wording that breaks one. Text that breaks a ruling is worth a finding when it is "
    "within this review's scope. They are intentions, not events: never cite one as something the story has "
    "established. If you are sure a ruling itself causes a serious problem, record that finding with the category "
    f"\"{AGAINST_RULING}\", and Margin sets it aside for the author:"
)

DECISIONS_INTRO = (
    "A line under Decisions is a choice the author has already weighed, such as how the chapter ends. Judge how well the "
    "chapter carries it out, never whether to choose otherwise."
)

_HEADING = re.compile(r"^##\s+(.*?)\s*#*\s*$")
_PLACEHOLDER = re.compile(r"\W*(?:none|nothing|nothing yet|none yet|tbd|todo)\W*", re.IGNORECASE)
_lock = threading.RLock()


class RulingError(ValueError):
    """The ruling can't be saved or undone; the message says why."""


class RulingConflict(RulingError):
    """The file, or another conversation, is in the way."""


# ---------------------------------------------------------------------------
# One line in a document (pure)
# ---------------------------------------------------------------------------

def one_line(text: str) -> str:
    """The author's wording as a single list entry."""
    line = re.sub(r"\s+", " ", text or "").strip()
    return re.sub(r"^(?:[-*+]|#+|\d+[.)])\s+", "", line)


def _same(a: str, b: str) -> bool:
    def bare(text: str) -> str:
        return re.sub(r"[\W_]+", " ", re.sub(r"\(\d{4}-\d\d-\d\d\)\s*$", "", text)).strip().lower()
    return bare(a) == bare(b)


def _section_start(lines: Sequence[str], section: str) -> Optional[int]:
    for i, line in enumerate(lines):
        match = _HEADING.match(line)
        if match and match.group(1).lower() == section.lower():
            return i
    return None


def insert_line(text: str, section: str, entry: str) -> str:
    """`text` with `entry` first in `section`, which is added at the end when missing. First, because a
    label further down, such as **Mara**, would claim a line below it. Without a section it goes last."""
    lines = text.rstrip("\n").split("\n") if text.strip() else []
    at = _section_start(lines, section) if section else None
    if at is None:
        heading = ["", f"## {section}", ""] if section else []
        gap = [""] if not section and lines and not lines[-1].startswith("- ") else []
        return "\n".join([*lines, *heading, *gap, entry]).lstrip("\n") + "\n"
    rest = at + 1
    while rest < len(lines) and not lines[rest].strip():
        rest += 1
    gap = [] if rest < len(lines) and lines[rest].startswith("- ") else [""]
    return "\n".join([*lines[:at + 1], "", entry, *gap, *lines[rest:]]).rstrip("\n") + "\n"


def remove_line(text: str, entry: str) -> Optional[str]:
    """`text` without `entry`, or None when that exact line is no longer there."""
    lines = text.split("\n")
    # The editor may have escaped or re-bulleted the line when it saved the file
    found = [i for i, line in enumerate(lines) if _plain(line) == _plain(entry)]
    if not found:
        return None
    del lines[found[0]]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines))


def _plain(line: str) -> str:
    return re.sub(r"^[-*+]\s+", "", re.sub(r"\\([\W_])", r"\1", line.strip()))


# ---------------------------------------------------------------------------
# Where a ruling can go
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Place:
    path: str
    kind: str            # chapter, story or prose
    label: str
    sections: Tuple[str, ...]
    exists: bool = True


def _is_blocked(rel: str) -> bool:
    return assist.is_blocked(rel, set(storage.get_settings().get("ignored_ref_files") or []))


def places(target: str) -> List[Place]:
    """The files a ruling from a review of `target` can be saved to, the chapter's own plan first."""
    plans = load_plans(storage.workspace_dir, _is_blocked)
    found = [Place(p.path, "chapter", p.title, SECTIONS) for p in plans_for_chapter(plans, target) if not p.is_arc]
    if not found and target:
        found = [Place("", "chapter", "a new plan for this chapter", SECTIONS, exists=False)]
    has_arc = any(p.is_arc for p in plans)
    if has_arc or not _is_blocked(ARC_PATH):
        found.append(Place(ARC_PATH, "story", "the story arc" if has_arc else "a new story arc", SECTIONS, has_arc))
    if not _is_blocked(PREFERENCES_REL):
        exists = (Path(storage.workspace_dir) / PREFERENCES_REL).is_file()
        found.append(Place(PREFERENCES_REL, "prose", "writing preferences", ("",), exists))
    return found


def _create(place: Place, target: str) -> str:
    """Make the missing file and return its path."""
    if place.kind == "prose":
        folder, _, name = PREFERENCES_REL.rpartition("/")
        return storage.create_input_file(folder, name, "# Writing preferences\n")["path"]
    if place.kind == "story":
        return create_plan(storage, "Story arc", "arc")["path"]
    return create_plan(storage, f"{Path(target).stem} plan", "chapter", target)["path"]


# ---------------------------------------------------------------------------
# Records: what became of each offer, kept with the run's threads
# ---------------------------------------------------------------------------

def _records_path(run_id: str) -> Path:
    return threads.threads_dir(run_id) / "rulings.json"


def load_records(run_id: str) -> List[Dict[str, Any]]:
    try:
        data = json.loads(_records_path(run_id).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    except (OSError, ValueError) as e:
        print(f"[Rulings] Unreadable records: {type(e).__name__}")
        return []
    return [r for r in data if isinstance(r, dict)] if isinstance(data, list) else []


def _keep(run_id: str, record: Dict[str, Any]) -> Dict[str, Any]:
    """Store a record, in place of an earlier one with its id."""
    with _lock:
        others = [r for r in load_records(run_id) if r.get("id") != record["id"]]
        _atomic_write_json(_records_path(run_id), [*others, record])
    return record


def _record(issue_id: str, turn: int, status: str, offered: bool, **extra: Any) -> Dict[str, Any]:
    return {"id": f"rul_{uuid.uuid4().hex[:10]}", "issue_id": issue_id, "turn": turn, "status": status,
            "offered": offered, "at": datetime.now(timezone.utc).isoformat(timespec="seconds"), **extra}


def decline(run_id: str, issue_id: str, turn: int) -> Dict[str, Any]:
    return _keep(run_id, _record(issue_id, turn, "declined", True))


# ---------------------------------------------------------------------------
# Saving and undoing
# ---------------------------------------------------------------------------

class _Writing:
    """The workspace's write queue, or RulingConflict when a conversation is using it."""

    def __enter__(self) -> None:
        self.ticket = workspace_write_lease.take("ruling", "Saving a ruling")
        if not workspace_write_lease.try_acquire(self.ticket):
            workspace_write_lease.release(self.ticket)
            raise RulingConflict("A conversation is changing files. Try again when it has finished.")

    def __exit__(self, *_: Any) -> None:
        workspace_write_lease.release(self.ticket)


def _read(path: str) -> str:
    return storage.read_input_file(path).replace("\r\n", "\n")


def _write(path: str, before: str, after: str) -> Dict[str, str]:
    storage.update_input_file(path, after)
    return {"path": path, "before": before, "after": after}


def save(run_id: str, issue_id: str, turn: int, target: str, text: str, path: str, section: str,
         offered: bool = False, edited: bool = False) -> Tuple[Dict[str, Any], Dict[str, str]]:
    """(the record, the file as {path, before, after}). `path` and `section` must be one of `places`."""
    ruling = one_line(text)
    if not re.search(r"\w", ruling):
        raise RulingError("Write the ruling first.")
    if len(ruling) > MAX_RULING_CHARS:
        raise RulingError(f"A ruling is one line of up to {MAX_RULING_CHARS} characters.")
    with _Writing():
        place = next((p for p in places(target) if p.path == path and section in p.sections), None)
        if place is None:
            raise RulingError("A ruling can't be saved there. Choose another place.")
        rel = place.path if place.exists else _create(place, target)
        before = _read(rel)
        body = sections_of(before).get(section.lower(), "") if section else before
        if any(_same(ruling, item) for item in section_items(body)):
            raise RulingConflict("That is already written there.")
        dated = f" ({date.today().isoformat()})" if section else ""
        entry = f"- {ruling}{dated}"
        after = insert_line(before, section, entry)
        if place.kind == "prose" and read_length(after) > PREFERENCES_MAX_CHARS:
            raise RulingConflict(f"Margin reads only the first {PREFERENCES_MAX_CHARS:,} characters of {rel}, so a line added "
                                 "there would never be used. Shorten the file first, or save the ruling somewhere else.")
        updated = _write(rel, before, after)
    record = _record(issue_id, turn, "saved", offered, edited=edited, path=rel, section=section, text=ruling, line=entry,
                     created=not place.exists)
    return _keep(run_id, record), updated


def undo(run_id: str, ruling_id: str) -> Tuple[Dict[str, Any], Dict[str, str]]:
    """Take a saved line out again. A plan that was made for it stays."""
    record = next((r for r in load_records(run_id) if r.get("id") == ruling_id), None)
    if record is None or record.get("status") != "saved":
        raise RulingError("That ruling isn't saved.")
    with _Writing():
        before = _read(record["path"])
        after = remove_line(before, record["line"])
        if after is None:
            raise RulingConflict(f"The line has changed since. Edit it in {record['path']}.")
        updated = _write(record["path"], before, after)
    return _keep(run_id, {**record, "status": "undone"}), updated


# ---------------------------------------------------------------------------
# Reading them back
# ---------------------------------------------------------------------------

def readable_plans() -> List[Plan]:
    """The workspace's plans, without the ones the author keeps from the AI."""
    return load_plans(storage.workspace_dir, _is_blocked)


def read_plan(path: str) -> str:
    return _read(path)


def sections_of(text: str) -> Dict[str, str]:
    return {name.lower(): body for name, body in sections(text).items()}


def rulings_for(target: str, decisions: bool = False) -> List[Tuple[str, str]]:
    """(section, ruling) for a chapter: its own plan's, then the story arc's. Unreadable files are skipped,
    as a review must be able to start without them."""
    try:
        plans = load_plans(storage.workspace_dir, _is_blocked)
        own = [p.path for p in plans_for_chapter(plans, target) if not p.is_arc]
        texts = [sections_of(_read(path)) for path in own + [p.path for p in plans if p.is_arc]] if target else []
    except (OSError, ValueError) as e:
        print(f"[Rulings] Could not read the plans: {type(e).__name__}")
        return []
    names = (*REVIEW_SECTIONS, DECISIONS) if decisions else REVIEW_SECTIONS
    found = [(name, one_line(item)) for name in names for body in texts
             for item in section_items(body.get(name.lower(), ""))]
    return list(dict.fromkeys(r for r in found if not _PLACEHOLDER.fullmatch(r[1])))


def _fit(rulings: Sequence[Tuple[str, str]], max_chars: int) -> List[str]:
    """The lines there is room for, in order. Each section gets an equal share first, then what is left over."""
    lines = [f"- {section}: {text}" for section, text in rulings]
    names = list(dict.fromkeys(section for section, _ in rulings))
    kept, room = set(), max_chars
    for name in [*names, None]:
        share = room if name is None else max_chars // len(names)
        for i, line in enumerate(lines):
            if i not in kept and name in (None, rulings[i][0]) and len(line) + 1 <= share:
                kept.add(i)
                share -= len(line) + 1
                room -= len(line) + 1
    return [line for i, line in enumerate(lines) if i in kept]


def fit_rulings(target: str, max_chars: int = BLOCK_MAX_CHARS, is_private: IsPrivate = None,
                decisions: bool = False) -> Tuple[str, int]:
    """(the rulings as a list, how many had no room). `is_private` leaves out those a filtered harness must
    not see: with explicit words, or quoting an explicit paragraph of the chapter."""
    rulings = rulings_for(target, decisions)
    if not rulings:
        return "", 0
    if is_private is not None:
        private = private_text_of(target, is_private)
        rulings = [r for r in rulings if private is not None and not is_private(r[1]) and not quotes_private(r[1], private)]
    lines = _fit(rulings, max_chars)
    return "\n".join(lines), len(rulings) - len(lines)


def ruling_lines(target: str, max_chars: int = BLOCK_MAX_CHARS, is_private: IsPrivate = None) -> str:
    return fit_rulings(target, max_chars, is_private)[0]


def private_text_of(target: str, is_private: Any) -> Optional[List[str]]:
    try:
        return private_paragraphs(_read(target), is_private)
    except (OSError, ValueError):
        return None                      # nothing to compare with, so nothing is known to be safe


def _intro(decisions: bool) -> str:
    return INTRO.replace("If you are sure", f"{DECISIONS_INTRO} If you are sure") if decisions else INTRO


def rulings_note(target: str, max_chars: int = BLOCK_MAX_CHARS, is_private: IsPrivate = None,
                 decisions: bool = False) -> str:
    """The rulings as a review's prompt lists them, or "". `decisions`: with the plan's Decisions."""
    lines, _ = fit_rulings(target, max(0, max_chars - len(_intro(decisions))), is_private, decisions)
    return f"{_intro(f'- {DECISIONS}: ' in lines)}\n{lines}" if lines else ""


def unfit_note(target: str, max_chars: int = BLOCK_MAX_CHARS, is_private: IsPrivate = None,
               decisions: bool = False) -> List[str]:
    """What to tell the author when `rulings_note` had no room for some; [] when all fit."""
    left_out = fit_rulings(target, max(0, max_chars - len(_intro(decisions))), is_private, decisions)[1]
    if not left_out:
        return []
    return [f"{left_out} of your rulings for this chapter didn't fit, so this review wasn't given "
            f"{'it' if left_out == 1 else 'them'}. Shorten or merge lines under {f'{MUST}, {RULED_OUT} and {DECISIONS}' if decisions else f'{MUST} and {RULED_OUT}'} "
            "in the plan or the story arc."]


def with_rulings(decisions: str, target: str, max_chars: int = BLOCK_MAX_CHARS) -> str:
    """What an endpoint is told was decided: the chapter's rulings, then the other threads' decisions."""
    lines = ruling_lines(target, max_chars)
    head = f"The author's rulings for this chapter, which any answer or wording has to keep:\n{lines}" if lines else ""
    return "\n\n".join(p for p in (head, decisions) if p)


def is_against_ruling(category: Any) -> bool:
    return re.sub(r"[\W_]+", " ", str(category or "")).strip().lower().startswith(AGAINST_RULING)
