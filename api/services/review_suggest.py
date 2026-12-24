"""One finding, one prompt: what a suggestion prompt says, how its answer is read, and the checks
it must pass before the author sees it (docs/design/review-automation.md, section 1).

Pure: no model calls and no file access, apart from the `read` callables passed in.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from api.services.prose_metrics import nearby_repeats
from api.services.review_pipeline import merge_composed
from api.services.review_runs import SUGGESTION_ACTIONS
from api.services.review_service import (
    _HARNESS_PLACEHOLDER_RE,
    _canon,
    _extract_json_objects,
    derive_prefix_suffix,
    diff_revision,
    locate_refine_target,
    number_sentences,
)
from api.services.review_templates import render_template
from api.services.review_threads import FACT_CHECK

CHANGES = ("grammar", "stock_phrase", "filler", "restated", "rhythm", "voice", "image", "dialogue", "fact",
           "motive", "structure")
#: What a written suggestion sets on its issue, beside the replacement and its span
DECISION_FIELDS = ("suggestion_action", "suggestion_reason", "change", "restates")
MAX_ALTERNATIVES = 2
MAX_REASON_CHARS = 600
MAX_RESTATES_CHARS = 600

PASSAGE_CHANGED = "the passage changed before the suggestion was ready."
_CLOSING = ".,;:!?…)]”’"


# ---------------------------------------------------------------------------
# The finding's place in the text
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Target:
    """The words a finding is about, in its file as it is now."""
    path: str
    text: str
    start: int
    end: int

    @property
    def flagged(self) -> str:
        return self.text[self.start:self.end]

    @property
    def paragraph(self) -> Tuple[int, int]:
        """The line (or lines) the flagged words are on: Margin's paragraph."""
        end = self.text.find("\n", self.end)
        return self.text.rfind("\n", 0, self.start) + 1, len(self.text) if end < 0 else end


def _primary(issue: Dict[str, Any]) -> Dict[str, Any]:
    first = (issue.get("anchors") or [None])[0]
    return first if isinstance(first, dict) else issue


def issue_file(issue: Dict[str, Any]) -> str:
    return str(_primary(issue).get("file") or issue.get("chapter") or "")


def locate(issue: Dict[str, Any], path: str, text: str) -> Optional[Target]:
    anchor = _primary(issue)
    span = locate_refine_target(text, str(anchor.get("exact_quote") or ""), str(anchor.get("prefix") or ""),
                                str(anchor.get("suffix") or ""))
    return Target(path, text, *span) if span else None


def others_in_paragraph(issue: Dict[str, Any], issues: Sequence[Dict[str, Any]], target: Target) -> List[str]:
    """Titles of the run's other findings in the same paragraph, so that two fixes don't collide."""
    lo, hi = target.paragraph
    titles = []
    for other in issues:
        if other.get("id") == issue.get("id") or issue_file(other) != issue_file(issue):
            continue
        place = locate(other, target.path, target.text)
        if place and place.start < hi and place.end > lo:
            titles.append(str(other.get("title") or other.get("category") or "Issue"))
    return titles


# ---------------------------------------------------------------------------
# The prompt
# ---------------------------------------------------------------------------

def without_replacement(issue: Dict[str, Any]) -> Dict[str, Any]:
    """A finding the reviewer recorded with a fix: the fix becomes an idea for the suggestion prompt."""
    out = dict(issue)
    idea = str(out.pop("suggested_replacement", None) or "").strip()
    out.pop("alternatives", None)
    if idea and not _HARNESS_PLACEHOLDER_RE.search(idea):
        out["suggestion_idea"] = idea
    return out


def build_prompt(template: str, briefing: str, issue: Dict[str, Any], target: Target,
                 others: Sequence[str] = (), bridge: bool = False) -> str:
    lo, hi = target.paragraph
    return render_template(template, {
        "briefing": briefing, "bridge": "yes" if bridge else "", "paragraph": target.text[lo:hi],
        "flagged": target.flagged, "others": "\n".join(f"- {t}" for t in others),
        "idea": str(issue.get("suggestion_idea") or ""), "fact_check": FACT_CHECK,
    })


def retry_prompt(problem: str) -> str:
    return (f"That answer can't be used: {problem}\n\nFix that and answer again with the same JSON object, "
            "complete. If no wording avoids the problem, choose `cut` or `discuss` instead.")


# ---------------------------------------------------------------------------
# The answer
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Decision:
    action: str
    passage: str = ""
    revised: str = ""
    alternatives: Tuple[str, ...] = ()
    reason: str = ""
    change: str = ""
    restates: Optional[Dict[str, str]] = None


def _text(value: Any) -> str:
    return value.replace("\r\n", "\n").strip() if isinstance(value, str) else ""


def _restates(value: Any) -> Optional[Dict[str, str]]:
    if isinstance(value, str):
        value = {"quote": value}
    if not isinstance(value, dict):
        return None
    quote = _text(value.get("quote") or value.get("exact_quote"))[:MAX_RESTATES_CHARS]
    file = _text(value.get("file")).replace("\\", "/").lstrip("/")
    return {"exact_quote": quote, "file": file} if quote else None


def parse_decision(raw: str) -> Optional[Decision]:
    """The last complete decision in the agent's answer, or None."""
    clean = re.sub(r"<think>[\s\S]*?</think>", "", raw or "", flags=re.IGNORECASE)
    for obj in reversed(_extract_json_objects(clean, "action")):
        action = _text(obj.get("action")).lower()
        if action not in SUGGESTION_ACTIONS:
            continue
        change = _text(obj.get("change")).lower()
        alternatives = obj.get("alternatives") if isinstance(obj.get("alternatives"), list) else []
        return Decision(
            action=action, passage=_text(obj.get("passage")), revised=_text(obj.get("revised")),
            alternatives=tuple(a for a in map(_text, alternatives) if a)[:MAX_ALTERNATIVES],
            reason=re.sub(r"\s+", " ", _text(obj.get("reason")))[:MAX_REASON_CHARS],
            change=change if change in CHANGES else "", restates=_restates(obj.get("restates")),
        )
    return None


# ---------------------------------------------------------------------------
# The checks
# ---------------------------------------------------------------------------

@dataclass
class Checked:
    """The issue fields of a usable answer, or the problem with it (for the retry and the author)."""
    fields: Dict[str, Any] = field(default_factory=dict)
    problem: str = ""


def _occurrences(text: str, needle: str) -> List[int]:
    """Where `needle` is in `text`; straight and curly quotes, and dashes, count as the same."""
    text, needle = _canon(text), _canon(needle)
    found, at = [], text.find(needle) if needle else -1
    while at >= 0:
        found.append(at)
        at = text.find(needle, at + 1)
    return found


def _find_passage(target: Target, passage: str) -> Optional[Tuple[int, int]]:
    """The passage inside the finding's paragraph; the occurrence nearest the flagged words."""
    lo, hi = target.paragraph
    places = [lo + at for at in _occurrences(target.text[lo:hi], passage)]
    if not places:
        return None
    start = min(places, key=lambda at: max(target.start - (at + len(passage)), at - target.end, 0))
    return start, start + len(passage)


def _missing_passage(target: Target, passage: str) -> str:
    if not passage:
        return "`passage` is empty."
    if _occurrences(target.text, passage):
        return "`passage` is outside the paragraph the issue is in."
    return "`passage` isn't in the paragraph word for word."


def _wording_problem(target: Target, lo: int, hi: int, revised: str, final: bool = False) -> str:
    if not revised:
        return "`revised` is empty; choose `cut` to remove the words."
    if _HARNESS_PLACEHOLDER_RE.search(revised):
        return "the new wording contains a content-filter placeholder instead of prose."
    if revised == target.text[lo:hi]:
        return "the new wording is the same as the passage."
    repeats = nearby_repeats(target.text, lo, hi, revised, single_words=not final)
    if repeats:
        listed = ", ".join(f"“{r}”" for r in repeats[:4])
        return f"the new wording repeats {listed}, which the chapter already uses close by."
    return ""


def _span(target: Target, start: int, end: int, replacement: str) -> Dict[str, str]:
    prefix, suffix = derive_prefix_suffix(number_sentences(target.path, target.text), start, end)
    return {"prefix": prefix, "exact_quote": target.text[start:end], "suffix": suffix,
            "suggested_replacement": replacement}


def _replace_span(target: Target, lo: int, hi: int, revised: str) -> Dict[str, str]:
    """Only the words that change, as the review's other suggestions show them."""
    start, end, replacement = diff_revision(target.text[lo:hi], revised) or (0, hi - lo, revised)
    return _span(target, lo + start, lo + end, replacement)


def _cut_span(target: Target, lo: int, hi: int) -> Dict[str, str]:
    """The passage with the one space that would be left over, so cutting it leaves clean text and
    putting the quote back restores the text exactly."""
    text, (p_lo, p_hi) = target.text, target.paragraph
    space_before = lo > p_lo and text[lo - 1] == " "
    space_after = hi < p_hi and text[hi] == " "
    if space_after and (space_before or lo == p_lo):
        hi += 1
    elif space_before and (hi == p_hi or text[hi] in _CLOSING):
        lo -= 1
    return _span(target, lo, hi, "")


def _alternatives(target: Target, lo: int, hi: int, decision: Decision, chosen: Dict[str, str]) -> List[Dict[str, str]]:
    """The other wordings that pass the same checks; the rest are left out without a retry."""
    out: List[Dict[str, str]] = []
    for wording in decision.alternatives:
        if _wording_problem(target, lo, hi, wording):
            continue
        span = _replace_span(target, lo, hi, wording)
        if span != chosen and span not in out:
            out.append(span)
    return out


def _find_restated(restates: Optional[Dict[str, str]], target: Target, lo: int, hi: int,
                   read: Callable[[str], Optional[str]]) -> Optional[Dict[str, Any]]:
    """`restates` with whether its words are in the file it names, outside the passage itself."""
    if not restates:
        return None
    file = restates["file"] or target.path
    if file == target.path:
        texts = [target.text[:lo], target.text[hi:]]
    else:
        texts = [read(file) or ""]
    return {"file": file, "exact_quote": restates["exact_quote"],
            "found": any(_occurrences(t, restates["exact_quote"]) for t in texts)}


def _decision_fields(decision: Decision, restates: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    return {"suggestion_action": decision.action, "suggestion_reason": decision.reason,
            "change": decision.change, "restates": restates}


def check(decision: Optional[Decision], target: Target, read: Callable[[str], Optional[str]],
          final: bool = False) -> Checked:
    """`read` gives another file's text (None when it can't be read), to look up restated words.

    In a `final` answer (the retry) one repeated word no longer counts: it is often what the scene
    is about, and worth asking about once but not worth losing the suggestion for."""
    if decision is None:
        return Checked(problem="it has no JSON object with an `action` of replace, cut or discuss.")
    if decision.action == "discuss":
        fields = {**_decision_fields(decision), "suggested_replacement": ""}
        return Checked(fields) if decision.reason else Checked(problem="`reason` doesn't say what has to be decided first.")
    place = _find_passage(target, decision.passage)
    if place is None:
        return Checked(problem=_missing_passage(target, decision.passage))
    lo, hi = place
    if decision.action == "replace":
        problem = _wording_problem(target, lo, hi, decision.revised, final)
        if problem:
            return Checked(problem=problem)
        span = _replace_span(target, lo, hi, decision.revised)
    else:
        span = _cut_span(target, lo, hi)
    return Checked({
        **_decision_fields(decision, _find_restated(decision.restates, target, lo, hi, read)),
        **span, "chapter": target.path, "alternatives": _alternatives(target, lo, hi, decision, span),
    })


# ---------------------------------------------------------------------------
# The issue
# ---------------------------------------------------------------------------

def with_suggestion(issue: Dict[str, Any], fields: Dict[str, Any]) -> Dict[str, Any]:
    """The issue with a checked answer; `discuss` leaves its highlighted words as they are."""
    base = {k: v for k, v in issue.items() if k not in ("suggestion_error", "alternatives", "history", "history_index")}
    out = merge_composed(base, fields) if "exact_quote" in fields else dict(base, suggested_replacement="")
    out.update({k: fields[k] for k in DECISION_FIELDS if fields.get(k)})
    return out


def without_suggestion(issue: Dict[str, Any], reason: str) -> Dict[str, Any]:
    """The issue as shown when no suggestion could be written, with why."""
    return dict(issue, suggestion_error=f"No suggestion written: {reason}")
