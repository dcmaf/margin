"""Recount one mechanical finding (repetition, rhythm, hedges) against the chapter's current text.

Pure: no I/O. The finding's id is a hash of chapter, category and the counted key, so the same
finding is found again in a fresh `metrics_to_findings` run. Still flagged: it gets the fresh
count and occurrences (locations the author kept stay kept). No longer flagged: the count is
reported so the issue can be resolved.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence

from api.services import prose_metrics

# Characters of an occurrence's prefix / suffix compared when carrying a kept mark over
KEPT_CONTEXT_CHARS = 12
# Kinds whose count can be redone with a plain search once they fall below their threshold
# (sentence openings are recounted by opening_count instead)
SEARCHABLE_KINDS = ("word", "phrase", "tic", "hedge")


@dataclass
class RecountResult:
    flagged: bool
    previous_count: Optional[int]
    count: Optional[int]
    threshold: Optional[int]
    # Fields to store on the issue (anchors, metric, title, diagnosis); empty when nothing changes
    fields: Dict[str, Any] = field(default_factory=dict)

    @property
    def note(self) -> str:
        if self.count is None:
            return "No longer flagged by Margin's count."
        before = f"{self.previous_count} → " if self.previous_count is not None else ""
        level = f", flagged at {self.threshold}" if self.flagged and self.threshold else ""
        if not self.flagged and self.threshold:
            level = f", under the limit of {self.threshold}"
        return f"Recounted: {before}{self.count} use{'' if self.count == 1 else 's'}{level}."


def _metric(issue: Dict[str, Any]) -> Dict[str, Any]:
    metric = issue.get("metric")
    return metric if isinstance(metric, dict) else {}


def is_recountable(issue: Dict[str, Any]) -> bool:
    return issue.get("origin") == "mechanical" and bool(_metric(issue).get("kind"))


def _context_key(anchor: Dict[str, Any]) -> tuple:
    quote = str(anchor.get("exact_quote") or "").lower()
    prefix = str(anchor.get("prefix") or "").strip()[-KEPT_CONTEXT_CHARS:].lower()
    suffix = str(anchor.get("suffix") or "").strip()[:KEPT_CONTEXT_CHARS].lower()
    return quote, prefix, suffix


def carry_kept(old: Sequence[Dict[str, Any]], new: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Fresh anchors, with `kept` set where an old kept anchor had the same words around it."""
    kept = [_context_key(a) for a in old if a.get("kept")]
    out = []
    for anchor in new:
        a = dict(anchor)
        key = _context_key(a)
        hit = next((k for k in kept if k[0] == key[0] and (k[1] == key[1] or k[2] == key[2])), None)
        if hit is not None:
            kept.remove(hit)
            a["kept"] = True
        out.append(a)
    return out


def _search_count(text: str, needle: str) -> Optional[int]:
    clean = (needle or "").strip()
    if not clean:
        return None
    escaped = r"\s+".join(re.escape(part) for part in clean.split())
    return len(re.findall(r"(?<![\w'’])" + escaped + r"(?![\w'’])", text, flags=re.IGNORECASE))


def _unflagged_count(kind: str, text: str, key_text: str) -> Optional[int]:
    """The count of a finding that fell below its threshold, where it can be redone exactly."""
    if kind == "opening":
        return prose_metrics.opening_count(text, key_text) if key_text.strip() else None
    return _search_count(text, key_text) if kind in SEARCHABLE_KINDS else None


def recount_issue(
    issue: Dict[str, Any],
    chapter_text: str,
    *,
    hedge_words: Sequence[str] = (),
    known_tics: Sequence[str] = (),
) -> RecountResult:
    """Recount `issue` in `chapter_text` (its own chapter). Raises ValueError for model findings."""
    if not is_recountable(issue):
        raise ValueError("Only findings Margin counted can be recounted.")
    metric = _metric(issue)
    kind, key_text = str(metric.get("kind")), str(metric.get("text") or "")
    previous = metric.get("count") if isinstance(metric.get("count"), int) else None
    # The finding's own hedge or tic is always checked, even when the template is gone
    hedges = list(hedge_words) + ([key_text] if kind == "hedge" and key_text else [])
    tics = list(known_tics) + ([key_text] if kind == "tic" and key_text else [])
    text = prose_metrics.normalize_text(chapter_text)
    metrics = prose_metrics.compute_metrics(text, hedge_words=hedges, known_tics=tics)
    chapter = str(issue.get("chapter") or "")
    fresh = next((f for f in prose_metrics.metrics_to_findings(metrics, chapter, text) if f["id"] == issue.get("id")), None)
    if fresh is None:
        count = _unflagged_count(kind, text, key_text)
        threshold = metric.get("threshold") if isinstance(metric.get("threshold"), int) else None
        fields = {"metric": {**metric, "count": count}} if count is not None else {}
        return RecountResult(False, previous, count, threshold, fields)
    new_metric = fresh["metric"]
    fields = {
        "anchors": carry_kept(issue.get("anchors") or [], fresh["anchors"]),
        "metric": new_metric,
        "title": fresh["title"],
        "diagnosis": fresh["diagnosis"],
    }
    return RecountResult(True, previous, new_metric.get("count"), new_metric.get("threshold"), fields)
