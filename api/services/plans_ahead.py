"""What later chapters are planned to do, for a review that judges a chapter as part of a story, and what
such a review's letter hands on to planning.

A chapter leaves things open on purpose. Without the plans, a reviewer takes each of them for a fault. It
gets the next chapter's Purpose and Outline, the Purpose of those after it, and the story arc's threads.
Background stays out: a reviewer who knows a motive stops noticing that the page doesn't show it.
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Sequence, Tuple

from api.services import plan_rulings, review_runs
from api.services.harness_privacy import IsPrivate, drop_private_lines, quotes_private
from api.services.plan_docs import Plan
from api.services.plan_draft import outline_beats, section_items
from api.services.scene_search import natural_key

BLOCK_MAX_CHARS = 8000
ITEM_CHARS = 700
MAX_LATER = 6
#: The letter section that lists what a chapter leaves open, and how many chapters back planning looks for one
CARRIED_KEY, CARRIED_LABEL = "carried", "Carried forward"
MAX_CHAPTERS_BACK = 3
MAX_RUNS_READ = 20
CARRIED_CHARS = 3000
HIDDEN = "(planned, but hidden here because it is explicit)"

INTRO = (
    "PLANS AHEAD: what the author plans for later chapters. These are intentions, not events: never cite one as "
    "something the story has established, and where a later chapter is already written, the chapter is what counts.\n"
    "- Something this chapter leaves open is not a fault when a line below picks it up. Do not record it as a finding, and "
    "do not ask for it to be settled here.\n"
    "- It is worth a finding when this chapter gives away early what a line below saves for later, contradicts it, or "
    "leaves out something a planned scene needs the reader to know already. Say in the finding which chapter needs it.\n"
    "- A line marked as hidden is planned too. Before you call something unplanned, consider whether it could be there; if "
    "it could, say which plan to check.\n"
    "- Judge what is on the page. A plan does not make an unclear moment clear.\n"
)
LEFT_OPEN_INTRO = (
    "LEFT OPEN BY EARLIER CHAPTERS, from the latest review letter on each. The chapter may have changed since, so check "
    "it. Leave out what a plan or the story arc already settles, and what belongs to a later chapter than this one. If "
    "something here is still open and this plan is the place for it, ask about it:"
)


# ---------------------------------------------------------------------------
# For a review
# ---------------------------------------------------------------------------

def later_plans(plans: Sequence[Plan], target: str) -> List[Plan]:
    """The plans whose chapters all come after `target`, nearest first."""
    if not target:
        return []
    here = natural_key(target)
    found = [p for p in plans if p.chapters and not p.is_arc and p.status.lower() != "dropped"
             and all(natural_key(c) > here for c in p.chapters)]
    return sorted(found, key=lambda p: min(natural_key(c) for c in p.chapters))


def _clip(text: str) -> str:
    line = plan_rulings.one_line(text)
    return line if len(line) <= ITEM_CHARS else line[:ITEM_CHARS - 1].rstrip() + "…"


def _plan_lines(plan: Plan, with_outline: bool) -> List[str]:
    parts = plan_rulings.sections_of(plan_rulings.read_plan(plan.path))
    status = f", {plan.status}" if plan.status else ""
    purpose = _clip(" ".join(parts.get("purpose", "").split())) or plan.title
    lines = [f"- {', '.join(plan.chapters)} ({plan.path}{status})", f"  - purpose: {purpose}"]
    if with_outline:
        beats = outline_beats(parts.get("outline", ""))
        lines += [f"  - planned beat {n}: {_clip(beat)}" for n, beat in enumerate(beats, 1)]
    return lines


def _lines(target: str) -> List[str]:
    """Everything a review of `target` could be told, most useful first."""
    plans = plan_rulings.readable_plans()
    later = later_plans(plans, target)[:MAX_LATER]
    lines = _plan_lines(later[0], True) if later else []
    for plan in later[1:]:
        lines += _plan_lines(plan, False)
    for arc in (p for p in plans if p.is_arc):
        threads = plan_rulings.sections_of(plan_rulings.read_plan(arc.path)).get("threads to pay off", "")
        lines += [f"- Story arc, to pay off: {_clip(item)}" for item in section_items(threads)]
    return lines


def _hidden(line: str) -> str:
    """A line a harness must not see, with only its place left: dropping it whole would make what it plans
    look unplanned."""
    label, sep, _ = line.partition(": ")
    return f"{label}{sep}{HIDDEN}"


def _public(lines: List[str], target: str, is_private: IsPrivate) -> List[str]:
    if is_private is None:
        return lines
    private = plan_rulings.private_text_of(target, is_private)
    if private is None:
        return []                        # nothing to compare with, so nothing is known to be safe
    return [_hidden(line) if is_private(line) or quotes_private(line, private) else line for line in lines]


def _left_out(count: int) -> str:
    return (f"({count} {'line was' if count == 1 else 'lines were'} left out here, so something missing from this list "
            "may still be planned.)")


def ahead_note(target: str, max_chars: int = BLOCK_MAX_CHARS, is_private: IsPrivate = None) -> str:
    """The plans for later chapters as a review's prompt lists them, or "" when there are none or no room.
    `is_private` hides the text of lines a filtered harness must not see."""
    try:
        lines = _lines(target) if target else []
    except (OSError, ValueError) as e:
        print(f"[Plans ahead] Could not read the plans: {type(e).__name__}")
        return ""
    if not lines:
        return ""
    kept, room = [], max_chars - len(INTRO) - len(_left_out(len(lines))) - 1
    for line in _public(lines, target, is_private):
        if len(line) + 1 > room:
            break
        kept.append(line)
        room -= len(line) + 1
    missing = len(lines) - len(kept)
    if not kept:
        return ""
    return INTRO + "\n".join(kept + ([_left_out(missing)] if missing else []))


# ---------------------------------------------------------------------------
# For planning
# ---------------------------------------------------------------------------

def carried_section(letter: str) -> str:
    """The body of a letter's Carried forward section, or ""."""
    heading = re.compile(rf"^#{{1,6}}\s*\**{re.escape(CARRIED_LABEL)}\**\s*:?\s*$", re.IGNORECASE | re.MULTILINE)
    match = heading.search((letter or "").replace("\r\n", "\n"))
    if not match:
        return ""
    rest = (letter or "").replace("\r\n", "\n")[match.end():]
    return re.split(r"^#{1,6}\s", rest, maxsplit=1, flags=re.MULTILINE)[0].strip()


def _newest_carried(runs: Sequence[Dict[str, Any]]) -> str:
    """The section from the newest review of a chapter that has one."""
    for entry in runs[:MAX_RUNS_READ]:
        try:
            body = carried_section(review_runs.get_run(entry["run_id"])["summary_markdown"])
        except (OSError, ValueError) as e:
            print(f"[Plans ahead] Skipped an unreadable review: {type(e).__name__}")
            continue
        if body:
            return body
    return ""


def _reviewed_before(chapters: Sequence[str]) -> List[Tuple[str, List[Dict[str, Any]]]]:
    """(chapter, its reviews newest first) for chapters before all of `chapters`, the nearest first."""
    limit = min((natural_key(c) for c in chapters), default=None)
    by_chapter: Dict[str, List[Dict[str, Any]]] = {}
    for run in review_runs.list_runs():
        target = str(run.get("target") or "")
        if target and (limit is None or natural_key(target) < limit):
            by_chapter.setdefault(target, []).append(run)
    return sorted(by_chapter.items(), key=lambda item: natural_key(item[0]), reverse=True)


def left_open_note(chapters: Sequence[str], is_private: IsPrivate = None) -> str:
    """What the letters on the chapters before `chapters` left open, for an interview about their plan, or "".
    Without chapters (a story arc), the last ones reviewed."""
    try:
        reviewed = _reviewed_before(chapters)[:MAX_CHAPTERS_BACK]
    except (OSError, ValueError) as e:
        print(f"[Plans ahead] Could not list the reviews: {type(e).__name__}")
        return ""
    blocks = []
    for chapter, runs in reviewed:
        body = drop_private_lines(_newest_carried(runs)[:CARRIED_CHARS], is_private).strip()
        if body:
            blocks.append(f"{chapter}:\n{body}")
    return "\n\n".join([LEFT_OPEN_INTRO, *blocks]) if blocks else ""
