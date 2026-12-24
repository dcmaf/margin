"""Endpoint thread context (design 8.4): rebuilt every turn within the tier's budget.

Priority order: the briefing (issue, anchors, decisions from other threads), the anchored passage
with a window sized to the tier, the rolling thread summary, then the most recent turns that
still fit. The author's new message always goes in. Everything here is pure: callers pass the
texts in and get the prompt, its sections (for shared-part logging) and the budget out.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

from api.services.review_service import CHARS_PER_TOKEN, estimate_tokens

WINDOW_MARGIN = 0.95
HISTORY_THRESHOLD = 0.85            # same trimming rule as _build_chat_messages
PASSAGE_SHARE = {"whole": 0.7, "windowed": 0.45, "chunked": 0.3, "minimal": 0.25}
BRIEFING_SHARE = 0.35
RULINGS_CUT_NOTE = "Some of your rulings for this chapter didn't fit the context window."
SCENE_LIST_SHARE = 0.12
REPLY_CLIP_CHARS = 1_500
SUMMARY_EVERY = 6                   # unsummarized turns that trigger a summary call
SUMMARY_KEEP_RECENT = 2             # turns left out of a summary so they stay verbatim
SUMMARY_OUT_TOKENS = 400
SMALL_TIERS = ("chunked", "minimal")


@dataclass
class ThreadBudget:
    window: int
    thinking: bool
    out_tokens: int
    think_tokens: int
    budget_tokens: int

    def to_dict(self, used_tokens: int) -> Dict[str, Any]:
        return {"window": self.window, "budget_tokens": self.budget_tokens,
                "allowance": self.out_tokens + self.think_tokens, "used": used_tokens}


def thread_budget(window: int, thinking: bool, system_chars: int) -> ThreadBudget:
    """Input tokens available once the answer, thinking and system prompt are reserved."""
    out = max(256, min(900, window // 10))
    think = min(1500, window // 8) if thinking else 0
    budget = int(window * WINDOW_MARGIN) - out - think - estimate_tokens(system_chars)
    return ThreadBudget(window, thinking, out, think, max(0, budget))


# ---------------------------------------------------------------------------
# Passage window
# ---------------------------------------------------------------------------

def paragraph_spans(text: str) -> List[Tuple[int, int]]:
    spans = []
    for m in re.finditer(r"\S(?:.*?\S)?(?=\n[ \t]*\n|\s*\Z)", text, flags=re.DOTALL):
        spans.append((m.start(), m.end()))
    return spans


def locate_anchor(text: str, anchor: Dict[str, Any]) -> Optional[Tuple[int, int]]:
    quote = str(anchor.get("exact_quote") or "")
    if not quote:
        return None
    prefix = str(anchor.get("prefix") or "")
    suffix = str(anchor.get("suffix") or "")
    for before, after in ((prefix, suffix), (prefix, ""), ("", suffix)):
        if not before and not after:
            continue
        idx = text.find(before + quote + after)
        if idx >= 0:
            start = idx + len(before)
            return start, start + len(quote)
    idx = text.find(quote)
    return (idx, idx + len(quote)) if idx >= 0 else None


def _para_index(spans: Sequence[Tuple[int, int]], pos: int) -> int:
    """The paragraph containing `pos` (or the next one, for a position in a blank gap)."""
    for i, (_, end) in enumerate(spans):
        if pos < end:
            return i
    return len(spans) - 1


def anchored_paragraphs(text: str, anchors: Sequence[Dict[str, Any]], file: str) -> Optional[Tuple[int, int]]:
    """(first, last) paragraph index covering this file's located anchors, or None."""
    spans = paragraph_spans(text)
    if not spans:
        return None
    found = []
    for a in anchors:
        if (a.get("file") or file) != file:
            continue
        loc = locate_anchor(text, a)
        if loc:
            found.extend([_para_index(spans, loc[0]), _para_index(spans, max(loc[0], loc[1] - 1))])
    return (min(found), max(found)) if found else None


def passage_window(text: str, anchors: Sequence[Dict[str, Any]], file: str, max_chars: int) -> Tuple[str, Optional[Tuple[int, int]]]:
    """Whole paragraphs around the anchors, widened alternately before and after within `max_chars`.

    Returns ("", None) when no anchor is found in `text`."""
    spans = paragraph_spans(text)
    hit = anchored_paragraphs(text, anchors, file)
    if hit is None or max_chars <= 0:
        return "", None
    lo, hi = hit

    def size(a: int, b: int) -> int:
        return spans[b][1] - spans[a][0]

    if size(lo, hi) > max_chars:
        # A long multi-paragraph span: keep the primary anchor's paragraph, clipped if need be
        hi = lo
    while True:
        grew = False
        if lo > 0 and size(lo - 1, hi) <= max_chars:
            lo, grew = lo - 1, True
        if hi < len(spans) - 1 and size(lo, hi + 1) <= max_chars:
            hi, grew = hi + 1, True
        if not grew:
            break
    body = text[spans[lo][0]: spans[hi][1]]
    if len(body) > max_chars:
        body = body[:max_chars].rstrip() + " […]"
    lead = "[…]\n\n" if lo > 0 else ""
    tail = "\n\n[…]" if hi < len(spans) - 1 else ""
    return f"{lead}{body}{tail}", (lo, hi)


def scene_outline(text: str, max_chars: int, skip: Optional[Tuple[int, int]] = None) -> str:
    """One line per scene (heading and opening words) for the parts of the chapter not quoted."""
    from api.services.scene_search import split_scenes
    lines: List[str] = []
    used = 0
    for scene in split_scenes(text):
        opening = re.split(r"(?<=[.!?])\s", re.sub(r"\s+", " ", scene.text).strip(), maxsplit=1)[0]
        label = scene.heading or f"Scene {scene.ordinal}"
        line = f"- {label}: {opening[:100]}{'…' if len(opening) > 100 else ''}"
        if used + len(line) + 1 > max_chars:
            break
        lines.append(line)
        used += len(line) + 1
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# History and summary
# ---------------------------------------------------------------------------

def _clip(text: str, limit: int) -> str:
    text = (text or "").strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def render_turn(turn: Dict[str, Any], clip: int = REPLY_CLIP_CHARS) -> str:
    parts = []
    if turn.get("selected_text"):
        parts.append(f"(selection: \"{_clip(turn['selected_text'], 200)}\")")
    parts.append(f"AUTHOR: {_clip(turn.get('message') or '', clip)}")
    reply = turn.get("reply") or ""
    if reply:
        parts.append(f"EDITOR: {_clip(reply, clip)}")
    return "\n".join(parts)


def unsummarized(turns: Sequence[Dict[str, Any]], summary: Optional[Dict[str, Any]]) -> List[Dict[str, Any]]:
    upto = int((summary or {}).get("upto") or 0)
    return [t for t in turns if int(t.get("turn") or 0) > upto]


def fit_history(turns: Sequence[Dict[str, Any]], max_chars: int) -> Tuple[str, int]:
    """Most recent turns that fit, oldest first; returns (text, how many were left out)."""
    kept: List[str] = []
    used = 0
    for turn in reversed(list(turns)):
        block = render_turn(turn)
        if used + len(block) + 2 > max_chars:
            break
        kept.append(block)
        used += len(block) + 2
    return "\n\n".join(reversed(kept)), len(turns) - len(kept)


def summary_text(summary: Optional[Dict[str, Any]]) -> str:
    if not summary:
        return ""
    return (
        "CONVERSATION SUMMARY (older turns):\n"
        f"DECISIONS: {summary.get('decisions') or 'none'}\n"
        f"REJECTED: {summary.get('rejected') or 'none'}\n"
        f"CONSTRAINTS: {summary.get('constraints') or 'none'}"
    )


_FIELD = re.compile(r"^\s*\**\s*(DECISIONS|REJECTED|CONSTRAINTS)\s*\**\s*:\s*(.*)$", re.IGNORECASE)


def parse_summary(text: str) -> Optional[Dict[str, str]]:
    """The three labeled fields; None unless DECISIONS and REJECTED are both present."""
    fields: Dict[str, str] = {}
    current: Optional[str] = None
    for line in (text or "").splitlines():
        m = _FIELD.match(line)
        if m:
            current = m.group(1).lower()
            fields[current] = m.group(2).strip()
        elif current and line.strip():
            fields[current] = f"{fields[current]} {line.strip()}".strip()
    if "decisions" not in fields or "rejected" not in fields:
        return None
    fields.setdefault("constraints", "none")
    return {k: _clip(v, 1200) for k, v in fields.items() if k in ("decisions", "rejected", "constraints")}


def summary_plan(turns: Sequence[Dict[str, Any]], summary: Optional[Dict[str, Any]], overflowed: bool) -> Optional[int]:
    """The turn number a new summary should cover up to, or None when no summary is due."""
    pending = unsummarized(turns, summary)
    if len(pending) <= SUMMARY_KEEP_RECENT:
        return None
    if not overflowed and len(pending) < SUMMARY_EVERY:
        return None
    return int(pending[-1 - SUMMARY_KEEP_RECENT].get("turn") or 0) or None


def summary_user_prompt(summary: Optional[Dict[str, Any]], turns: Sequence[Dict[str, Any]], upto: int, max_chars: int) -> str:
    """Previous summary plus the turns it now has to absorb (newest kept when they overflow)."""
    absorb = [t for t in unsummarized(turns, summary) if int(t.get("turn") or 0) <= upto]
    transcript, _ = fit_history(absorb, max(500, max_chars - len(summary_text(summary)) - 200))
    previous = summary_text(summary) or "PREVIOUS SUMMARY: none"
    return f"{previous}\n\nTURNS TO ADD:\n{transcript}\n\nWrite the three fields now."


# ---------------------------------------------------------------------------
# Assembly
# ---------------------------------------------------------------------------

@dataclass
class ThreadPrompt:
    system: str
    user: str
    sections: List[Tuple[str, str, bool]]   # (role, text, shared) in prompt order
    budget: ThreadBudget
    tier: str
    used_tokens: int
    passage: str = ""
    history_dropped: int = 0
    notes: List[str] = field(default_factory=list)

    @property
    def max_tokens(self) -> int:
        return self.budget.out_tokens + self.budget.think_tokens


def _briefing_text(meta: Dict[str, Any], issue_json: str, decisions: str, open_issues: str,
                   rulings: str = "") -> str:
    lines = [f"REVIEW: {meta.get('template_name') or meta.get('template_id') or 'Review'}; target {meta.get('target') or ''}"]
    if issue_json:
        lines.append(f"ISSUE:\n{issue_json}")
    else:
        lines.append("THREAD: the review's General thread (not about one issue).")
        if open_issues:
            lines.append(f"OPEN ISSUES:\n{open_issues}")
    if rulings:
        lines.append(f"THE AUTHOR'S RULINGS for this chapter, which any answer or wording has to keep:\n{rulings}")
    if decisions:
        lines.append(f"DECISIONS IN OTHER THREADS:\n{decisions}")
    return "\n\n".join(lines)


def _message_text(message: str, selected_text: Optional[str]) -> str:
    parts = []
    if selected_text and selected_text.strip():
        parts.append(f"AUTHOR'S SELECTION:\n{selected_text.strip()}")
    parts.append(f"AUTHOR:\n{message.strip()}")
    return "\n\n".join(parts)


def build_thread_prompt(
    *,
    system: str,
    tier: str,
    window: int,
    thinking: bool,
    meta: Dict[str, Any],
    issue: Optional[Dict[str, Any]],
    issue_json_full: str,
    issue_json_compact: str,
    decisions: str,
    open_issues: str,
    chapter_text: str,
    chapter_file: str,
    turns: Sequence[Dict[str, Any]],
    summary: Optional[Dict[str, Any]],
    message: str,
    selected_text: Optional[str],
    rulings: str = "",
) -> ThreadPrompt:
    budget = thread_budget(window, thinking, len(system))
    total_chars = int(budget.budget_tokens * CHARS_PER_TOKEN)
    small = tier in SMALL_TIERS
    notes: List[str] = []

    message_part = _message_text(message, selected_text)
    briefing = _briefing_text(meta, issue_json_compact if small else issue_json_full, decisions, open_issues, rulings)
    limit = int(total_chars * BRIEFING_SHARE)
    if len(briefing) > limit:
        briefing = _briefing_text(meta, issue_json_compact, "", "", rulings)
        notes.append("Briefing shortened to fit the context window.")
        if rulings and len(briefing) > limit:
            briefing = briefing[: limit + 1].rpartition("\n")[0]
            notes.append(RULINGS_CUT_NOTE)
    briefing = briefing[:limit]

    remaining = total_chars - len(briefing) - len(message_part)
    passage = ""
    outline = ""
    share = PASSAGE_SHARE.get(tier, PASSAGE_SHARE["minimal"])
    passage_chars = max(0, int(remaining * share))
    if chapter_text:
        if tier == "whole" and len(chapter_text) <= passage_chars:
            passage = chapter_text.strip()
        elif issue is not None:
            passage, _ = passage_window(chapter_text, issue.get("anchors") or [], chapter_file,
                                        passage_chars if tier != "minimal" else min(passage_chars, 1500))
        if tier == "chunked" or (issue is None and not passage):
            outline = scene_outline(chapter_text, int(remaining * SCENE_LIST_SHARE))
    passage_block = ""
    if passage:
        passage_block = f"PASSAGE ({chapter_file}):\n{passage}"
    if outline:
        passage_block = (passage_block + "\n\n" if passage_block else "") + f"CHAPTER SCENES ({chapter_file}):\n{outline}"
    remaining -= len(passage_block)

    summary_block = summary_text(summary)
    remaining -= len(summary_block)

    history_cap = int(total_chars * HISTORY_THRESHOLD) - (total_chars - remaining)
    history, dropped = fit_history(unsummarized(turns, summary), max(0, min(remaining, history_cap)))
    if dropped:
        notes.append(f"{dropped} older turn{'s' if dropped != 1 else ''} left out; they will be summarized.")
    history_block = f"THREAD SO FAR:\n{history}" if history else ""

    sections = [
        ("briefing", briefing, True),
        ("passage", passage_block, True),
        ("summary", summary_block, False),
        ("history", history_block, False),
        ("message", message_part, False),
    ]
    user = "\n\n".join(text for _, text, _ in sections if text)
    used = estimate_tokens(len(system) + len(user))
    return ThreadPrompt(system, user, sections, budget, tier, used, passage, dropped, notes)
