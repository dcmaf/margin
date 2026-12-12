"""Recheck open & held issues after edits (design 7.3, 8.4, 8.7, 9.3, 10.2, 11.1, Phase 3d).

- Starts with free re-anchoring across open + held issues: issues whose exact quote still
  matches unchanged text need no model call.
- Minimal tier: mechanical only (re-anchor + prose_metrics delta, e.g. 'phone: 16 -> 9').
- Whole / Windowed / Chunked tiers: batched calls (thinking OFF, one line per issue,
  parser stops at len(batch), unanswered issues stay marked `needs_recheck: True`).
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

from api.services import prose_metrics, review_templates
from api.services.review_service import CHARS_PER_TOKEN

RECHECK_BATCH_SIZE_BY_TIER: Dict[str, int] = {
    "whole": 8,
    "windowed": 8,
    "chunked": 4,
    "minimal": 0,
}

RECHECK_TOKENS_PER_ISSUE = 48
RECHECK_BASE_OUT_TOKENS = 64

_LINE_RE = re.compile(
    r"^\s*[-*]?\s*([A-Za-z0-9_.-]+)\s*\|\s*(yes|no|partly)\s*\|\s*(.+?)\s*$",
    re.IGNORECASE,
)


@dataclass
class RecheckVerdict:
    issue_id: str
    applies: str  # "yes" | "no" | "partly"
    reason: str


@dataclass
class RecheckPlan:
    unchanged: List[Dict[str, Any]] = field(default_factory=list)
    changed: List[Dict[str, Any]] = field(default_factory=list)
    mechanical_deltas: List[Dict[str, Any]] = field(default_factory=list)


def anchor_still_present(issue: Dict[str, Any], file_texts: Dict[str, str]) -> bool:
    """True when the issue's primary exact_quote still exists verbatim in the file."""
    chapter = (issue.get("chapter") or "").replace("\\", "/")
    quote = (issue.get("exact_quote") or "").strip()
    if not quote:
        return False
    text = file_texts.get(chapter)
    if text is None:
        # Suffix match fallback
        for k, v in file_texts.items():
            if k.endswith(chapter) or chapter.endswith(k):
                text = v
                break
    if text is None:
        return False
    return quote in text


def plan_recheck(
    issues: Sequence[Dict[str, Any]],
    held: Sequence[Dict[str, Any]],
    file_texts: Dict[str, str],
) -> RecheckPlan:
    """Partition open + held issues into unchanged (free skip) vs changed (needs check)."""
    plan = RecheckPlan()
    open_statuses = {"pending", "in_discussion", "affected", "stale"}
    candidates = [i for i in list(issues) + list(held) if i.get("status", "pending") in open_statuses]
    for item in candidates:
        if item.get("status") in ("affected", "stale") or not anchor_still_present(item, file_texts):
            plan.changed.append(item)
        else:
            plan.unchanged.append(item)
    return plan


MECHANICAL_CATEGORIES = {"repetition", "tics", "known_tic", "rhythm", "ai_pattern", "style"}


def _previous_metric_count(item: Dict[str, Any]) -> Optional[int]:
    metric = item.get("metric")
    if isinstance(metric, dict) and isinstance(metric.get("count"), int):
        return metric["count"]
    for field_name in ("title", "diagnosis"):
        m = re.search(r"×(\d+)", str(item.get(field_name) or ""))
        if m:
            return int(m.group(1))
    return None


def _count_occurrences(text: str, needle: str) -> int:
    clean = (needle or "").strip()
    if not clean:
        return 0
    pattern = r"\b" + re.escape(clean) + r"\b" if re.match(r"^[A-Za-z0-9']+$", clean) else re.escape(clean)
    return len(re.findall(pattern, text, flags=re.IGNORECASE))


def mechanical_recheck(
    items: Sequence[Dict[str, Any]],
    chapter_text: str,
    known_tics: Sequence[str] = (),
) -> List[Dict[str, Any]]:
    """Minimal-tier mechanical recheck: compute true metric deltas for repetition/tic issues (design 8.7)."""
    metrics = prose_metrics.compute_metrics(chapter_text, known_tics=list(known_tics))
    counts: Dict[str, int] = {}
    for group in (metrics.tics, metrics.repeated_phrases, metrics.repeated_words, metrics.repeated_openings):
        for entry in group:
            counts[entry.text.lower()] = entry.count

    updates: List[Dict[str, Any]] = []
    for item in items:
        quote = (item.get("exact_quote") or "").strip()
        cat = (item.get("category") or "").lower()
        if not quote or (cat not in MECHANICAL_CATEGORIES and not item.get("metric")):
            continue
        old_count = _previous_metric_count(item)
        if old_count is None:
            continue
        q_low = quote.lower()
        new_count = counts[q_low] if q_low in counts else _count_occurrences(chapter_text, quote)
        if new_count != old_count:
            note = f"{quote}: {old_count} → {new_count}"
            resolved = new_count == 0 or (q_low not in counts and new_count < old_count and new_count <= 2)
            updates.append({
                "issue_id": item["id"],
                "resolved": resolved,
                "note": note,
            })
    return updates


def recheck_output_budget(batch_size: int) -> int:
    """Hard max_tokens for one recheck batch (design 10.2: one line per issue)."""
    return max(96, RECHECK_BASE_OUT_TOKENS + batch_size * RECHECK_TOKENS_PER_ISSUE)


def build_recheck_prompt(
    batch: Sequence[Dict[str, Any]],
    file_texts: Dict[str, str],
    window_tokens: int,
) -> Tuple[str, str, int]:
    """Build `(system, user, max_tokens)` for a batched endpoint recheck call (design 8.4, 10.2)."""
    system = (
        "You are checking whether earlier editorial review issues still apply after the author edited the text. "
        "Output EXACTLY ONE LINE per issue in the format:\n"
        "<issue_id> | yes | <one-line reason>\n"
        "Use `yes` (still applies), `no` (fixed/no longer applies), or `partly` (partially fixed). "
        "No preamble, no extra commentary, no markdown fences."
    )
    max_tokens = recheck_output_budget(len(batch))
    # Reserve output + system + overhead from window_tokens
    avail_chars = max(1200, int((window_tokens - max_tokens - 400) * CHARS_PER_TOKEN))
    per_item_chars = max(240, avail_chars // max(1, len(batch)))

    blocks: List[str] = []
    for item in batch:
        chapter = (item.get("chapter") or "").replace("\\", "/")
        text = file_texts.get(chapter, "")
        quote = (item.get("exact_quote") or "").strip()
        snippet = ""
        if text:
            idx = text.find(quote) if quote else -1
            if idx != -1:
                lo = max(0, idx - per_item_chars // 3)
                hi = min(len(text), idx + len(quote) + per_item_chars // 3)
                snippet = text[lo:hi]
            else:
                snippet = text[: per_item_chars // 2]
        block = (
            f"ISSUE {item['id']} ({item.get('category', 'style')}): {item.get('diagnosis', '')}\n"
            f"ORIGINAL QUOTE: {quote or '(none)'}\n"
            f"CURRENT TEXT WINDOW:\n{snippet or '(file text unavailable)'}"
        )
        blocks.append(block[:per_item_chars])

    user = "\n\n---\n\n".join(blocks)
    return system, user, max_tokens


def parse_recheck_lines(raw: str, expected_ids: Sequence[str]) -> Tuple[List[RecheckVerdict], List[str]]:
    """Parse one line per issue, stopping at `len(expected_ids)` (design 10.2).

    Returns `(verdicts, unanswered_ids)` so cut-off issues stay marked `needs recheck`.
    """
    expected_set = set(expected_ids)
    seen: Dict[str, RecheckVerdict] = {}
    for line in (raw or "").splitlines():
        if len(seen) >= len(expected_ids):
            break
        m = _LINE_RE.match(line)
        if not m:
            continue
        iid, verdict, reason = m.group(1), m.group(2).lower(), m.group(3).strip()
        if iid in expected_set and iid not in seen:
            seen[iid] = RecheckVerdict(issue_id=iid, applies=verdict, reason=reason)
    verdicts = [seen[i] for i in expected_ids if i in seen]
    unanswered = [i for i in expected_ids if i not in seen]
    return verdicts, unanswered
