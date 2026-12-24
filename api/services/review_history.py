"""What the author already settled in earlier reviews of the same file.

Every review run starts from a clean slate, so without this a new run raises again what the author
applied, resolved or dismissed last time. Two uses: `settled_block` lists those findings in the
prompt, and `is_repeat` lets Margin hold back the ones a model raises anyway.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from difflib import SequenceMatcher
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from api.services import review_runs
from api.services.harness_privacy import private_paragraphs, quotes_private

SETTLED_STATUSES = ("applied", "resolved", "dismissed")
MAX_RUNS = 30
MAX_LISTED = 60
SETTLED_MAX_CHARS = 14000
QUOTE_CHARS = 110
DETAIL_CHARS = 150

# Quotes shorter than this can occur many times, so the words around them must match too
SHORT_QUOTE = 20
MIN_CONTAINED_SHARE = 0.5
MIN_SIMILARITY = 0.85
MIN_DIAGNOSIS_OVERLAP = 0.3
PART_DIAGNOSIS_OVERLAP = 0.4
MIN_TERMS = 3   # diagnoses shorter than this say too little to compare

SETTLED_INTRO = (
    "ALREADY SETTLED (the author dealt with these findings from earlier reviews of this text). Do not raise the "
    "same problem about the same passage again, in other words or under another category, and do not reopen it in "
    "a letter. A different problem in the same passage is still worth a finding:"
)

_STOP = frozenset(
    "about after again already also because been before being could does from have here into just like more most "
    "only other over same should some than that their them then there these they this those through very what "
    "when where which while will with would reader sentence line passage scene chapter paragraph".split()
)


@dataclass(frozen=True)
class SettledIssue:
    status: str
    category: str
    section: str
    template_id: str
    file: str
    wordings: Tuple[str, ...]      # the passage as quoted, and as rewritten (raw text)
    prefix: str
    suffix: str
    diagnosis: str
    note: str
    metric: Dict[str, Any]


# ---------------------------------------------------------------------------
# Loading
# ---------------------------------------------------------------------------

def _norm(text: Any) -> str:
    text = str(text or "").replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
    return re.sub(r"\s+", " ", text).strip().lower()


def _wordings(issue: Dict[str, Any]) -> Tuple[str, ...]:
    raw = [issue.get("exact_quote"), issue.get("source_quote")]
    if issue.get("status") != "dismissed":
        raw.append(issue.get("suggested_replacement"))
    return tuple(dict.fromkeys(str(q).strip() for q in raw if str(q or "").strip()))


def _settled(issue: Dict[str, Any], run: Dict[str, Any]) -> SettledIssue:
    resolution = issue.get("resolution")
    metric = issue.get("metric")
    return SettledIssue(
        status=str(issue["status"]), category=_norm(issue.get("category")), section=str(issue.get("section") or ""),
        template_id=str(run.get("template_id") or ""), file=str(issue.get("chapter") or run.get("target") or ""),
        wordings=_wordings(issue), prefix=str(issue.get("prefix") or ""), suffix=str(issue.get("suffix") or ""),
        diagnosis=str(issue.get("diagnosis") or issue.get("title") or ""),
        note=str(resolution.get("note") or "") if isinstance(resolution, dict) else "",
        metric=metric if isinstance(metric, dict) else {},
    )


def load_settled(target: str, exclude_run: str = "") -> List[SettledIssue]:
    """Settled findings from earlier runs on `target`, newest run first. Unreadable runs are skipped:
    a review must be able to start without its history."""
    try:
        entries = [r for r in review_runs.list_runs() if r.get("target") == target and r["run_id"] != exclude_run]
    except (OSError, ValueError) as e:
        print(f"[Review] Could not list earlier reviews: {type(e).__name__}")
        return []
    out: List[SettledIssue] = []
    for entry in entries[:MAX_RUNS]:
        try:
            run = review_runs.get_run(entry["run_id"])
        except (OSError, ValueError) as e:
            print(f"[Review] Skipped an unreadable earlier review: {type(e).__name__}")
            continue
        out += [_settled(i, run["run"]) for i in run["issues"] + run["held"]
                if isinstance(i, dict) and i.get("status") in SETTLED_STATUSES]
    return out


# ---------------------------------------------------------------------------
# Matching
# ---------------------------------------------------------------------------

def _same_context(issue: Dict[str, Any], old: SettledIssue) -> bool:
    before, old_before = _norm(issue.get("prefix"))[-10:], _norm(old.prefix)[-10:]
    after, old_after = _norm(issue.get("suffix"))[:10], _norm(old.suffix)[:10]
    return bool((before and before == old_before) or (after and after == old_after))


def _same_passage(issue: Dict[str, Any], old: SettledIssue) -> bool:
    quote = _norm(issue.get("exact_quote"))
    for wording in map(_norm, old.wordings):
        short, long = sorted((quote, wording), key=len)
        if not short:
            continue
        if len(short) < SHORT_QUOTE:
            if short == long and _same_context(issue, old):
                return True
            continue
        share = len(short) / len(long)
        if share >= MIN_CONTAINED_SHARE and short in long:
            return True
        if share >= MIN_SIMILARITY - 0.15 and SequenceMatcher(None, quote, wording, autojunk=False).ratio() >= MIN_SIMILARITY:
            return True
    return False


def _terms(text: str) -> set:
    return {w[:6] for w in re.findall(r"[a-z']{4,}", _norm(text)) if w not in _STOP}


def _part_of_passage(issue: Dict[str, Any], old: SettledIssue) -> bool:
    """One quote is any part of the other: weaker than `_same_passage`, so the diagnosis must agree more."""
    quote = _norm(issue.get("exact_quote"))
    return any(min(len(quote), len(w)) >= SHORT_QUOTE and (quote in w or w in quote) for w in map(_norm, old.wordings))


def _diagnosis_overlap(issue: Dict[str, Any], old: SettledIssue) -> float:
    new_terms, old_terms = _terms(str(issue.get("diagnosis") or "")), _terms(old.diagnosis)
    smaller = min(len(new_terms), len(old_terms))
    return len(new_terms & old_terms) / smaller if smaller >= MIN_TERMS else 0.0


def _same_problem(issue: Dict[str, Any], old: SettledIssue, template_id: str) -> bool:
    if old.template_id == template_id and old.section and old.section == issue.get("section"):
        return True
    if old.category and old.category == _norm(issue.get("category")):
        return True
    return _diagnosis_overlap(issue, old) >= MIN_DIAGNOSIS_OVERLAP


def _same_metric(issue: Dict[str, Any], old: SettledIssue) -> bool:
    """A counted finding repeats a settled one unless the count has grown since."""
    metric = issue["metric"]
    if metric.get("kind") != old.metric.get("kind"):
        return False
    if metric.get("kind") == "sentence_run":   # a place in the text, not a tally
        return _same_passage(issue, old)
    count, before = metric.get("count"), old.metric.get("count")
    grown = isinstance(count, int) and isinstance(before, int) and count > before
    return _norm(metric.get("text")) == _norm(old.metric.get("text")) and not grown


def is_repeat(issue: Dict[str, Any], settled: Sequence[SettledIssue], template_id: str) -> bool:
    """Whether the author already settled this finding: same passage and same kind of problem."""
    file = str(issue.get("chapter") or "")
    counted = isinstance(issue.get("metric"), dict) and bool(issue["metric"].get("kind"))
    for old in settled:
        if old.file != file:
            continue
        if counted or old.metric.get("kind"):
            if counted and old.metric.get("kind") and _same_metric(issue, old):
                return True
        elif _same_passage(issue, old) and _same_problem(issue, old, template_id):
            return True
        elif _part_of_passage(issue, old) and _diagnosis_overlap(issue, old) >= PART_DIAGNOSIS_OVERLAP:
            return True
    return False


# ---------------------------------------------------------------------------
# Prompt text
# ---------------------------------------------------------------------------

def _clip(text: str, limit: int) -> str:
    text = re.sub(r"\s+", " ", text).strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _where(old: SettledIssue, full_text: str) -> Tuple[Optional[int], str]:
    """(position in the file, the wording found there); (None, first wording) once it is rewritten."""
    for wording in old.wordings:
        pos = full_text.find(wording)
        if pos >= 0:
            return pos, wording
    return None, old.wordings[0] if old.wordings else ""


def _block_at(text: str, pos: int) -> str:
    """The text around `pos` between two blank lines."""
    end = text.find("\n\n", pos)
    return text[text.rfind("\n\n", 0, pos) + 1:len(text) if end < 0 else end]


def _line(old: SettledIssue, full_text: str, is_private: Optional[Callable[[str], bool]]) -> str:
    pos, wording = _where(old, full_text)
    place = f"paragraph {full_text.count(chr(10), 0, pos) + 1}" if pos is not None else "since rewritten"
    outcome = f"{old.status}: {_clip(old.note, DETAIL_CHARS)}" if old.note else old.status
    line = f'- "{_clip(wording, QUOTE_CHARS)}" ({place}) | {old.category}: {_clip(old.diagnosis, DETAIL_CHARS)} | {outcome}'
    if is_private is not None and (pos is None or is_private(f"{wording} {old.diagnosis} {old.note}")
                                   or is_private(_block_at(full_text, pos))
                                   or quotes_private([old.diagnosis, old.note], private_paragraphs(full_text, is_private))):
        return f"- {place} | {old.category} | {old.status}"
    return line


def settled_block(settled: Sequence[SettledIssue], full_text: str, max_chars: int = SETTLED_MAX_CHARS,
                  under_review: Optional[str] = None, is_private: Optional[Callable[[str], bool]] = None) -> str:
    """The prompt list of settled findings, or "" when there are none.

    Passages still in the text come first, since only those can be raised again word for word.
    `under_review` (a selection or scenes) leaves out findings from elsewhere in the file.
    `is_private` marks text that must not reach a filtered harness: lines about a paragraph that has
    any, or about words that are no longer there to check, give place and category only.
    """
    pool = [o for o in settled if o.wordings and not o.metric.get("kind")]   # Margin finds the counted ones itself
    if under_review is not None:
        pool = [o for o in pool if any(w in under_review for w in o.wordings)]
    pool.sort(key=lambda o: _where(o, full_text)[0] is None)   # stable: newest first within each half
    lines: List[str] = []
    seen, used = set(), len(SETTLED_INTRO)
    for old in pool:
        line = _line(old, full_text, is_private)
        key = (_norm(_where(old, full_text)[1]), old.category)
        if key in seen:
            continue
        if len(lines) >= MAX_LISTED or used + len(line) + 1 > max_chars:
            break
        seen.add(key)
        lines.append(line)
        used += len(line) + 1
    return "\n".join([SETTLED_INTRO] + lines) if lines else ""
