"""Deterministic ranking of review findings (design 9.2). Pure: no I/O, no model calls.

Margin finds broadly and presents narrowly: findings are deduplicated, scored by severity,
template section weight and overlap with the author's focus, spread across paragraphs, and
split into the presented queue (with `priority` 1..N) and the held list.
"""
from __future__ import annotations

import copy
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

SEVERITY_RANK = {"minor": 1, "major": 2, "critical": 3}
SEVERITY_SCORE = 100.0
WEIGHT_SCORE = 10.0
FOCUS_SCORE = 5.0
MAX_FOCUS_HITS = 3
MAX_PER_PARAGRAPH = 2
MAX_PER_PARAGRAPH_CATEGORY = 1
SPAN_KINDS = ("span", "passage")

_FOCUS_STOP = frozenset(
    "about above after also been before being between both could does doing each from have having here "
    "into more most other over same should some such than that their them then there these they this "
    "those through under very what when where which while with would your please check watch look".split()
)


@dataclass
class RankResult:
    presented: List[Dict[str, Any]]
    held: List[Dict[str, Any]]
    funnel: Dict[str, int]

    def to_dict(self) -> Dict[str, Any]:
        return {"presented": self.presented, "held": self.held, "funnel": self.funnel}


@dataclass
class _Cand:
    issue: Dict[str, Any]
    order: int                       # input order, the last tie-break
    file: str
    quote: str                       # normalized primary quote
    window: str                      # normalized prefix + quote + suffix
    start: Optional[int] = None
    end: Optional[int] = None
    score: float = 0.0
    merged: List[str] = field(default_factory=list)


# ---------------------------------------------------------------------------
# Normalization
# ---------------------------------------------------------------------------

def _norm(text: str) -> str:
    text = (text or "").replace("’", "'").replace("“", '"').replace("”", '"')
    return re.sub(r"\s+", " ", text).strip().lower()


def _anchors(issue: Dict[str, Any]) -> List[Dict[str, Any]]:
    anchors = issue.get("anchors")
    if isinstance(anchors, list) and anchors:
        return anchors
    if issue.get("exact_quote"):
        return [{
            "file": issue.get("chapter") or "", "prefix": issue.get("prefix") or "",
            "exact_quote": issue.get("exact_quote") or "", "suffix": issue.get("suffix") or "",
            "role": "primary",
        }]
    return []


def _severity(issue: Dict[str, Any]) -> str:
    sev = str(issue.get("severity") or "minor").lower()
    return sev if sev in SEVERITY_RANK else "minor"


def _locate(anchor: Dict[str, Any], text: Optional[str]) -> Tuple[Optional[int], Optional[int]]:
    quote = anchor.get("exact_quote") or ""
    offset = anchor.get("offset")
    if isinstance(offset, int) and offset >= 0:
        return offset, offset + len(quote)
    if not text or not quote:
        return None, None
    prefix = anchor.get("prefix") or ""
    hit = text.find(prefix + quote) if prefix else -1
    if hit >= 0:
        return hit + len(prefix), hit + len(prefix) + len(quote)
    hit = text.find(quote)
    return (hit, hit + len(quote)) if hit >= 0 else (None, None)


def _candidate(issue: Dict[str, Any], order: int, text: Optional[str]) -> _Cand:
    issue["anchors"] = _anchors(issue)
    issue["severity"] = _severity(issue)
    issue.setdefault("kind", "span")
    first = issue["anchors"][0] if issue["anchors"] else {}
    start, end = _locate(first, text) if issue["kind"] in SPAN_KINDS else (None, None)
    return _Cand(
        issue=issue, order=order, file=str(first.get("file") or issue.get("chapter") or ""),
        quote=_norm(first.get("exact_quote") or ""),
        window=_norm(" ".join([first.get("prefix") or "", first.get("exact_quote") or "", first.get("suffix") or ""])),
        start=start, end=end,
    )


# ---------------------------------------------------------------------------
# Scoring
# ---------------------------------------------------------------------------

def _focus_terms(text: str) -> set:
    words = re.findall(r"[a-z][a-z']{3,}", _norm(text))
    return {w.rstrip("s") for w in words if w not in _FOCUS_STOP}


def _section_key(issue: Dict[str, Any]) -> str:
    return str(issue.get("section") or issue.get("category") or "")


def _score(c: _Cand, weights: Dict[str, float], focus: set) -> float:
    issue = c.issue
    weight = weights.get(_section_key(issue), weights.get(str(issue.get("category") or ""), 1.0))
    hits = 0
    if focus:
        blob = " ".join(str(issue.get(k) or "") for k in ("title", "diagnosis", "category", "section", "group"))
        hits = len(focus & _focus_terms(f"{blob} {c.quote}"))
    return SEVERITY_RANK[issue["severity"]] * SEVERITY_SCORE + float(weight) * WEIGHT_SCORE + min(hits, MAX_FOCUS_HITS) * FOCUS_SCORE


def _sort_key(c: _Cand) -> Tuple[Any, ...]:
    pos = c.start if c.start is not None else float("inf")
    return (-c.score, pos, str(c.issue.get("title") or ""), str(c.issue.get("id") or ""), c.order)


# ---------------------------------------------------------------------------
# Deduplication
# ---------------------------------------------------------------------------

def _same_place(a: _Cand, b: _Cand) -> bool:
    """Overlapping spans; without positions, the same context window (or one inside the other)."""
    if a.file != b.file:
        return False
    if None not in (a.start, a.end, b.start, b.end):
        return a.start < max(b.end, b.start + 1) and b.start < max(a.end, a.start + 1)
    if not a.quote or not b.quote:
        return False
    if a.window == b.window:
        return True
    quotes_meet = a.quote in b.window and b.quote in a.window
    return quotes_meet and (a.window in b.window or b.window in a.window)


def _absorb(keep: _Cand, other: _Cand) -> None:
    keep.merged.append(str(other.issue.get("id") or ""))
    keep.merged.extend(other.merged)
    if SEVERITY_RANK[other.issue["severity"]] > SEVERITY_RANK[keep.issue["severity"]]:
        keep.issue["severity"] = other.issue["severity"]


def _merge_overlaps(cands: List[_Cand]) -> List[_Cand]:
    """Span/passage findings at the same place merge into the best-scored one."""
    kept: List[_Cand] = []
    for c in sorted(cands, key=_sort_key):
        if c.issue["kind"] in SPAN_KINDS:
            host = next((k for k in kept if k.issue["kind"] in SPAN_KINDS and _same_place(k, c)), None)
            if host is not None:
                _absorb(host, c)
                continue
        kept.append(c)
    return kept


def _pattern_key(c: _Cand) -> Optional[Tuple[str, str, str]]:
    if c.issue["kind"] not in SPAN_KINDS or not c.quote:
        return None
    pattern = _norm(str(c.issue.get("pattern") or "")) or c.quote
    return c.file, str(c.issue.get("category") or ""), pattern


def _chapter_issue(group: List[_Cand]) -> _Cand:
    """One chapter-kind issue whose anchors are every location of a repeated pattern."""
    best = group[0]
    anchors = []
    for i, c in enumerate(sorted(group, key=lambda g: (g.start if g.start is not None else float("inf"), g.order))):
        anchor = dict(c.issue["anchors"][0])
        anchor["role"] = "primary" if i == 0 else "occurrence"
        anchors.append(anchor)
    issue = best.issue
    issue["kind"] = "chapter"
    issue["anchors"] = anchors
    issue["title"] = f"{issue.get('title') or issue.get('category') or 'Pattern'} (×{len(group)})"
    issue.pop("suggested_replacement", None)
    merged = _Cand(issue=issue, order=best.order, file=best.file, quote=best.quote, window="",
                   start=None, end=None, score=best.score, merged=list(best.merged))
    for other in group[1:]:
        _absorb(merged, other)
    return merged


def _merge_patterns(cands: List[_Cand]) -> List[_Cand]:
    """The same pattern found at several places becomes one chapter issue with many anchors."""
    groups: Dict[Tuple[str, str, str], List[_Cand]] = {}
    out: List[_Cand] = []
    for c in sorted(cands, key=_sort_key):
        key = _pattern_key(c)
        if key is None:
            out.append(c)
        else:
            groups.setdefault(key, []).append(c)
    for group in groups.values():
        out.append(group[0] if len(group) == 1 else _chapter_issue(group))
    return out


def _dedupe(cands: List[_Cand]) -> List[_Cand]:
    return _merge_patterns(_merge_overlaps(cands))


# ---------------------------------------------------------------------------
# Selection
# ---------------------------------------------------------------------------

def _paragraph(c: _Cand, text: Optional[str]) -> Optional[Tuple[Any, ...]]:
    if c.issue["kind"] not in SPAN_KINDS:
        return None
    if text is not None and c.start is not None:
        return ("line", c.file, text.count("\n", 0, c.start))
    return ("quote", c.file, c.window or c.quote)


def _mirror_legacy(issue: Dict[str, Any]) -> None:
    first = issue["anchors"][0] if issue.get("anchors") else None
    if first:
        issue["chapter"] = first.get("file") or issue.get("chapter") or ""
        for key in ("prefix", "exact_quote", "suffix"):
            issue[key] = first.get(key) or ""


def _select(ranked: List[_Cand], show: int, text: Optional[str]) -> Tuple[List[_Cand], List[_Cand]]:
    presented: List[_Cand] = []
    held: List[_Cand] = []
    per_para: Dict[Any, int] = {}
    per_para_cat: Dict[Any, int] = {}
    for c in ranked:
        para = _paragraph(c, text)
        cat_key = (para, str(c.issue.get("category") or ""))
        crowded = para is not None and (
            per_para.get(para, 0) >= MAX_PER_PARAGRAPH or per_para_cat.get(cat_key, 0) >= MAX_PER_PARAGRAPH_CATEGORY
        )
        if len(presented) >= show or crowded:
            c.issue["held_reason"] = "diversity" if crowded and len(presented) < show else "rank"
            held.append(c)
            continue
        presented.append(c)
        if para is not None:
            per_para[para] = per_para.get(para, 0) + 1
            per_para_cat[cat_key] = per_para_cat.get(cat_key, 0) + 1
    return presented, held


def _finish(c: _Cand, placement: str) -> Dict[str, Any]:
    issue = c.issue
    issue["placement"] = placement
    if c.merged:
        issue["merged_ids"] = [m for m in c.merged if m]
    _mirror_legacy(issue)
    return issue


def rank_findings(
    findings: List[Dict[str, Any]],
    *,
    show: int,
    min_severity: str,
    section_weights: Dict[str, float],
    focus_text: str = "",
    text: Optional[str] = None,
) -> RankResult:
    """Rank, dedupe and split findings into presented (priority 1..N) and held.

    `text` (the target chapter) lets paragraphs and overlaps come from real positions;
    without it they come from each anchor's quote and context. Input dicts are not modified.
    """
    floor = SEVERITY_RANK.get(str(min_severity or "minor").lower(), 1)
    focus = _focus_terms(focus_text or "")
    cands = [_candidate(copy.deepcopy(f), i, text) for i, f in enumerate(findings or [])]
    for c in cands:
        c.score = _score(c, section_weights or {}, focus)
    deduped = _dedupe(cands)
    ranked = sorted(deduped, key=_sort_key)
    below = [c for c in ranked if SEVERITY_RANK[c.issue["severity"]] < floor]
    for c in below:
        c.issue["held_reason"] = "below_severity"
    eligible = [c for c in ranked if SEVERITY_RANK[c.issue["severity"]] >= floor]
    presented, held = _select(eligible, max(0, int(show)), text)
    out_presented = []
    for priority, c in enumerate(presented, start=1):
        c.issue["priority"] = priority
        c.issue.pop("held_reason", None)
        out_presented.append(_finish(c, "queue"))
    out_held = [_finish(c, "held") for c in held + below]
    funnel = {
        "found": len(cands), "deduped": len(deduped), "presented": len(out_presented),
        "held": len(out_held), "below_severity": len(below),
    }
    return RankResult(presented=out_presented, held=out_held, funnel=funnel)
