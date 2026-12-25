"""Applying several suggested fixes together, and undoing one (docs/design/review-automation.md, section 2).

Each fix is its own changeset, linked by a `batch_id`, so that it can be undone alone. Margin
compares text by paragraph, so a batch takes one fix per paragraph. Fixes are written one after
another, and each is checked against the chapter as the ones before it left it.
"""
from __future__ import annotations

import re
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Dict, Iterator, List, Optional, Sequence, Tuple

from api.services import review_changesets as cs
from api.services import review_risk, review_runs, review_suggest
from api.services.passage_place import Beside, place_shown
from api.services.suggestion_writer import Author, has_suggestion, locate_suggestion, risk_of, target_of

#: Stale findings are left out: their passage has already changed
APPLICABLE_STATUSES = ("pending", "in_discussion", "affected")
MAX_FIXES = 200

GONE = "It is no longer in this review."
CLOSED = "It isn't open any more."
REWORDED = "Its suggestion changed after you opened the list."
MOVED = "You've changed this passage since."
UNSURE = "These words are in the chapter more than once, and Margin couldn't tell which ones you meant."
SAME_PARAGRAPH = "Another fix in this paragraph was applied first."
NEXT_TO_CUT = "The paragraph next to it was cut. Look at this one again first."
NOT_SAVED = "The file couldn't be saved."

#: What is left of a line when all its words were cut: a list marker, a quote mark, empty emphasis
_EMPTY_LINE = re.compile(r"[\s>*+_-]*(?:\d+[.)])?\s*")

Blocks = Tuple[int, int]  # first and last paragraph, counted as changesets split them


@dataclass(frozen=True)
class Ticked:
    """A fix the author ticked, as the window showed it."""
    issue_id: str
    risk: str
    wording: Tuple[str, str, str]  # action, quote, replacement
    #: The text beside a cut, which the editor finds its place by
    cut_context: Optional[Dict[str, Any]] = None
    #: The text around the passage the window showed, which tells it from others with the same words
    beside: Optional[Beside] = None


@dataclass
class BatchResult:
    batch_id: str
    applied: List[Dict[str, Any]] = field(default_factory=list)   # the changesets
    skipped: List[Dict[str, str]] = field(default_factory=list)
    #: Every file as it was before the batch, and as it is now
    files: Dict[str, Tuple[str, str]] = field(default_factory=dict)

    def skip(self, issue_id: str, reason: str) -> None:
        self.skipped.append({"issue_id": issue_id, "reason": reason})


@dataclass(frozen=True)
class _Claim:
    place: review_suggest.Target  # in the file as it was before the batch
    blocks: Blocks
    whole: bool  # the paragraphs were cut


def splice(target: review_suggest.Target, replacement: str) -> str:
    """The text with the fix made. A line that a cut leaves empty goes too, with one blank line in its place."""
    left, right = target.text[:target.start], target.text[target.end:]
    if replacement:
        return left + replacement + right
    start, end = left.rfind("\n") + 1, right.find("\n")
    end = len(right) if end < 0 else end
    if not _EMPTY_LINE.fullmatch(left[start:] + right[:end]):
        return left + right
    above, below = left[:start], right[end:]
    if not above.strip():
        return above + below.lstrip("\n")
    if not below.strip():
        return above.rstrip("\n") + "\n"
    if above.endswith("\n\n") and below.startswith("\n\n"):
        return above.rstrip("\n") + "\n\n" + below.lstrip("\n")
    return above + below[1:]


def _blocks(target: review_suggest.Target) -> Blocks:
    last = max(target.start, target.end - 1)
    return target.text.count("\n\n", 0, target.start), target.text.count("\n\n", 0, last)


def _cuts_whole(target: review_suggest.Target, issue: Dict[str, Any]) -> bool:
    return not _replacement(issue) and not any(part.strip() for part in (
        target.text[target.block_span[0]:target.start], target.text[target.end:target.block_span[1]]))


def _replacement(issue: Dict[str, Any]) -> str:
    return "" if issue.get("suggestion_action") == "cut" else str(issue.get("suggested_replacement") or "")


def wording_of(issue: Dict[str, Any]) -> Tuple[str, str, str]:
    """What the author saw: a cut's replacement is always empty, and older suggestions name no action."""
    action = "cut" if issue.get("suggestion_action") == "cut" else "replace"
    return action, str(issue.get("exact_quote") or ""), _replacement(issue)


def _collision(claim: _Claim, claims: Sequence[_Claim]) -> str:
    lo, hi = claim.blocks
    for other in claims:
        if lo <= other.blocks[1] and hi >= other.blocks[0]:
            return SAME_PARAGRAPH
        if claim.whole and other.whole and (lo == other.blocks[1] + 1 or hi == other.blocks[0] - 1):
            return NEXT_TO_CUT
    return ""


def _risk_problem(issue: Dict[str, Any], seen: str, target_file: str, author: Author, place: review_suggest.Target) -> str:
    """Why the fix may not go in with a batch: it is High, or riskier than when the author ticked it."""
    now = risk_of(issue, target_file, author, place)
    because = f": {'; '.join(now['risk_reasons'])}" if now["risk_reasons"] else ""
    if (issue.get("risk_override") or now["risk"]) == "high":
        return f"It is High risk now{because}."
    levels = review_risk.LEVELS
    if seen not in levels or levels.index(now["risk"]) > levels.index(seen):
        return f"Its risk went up to {now['risk'].capitalize()}{because}."
    return ""


class _Batch:
    def __init__(self, run_id: str):
        run = review_runs.get_run(run_id)
        self.run_id = run_id
        self.issues = {i["id"]: i for i in run["issues"]}
        self.target_file = target_of(run)
        self.author = Author.of(self.target_file)
        self.claims: Dict[str, List[_Claim]] = {}
        #: By file: its text after the fixes so far, and each one's old start and change in length
        self.texts: Dict[str, str] = {}
        self.shifts: Dict[str, List[Tuple[int, int]]] = {}
        self.result = BatchResult(f"bat_{uuid.uuid4().hex[:10]}")

    def _claim_of(self, ticked: Ticked) -> Tuple[Optional[_Claim], str]:
        """The place of a fix, or why it has none."""
        issue = self.issues[ticked.issue_id]
        located = locate_suggestion(issue)
        if located is None:
            return None, MOVED
        target = place_shown(located, ticked.beside)
        if target is None:
            return None, UNSURE
        return _Claim(target, _blocks(target), _cuts_whole(target, issue)), ""

    def _place_now(self, place: review_suggest.Target) -> Optional[review_suggest.Target]:
        """Where a place is after the fixes so far; None when the file was changed by something else."""
        expected = self.texts.get(place.path, place.text)
        text = cs.read_text(place.path)
        if text is None or text.rstrip("\n") != expected.rstrip("\n"):
            return None
        by = sum(change for start, change in self.shifts.get(place.path, ()) if start < place.start)
        return review_suggest.Target(place.path, text, place.start + by, place.end + by)

    def _problem(self, ticked: Ticked) -> str:
        issue = self.issues.get(ticked.issue_id)
        if issue is None:
            return GONE
        if issue.get("status") not in APPLICABLE_STATUSES:
            return CLOSED
        if not has_suggestion(issue) or wording_of(issue) != ticked.wording:
            return REWORDED
        return ""

    def run(self, fixes: Sequence[Ticked]) -> BatchResult:
        # Where each fix is before anything is written, so that paragraphs keep their numbers
        places: Dict[str, _Claim] = {}
        wanted: List[Ticked] = []
        for ticked in {f.issue_id: f for f in fixes}.values():
            problem = self._problem(ticked)
            claim = None
            if not problem:
                claim, problem = self._claim_of(ticked)
            if claim is None:
                self.result.skip(ticked.issue_id, problem)
                continue
            places[ticked.issue_id] = claim
            wanted.append(ticked)
        for ticked in wanted:
            claim = places[ticked.issue_id]
            path = claim.place.path
            problem = _collision(claim, self.claims.get(path, ())) or self._apply(ticked, claim)
            if problem:
                self.result.skip(ticked.issue_id, problem)
            else:
                self.claims.setdefault(path, []).append(claim)
        return self.result

    def _apply(self, ticked: Ticked, claim: _Claim) -> str:
        """Write one fix; "" when it is in, else why not."""
        issue = self.issues[ticked.issue_id]
        target = self._place_now(claim.place)
        if target is None:
            return MOVED
        problem = _risk_problem(issue, ticked.risk, self.target_file, self.author, target)
        if problem:
            return problem
        after = splice(target, _replacement(issue))
        try:
            manifest = cs.apply_fix(self.run_id, issue["id"], target.path, target.text, after, {
                "batch_id": self.result.batch_id, "prior_status": issue["status"], "replacement": _replacement(issue),
                "risk": issue.get("risk_override") or issue.get("risk") or ticked.risk,
            })
        except (OSError, ValueError) as e:
            print(f"[Review] A fix could not be written: {type(e).__name__}")
            return NOT_SAVED
        self._mark_applied(ticked)
        self.result.applied.append(manifest)
        first = self.result.files.get(target.path, (target.text, ""))[0]
        self.result.files[target.path] = (first, after)
        self.texts[target.path] = after
        self.shifts.setdefault(target.path, []).append((claim.place.start, len(after) - len(target.text)))
        return ""

    def _mark_applied(self, ticked: Ticked) -> None:
        cut = {"cut_context": ticked.cut_context} if ticked.wording[0] == "cut" else {}
        try:
            review_runs.update_issue(self.run_id, ticked.issue_id, {"status": "applied", **cut})
        except OSError as e:  # the text is changed, so the batch goes on and reports the fix as applied
            print(f"[Review] Could not mark a finding as applied: {type(e).__name__}")


def apply_fixes(run_id: str, fixes: Sequence[Ticked]) -> BatchResult:
    """Apply the ticked fixes in the order given. Raises WorkspaceBusy while a thread is writing."""
    with cs.exclusive_write("Applying fixes"):
        return _Batch(run_id).run(fixes[:MAX_FIXES])


def undo_fix(run_id: str, cs_id: str) -> cs.UndoResult:
    """Take one fix out again and put its finding back in the queue, unless the paragraph was edited since."""
    with cs.exclusive_write("Undoing a fix"):
        return cs.undo_fix(run_id, cs_id, lambda manifest: _reopened(run_id, manifest))


@contextmanager
def _reopened(run_id: str, manifest: Dict[str, Any]) -> Iterator[None]:
    """Reopens the finding before its fix is taken out, so that a failure here leaves the chapter alone;
    a failure to write the chapter closes it again."""
    issue_id, prior = str(manifest.get("issue_id") or ""), manifest.get("prior_status")
    status = prior if prior in APPLICABLE_STATUSES else "pending"
    was = next((i for i in review_runs.get_run(run_id)["issues"] if i["id"] == issue_id), None)
    if was is None:
        print("[Review] The finding of an undone fix is no longer in its review.")
    else:
        review_runs.update_issue(run_id, issue_id, {"status": status, "cut_context": None})
    try:
        yield
    except OSError:
        if was is not None:
            _close_again(run_id, was)
        raise


def _close_again(run_id: str, was: Dict[str, Any]) -> None:
    try:
        review_runs.update_issue(run_id, was["id"], {"status": was["status"], "cut_context": was.get("cut_context")})
    except OSError as e:
        print(f"[Review] Could not close a finding again: {type(e).__name__}")
