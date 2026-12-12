"""Endpoint passage-revision changesets and cross-file follow-ups (design 8.4, 8.7, 10.2).

- Bounds the target region to whole paragraphs covering the issue anchor (or selection),
  capped by capability tier (`whole`, `windowed`, `chunked`, `minimal`).
- Offers split-into-steps when a requested rewrite exceeds the tier's region limit.
- Builds a `PARAGRAPH_BEFORE` / `TARGET` / `PARAGRAPH_AFTER` revision prompt with output
  and thinking tokens budgeted strictly by region size (design 10.1, 10.2).
- Enforces the region-echo guard (rejects output that repeats TARGET unchanged).
- Splices the revision into the chapter using paragraph-level `difflib` opcodes so only
  the target region is touched.
- Locates candidate passages in another file for author-applied cross-file follow-ups.
"""
from __future__ import annotations

import difflib
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

from api.services.review_changesets import split_paras
from api.services.review_service import CHARS_PER_TOKEN

# Maximum target-region paragraphs per tier (design 8.4, 8.7)
TIER_MAX_PARAS: Dict[str, int] = {
    "whole": 12,
    "windowed": 6,
    "chunked": 3,
    "minimal": 1,
}

# Thinking tokens per target paragraph (budgeted by region size, NOT context window: design 10.2)
THINK_TOKENS_PER_PARA = 180
MIN_REVISION_OUT_TOKENS = 256
MAX_REVISION_OUT_TOKENS = 4096


@dataclass
class TargetRegion:
    start_para: int          # 0-based inclusive
    end_para: int            # 0-based exclusive
    before_para: str
    target_text: str
    after_para: str
    exceeds_tier: bool = False
    split_steps: List[str] = field(default_factory=list)


def _norm_ws(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip()).lower()


def _find_para_span(paras: Sequence[str], needle: str) -> Optional[Tuple[int, int]]:
    """Find the 0-based [start, end) paragraph indices containing `needle`."""
    if not paras or not needle.strip():
        return None
    full = "\n\n".join(paras)
    idx = full.find(needle.strip())
    if idx == -1:
        # Case/whitespace-insensitive fallback on first 60 chars
        head = _norm_ws(needle)[:60]
        if not head:
            return None
        for i, p in enumerate(paras):
            if head in _norm_ws(p):
                return (i, i + 1)
        return None

    end_idx = idx + len(needle.strip())
    pos = 0
    start_p, end_p = None, None
    for i, p in enumerate(paras):
        p_end = pos + len(p)
        if start_p is None and p_end >= idx:
            start_p = i
        if pos <= end_idx:
            end_p = i + 1
        pos = p_end + 2  # "\n\n"
    if start_p is None or end_p is None:
        return None
    return (start_p, max(start_p + 1, end_p))


def _expand_from_message(start: int, end: int, total: int, message: str, tier: str) -> Tuple[int, int]:
    """Honor explicit expansion requests like 'include the next two paragraphs' on Whole/Windowed."""
    if tier not in ("whole", "windowed"):
        return start, end
    m = re.search(r"next\s+(\d+|one|two|three|four)\s+paragraph", (message or "").lower())
    if not m:
        return start, end
    words = {"one": 1, "two": 2, "three": 3, "four": 4}
    extra = words.get(m.group(1), int(m.group(1)) if m.group(1).isdigit() else 0)
    return start, min(total, end + extra)


def _parse_step_range(message: str, total: int) -> Optional[Tuple[int, int]]:
    """Parse explicit split-step paragraph spans like 'Rewrite ¶4–¶6' or '¶4' (1-based)."""
    m = re.search(r"¶\s*(\d+)(?:\s*[–—-]\s*¶?\s*(\d+))?", message or "")
    if not m:
        return None
    s = max(0, int(m.group(1)) - 1)
    e = int(m.group(2)) if m.group(2) else s + 1
    if s >= total:
        return None
    return (s, min(total, max(s + 1, e)))


def extract_target_region(
    chapter_text: str,
    issue: Optional[Dict[str, Any]],
    selected_text: Optional[str],
    tier: str,
    message: str = "",
) -> Optional[TargetRegion]:
    """Locate the bounded paragraph target region and check tier limits (design 8.4, 8.7)."""
    paras = split_paras(chapter_text)
    if not paras:
        return None

    # Minimal tier only supports selection-based passage revision (design 8.7)
    if tier == "minimal" and not (selected_text and selected_text.strip()):
        return None

    span: Optional[Tuple[int, int]] = _parse_step_range(message, len(paras))
    if span is None and selected_text and selected_text.strip():
        span = _find_para_span(paras, selected_text)
    if span is None and issue:
        quotes: List[str] = []
        for a in issue.get("anchors") or []:
            q = (a.get("exact_quote") or a.get("exactQuote") or "").strip()
            if q:
                quotes.append(q)
        if not quotes and issue.get("exact_quote"):
            quotes.append(str(issue["exact_quote"]).strip())
        spans = [s for q in quotes if (s := _find_para_span(paras, q)) is not None]
        if spans:
            span = (min(s[0] for s in spans), max(s[1] for s in spans))
    if span is None:
        return None

    start, end = _expand_from_message(span[0], span[1], len(paras), message, tier)
    limit = TIER_MAX_PARAS.get(tier, 3)
    count = end - start
    exceeds = count > limit
    split_steps: List[str] = []
    if exceeds and limit > 0:
        for s in range(start, end, limit):
            e = min(end, s + limit)
            label = f"¶{s + 1}" if e - s == 1 else f"¶{s + 1}–¶{e}"
            split_steps.append(f"Rewrite {label}")
        end = start + limit

    before_para = paras[start - 1] if start > 0 else ""
    after_para = paras[end] if end < len(paras) else ""
    target_text = "\n\n".join(paras[start:end])
    return TargetRegion(
        start_para=start,
        end_para=end,
        before_para=before_para,
        target_text=target_text,
        after_para=after_para,
        exceeds_tier=exceeds,
        split_steps=split_steps,
    )


def revision_budgets(region: TargetRegion, thinking: bool) -> Tuple[int, int]:
    """Return `(max_output_tokens, think_tokens)` budgeted strictly by region size (design 10.2)."""
    target_tokens = max(64, int(len(region.target_text) / CHARS_PER_TOKEN))
    # Allow ~1.5x target length + small cushion for prose revision
    out_tokens = min(MAX_REVISION_OUT_TOKENS, max(MIN_REVISION_OUT_TOKENS, int(target_tokens * 1.6) + 128))
    para_count = max(1, region.end_para - region.start_para)
    think_tokens = min(1600, para_count * THINK_TOKENS_PER_PARA) if thinking else 0
    return out_tokens, think_tokens


def build_revision_prompt(
    region: TargetRegion,
    issue_summary: str,
    instruction: str,
    recent_context: str = "",
) -> Tuple[str, str]:
    """Build `(system, user)` prompt using PARAGRAPH_BEFORE / TARGET / PARAGRAPH_AFTER."""
    system = (
        "You are a fiction line editor revising a bounded passage. "
        "Rewrite ONLY the TARGET passage according to the author's instruction. "
        "Output ONLY the revised TARGET prose — no commentary, no markdown fences, "
        "no labels, and do not repeat PARAGRAPH_BEFORE or PARAGRAPH_AFTER. "
        "Preserve paragraph breaks and the story's voice."
    )
    parts: List[str] = []
    if issue_summary:
        parts.append(f"ISSUE:\n{issue_summary.strip()}")
    if recent_context:
        parts.append(f"THREAD CONTEXT:\n{recent_context.strip()}")
    parts.append(f"INSTRUCTION:\n{instruction.strip()}")
    if region.before_para:
        parts.append(f"PARAGRAPH_BEFORE (context only, do not repeat):\n{region.before_para}")
    parts.append(f"TARGET (rewrite this only):\n{region.target_text}")
    if region.after_para:
        parts.append(f"PARAGRAPH_AFTER (context only, do not repeat):\n{region.after_para}")
    return system, "\n\n".join(parts)


def clean_revision_output(raw: str) -> str:
    """Strip accidental code fences or leading TARGET: labels from model output."""
    text = (raw or "").strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if len(lines) >= 2 and lines[-1].strip() == "```":
            text = "\n".join(lines[1:-1]).strip()
    text = re.sub(r"^(?:REVISED\s+TARGET|TARGET)\s*:\s*\n?", "", text, flags=re.IGNORECASE).strip()
    return text


def is_region_echo(target_text: str, revised_text: str) -> bool:
    """Design 10.2 region-echo guard: reject output that repeats the target region unchanged."""
    cleaned = clean_revision_output(revised_text)
    if not cleaned:
        return True
    return _norm_ws(cleaned) == _norm_ws(target_text)


def splice_revision(chapter_text: str, region: TargetRegion, revised_text: str) -> Tuple[str, str]:
    """Splice `revised_text` into `chapter_text` touching only `region` via opcodes (design 8.4)."""
    paras = split_paras(chapter_text)
    cleaned = clean_revision_output(revised_text)
    new_paras = split_paras(cleaned)
    before_region = paras[region.start_para:region.end_para]
    sm = difflib.SequenceMatcher(None, before_region, new_paras, autojunk=False)
    spliced_region: List[str] = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            spliced_region.extend(before_region[i1:i2])
        else:
            spliced_region.extend(new_paras[j1:j2])
    after_paras = list(paras[:region.start_para]) + spliced_region + list(paras[region.end_para:])
    before_norm = "\n\n".join(paras)
    after_norm = "\n\n".join(after_paras)
    return before_norm, after_norm


# ---------------------------------------------------------------------------
# Author-applied cross-file follow-ups (design 8.4)
# ---------------------------------------------------------------------------

def locate_followup_passages(file_path: str, file_text: str, query: str, max_hits: int = 5) -> List[Dict[str, Any]]:
    """Locate candidate paragraphs in `file_text` matching `query` for a cross-file follow-up."""
    paras = split_paras(file_text)
    if not paras:
        return []
    q_norm = _norm_ws(query)
    tokens = [t for t in re.findall(r"[a-z0-9']+", q_norm) if len(t) >= 3]
    scored: List[Tuple[float, int, str]] = []
    for idx, para in enumerate(paras):
        p_norm = _norm_ws(para)
        score = 0.0
        if q_norm and q_norm in p_norm:
            score += 10.0
        if tokens:
            hits = sum(1 for tok in set(tokens) if tok in p_norm)
            score += hits / len(set(tokens)) * 5.0
        if score > 0:
            scored.append((score, idx, para))
    scored.sort(key=lambda x: (-x[0], x[1]))
    results: List[Dict[str, Any]] = []
    for _score, idx, para in scored[:max_hits]:
        results.append({
            "file": file_path,
            "paragraph_index": idx,
            "snippet": para[:240] + ("…" if len(para) > 240 else ""),
            "prefix": paras[idx - 1][-60:] if idx > 0 else "",
            "exact_quote": para,
            "suffix": paras[idx + 1][:60] if idx + 1 < len(paras) else "",
        })
    return results
