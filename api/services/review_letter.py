"""The edit letter of letter templates (design 4.3, 8.3 step 3, 10.1-10.2).

Pure helpers: which sections a letter has and how long each may be, the letter call's user
prompt and output budget, parsing a (possibly truncated) reply, and assembling `summary.md`.
Sections Margin owns are filled by code, never by a model: mechanical sections (repetition
tally, word count) from `prose_metrics`, and the top-revisions list from the ranking when the
model's ordering is missing.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Dict, List, Sequence

from api.services.review_service import _section_heading_pattern

# Top-ranked findings the letter call may order once (design 9.2)
LETTER_TOP_N = 8
# Word caps when a template section doesn't set `words`, by where the section goes
DEFAULT_SECTION_WORDS = {"summary": 120, "issues": 150, "priority": 120}
MAX_SECTION_WORDS = 400
# Output tokens per word of letter text, plus room for each heading and the end
TOKENS_PER_WORD = 1.6
HEADING_TOKENS = 12
LETTER_SLACK_TOKENS = 120
# Thinking allowance when a template asks for a thinking letter (`letter_thinking: true`)
LETTER_THINK_TOKENS = 600
NOT_GENERATED = "(not generated)"
# Longest quote and note per finding line in the letter prompt
LINE_QUOTE_CHARS = 90
LINE_NOTE_CHARS = 140


@dataclass
class LetterSection:
    key: str
    label: str
    to: str              # summary | issues | priority
    mechanical: bool
    words: int


def _raw_words(tpl: Any) -> Dict[str, int]:
    """Per-section `words:` caps from the template's raw front matter (normalization drops them)."""
    caps: Dict[str, int] = {}
    for item in (getattr(tpl, "front", {}) or {}).get("sections") or []:
        if isinstance(item, dict) and isinstance(item.get("words"), int) and item["words"] > 0:
            caps[str(item.get("key"))] = min(int(item["words"]), MAX_SECTION_WORDS)
    return caps


def letter_sections(tpl: Any, focus_sections: Sequence[str] = ()) -> List[LetterSection]:
    """The letter's headings in template order; unchecked issue sections are left out (9.1)."""
    focus = set(focus_sections or ())
    caps = _raw_words(tpl)
    out: List[LetterSection] = []
    for s in tpl.sections:
        if focus and s["to"] == "issues" and s["key"] not in focus:
            continue
        words = caps.get(s["key"], DEFAULT_SECTION_WORDS.get(s["to"], 120))
        out.append(LetterSection(s["key"], s["label"], s["to"], bool(s["mechanical"]), words))
    return out


def model_sections(sections: Sequence[LetterSection]) -> List[LetterSection]:
    """Sections the model writes (mechanical ones are filled by code)."""
    return [s for s in sections if not s.mechanical]


def letter_max_tokens(sections: Sequence[LetterSection], thinking_tokens: int = 0) -> int:
    """Output cap for the letter call: the sections' word caps plus headings, plus any thinking."""
    words = sum(s.words for s in model_sections(sections))
    return int(words * TOKENS_PER_WORD) + HEADING_TOKENS * len(sections) + LETTER_SLACK_TOKENS + thinking_tokens


def _clip(text: str, limit: int) -> str:
    text = re.sub(r"\s+", " ", str(text or "")).strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def finding_line(issue: Dict[str, Any]) -> str:
    """One finding for the letter prompt: id, section, severity, quote, note."""
    anchors = issue.get("anchors") or []
    quote = (anchors[0].get("exact_quote") if anchors else "") or issue.get("exact_quote") or ""
    note = issue.get("diagnosis") or issue.get("title") or ""
    section = issue.get("section") or issue.get("category") or "general"
    return (f"- {issue.get('id')} | {section} | {issue.get('severity') or 'minor'} | "
            f"“{_clip(quote, LINE_QUOTE_CHARS)}” | {_clip(note, LINE_NOTE_CHARS)}")


def top_revision_lines(presented: Sequence[Dict[str, Any]], n: int = LETTER_TOP_N) -> List[str]:
    """The top-n ranked findings, in Margin's order, as `- id: title` lines."""
    lines = []
    for issue in list(presented)[:n]:
        title = issue.get("title") or issue.get("category") or "Issue"
        lines.append(f"- {issue.get('id')}: {_clip(title, 100)}")
    return lines


def build_letter_user_prompt(
    *, target: str, title: str, summary: str, facts: str,
    presented: Sequence[Dict[str, Any]], sections: Sequence[LetterSection],
) -> str:
    """The letter call's input: findings, computed facts, the summary and the top-N to order once."""
    writable = model_sections(sections)
    has_priority = any(s.to == "priority" for s in writable)
    parts = [
        f"CHAPTER: {title or target} ({target})",
        f"SUMMARY: {summary or 'None.'}\n",
        f"COMPUTED_FACTS (exact; do not recount):\n{facts or 'None.'}\n",
        "FINDINGS (ranked by Margin):\n" + ("\n".join(finding_line(i) for i in presented) or "None.") + "\n",
    ]
    if has_priority:
        parts.append("TOP_REVISIONS (from Margin's ranking; order them once, one-line reason each):\n"
                     + ("\n".join(top_revision_lines(presented)) or "None.") + "\n")
    parts.append("SECTIONS (write each once, in this order, under its word limit):\n"
                 + "\n".join(f"## {s.label} (at most {s.words} words)" for s in writable) + "\n")
    parts.append("Write the letter now, starting with the first heading.")
    return "\n".join(parts)


def _heading_spans(text: str, sections: Sequence[LetterSection]) -> List[tuple]:
    """(start, body_start, section) for the first heading of each section, in text order."""
    spans = []
    for s in sections:
        m = _section_heading_pattern(s.label).search(text)
        if m:
            spans.append((m.start(), m.end(), s))
    return sorted(spans, key=lambda t: t[0])


def _cap_words(text: str, words: int) -> str:
    tokens = text.split()
    if len(tokens) <= words:
        return text.strip()
    return " ".join(tokens[:words]).rstrip(",;:") + " …"


def parse_letter(text: str, sections: Sequence[LetterSection], truncated: bool) -> Dict[str, str]:
    """Section key → body, for sections the reply completed (each capped to its word limit).

    A truncated reply's last section runs to the end of the text and is incomplete, so it is
    dropped; a heading written twice keeps its first body only.
    """
    text = (text or "").replace("\r\n", "\n")
    spans = _heading_spans(text, sections)
    # Every heading line, repeats included: a body ends at the next one (letter-section cycling)
    stops = sorted(m.start() for s in sections for m in _section_heading_pattern(s.label).finditer(text))
    out: Dict[str, str] = {}
    for i, (_start, body_start, section) in enumerate(spans):
        end = next((p for p in stops if p >= body_start), len(text))
        if truncated and end == len(text):
            break  # runs to the end of a cut-off reply: incomplete
        body = text[body_start:end].strip().lstrip(":").strip()
        if body:
            out[section.key] = _cap_words(body, section.words)
    return out


# ---------------------------------------------------------------------------
# Sections Margin fills
# ---------------------------------------------------------------------------

def _tally(items: Sequence[Any], label: str, n: int = 8) -> List[str]:
    return [f"- {label}: “{i.text}” ×{i.count}" for i in list(items)[:n]]


def mechanical_text(section: LetterSection, metrics: Any) -> str:
    """Code-written body of a mechanical section: word count, or the repetition tally."""
    if metrics is None:
        return NOT_GENERATED
    key = section.key.lower()
    if "word" in key or "length" in key or "count" in key:
        line = f"{metrics.words:,} words, {metrics.sentences:,} sentences, {metrics.paragraphs:,} paragraphs."
        if metrics.target:
            t = metrics.target
            upper = f"{t['max']:,}" if t.get("max") else "no limit"
            line += f" Target {t['min']:,}–{upper} words: {t['status']} the target."
        return line
    if "tic" in key:
        lines = _tally(metrics.tics, "Known tic")
        return "\n".join(lines) if lines else "No known tics found."
    if key == "repetition":
        lines = (_tally(metrics.repeated_phrases, "Phrase")
                 + _tally(metrics.repeated_words, "Word")
                 + _tally(metrics.repeated_openings, "Sentence opening"))
        return "\n".join(lines) if lines else "No repetition above Margin's thresholds."
    lines = (_tally(metrics.tics, "Known tic") + _tally(metrics.repeated_phrases, "Phrase")
             + _tally(metrics.repeated_words, "Word") + _tally(metrics.repeated_openings, "Sentence opening"))
    return "\n".join(lines) if lines else "No repetition above Margin's thresholds."


def assemble_letter(
    sections: Sequence[LetterSection], parsed: Dict[str, str], metrics: Any,
    presented: Sequence[Dict[str, Any]],
) -> str:
    """summary.md: every heading in order; missing model sections say "(not generated)"."""
    blocks = []
    for s in sections:
        if s.mechanical:
            body = mechanical_text(s, metrics)
        elif s.key in parsed:
            body = parsed[s.key]
        elif s.to == "priority" and presented:
            body = "\n".join(top_revision_lines(presented))
        else:
            body = NOT_GENERATED
        blocks.append(f"## {s.label}\n\n{body}")
    return "\n\n".join(blocks).strip() + "\n"


def fill_margin_sections(
    markdown: str, sections: Sequence[LetterSection], metrics: Any, presented: Sequence[Dict[str, Any]],
) -> str:
    """A harness's letter with Margin's sections written by code: mechanical sections and the
    top-revisions list replace whatever the harness wrote under those headings (or are added)."""
    owned = [s for s in sections if s.mechanical or s.to == "priority"]
    if not owned:
        return markdown
    text = (markdown or "").strip()
    for s in owned:
        body = mechanical_text(s, metrics) if s.mechanical else "\n".join(top_revision_lines(presented))
        if not body:
            continue
        text = _replace_section(text, s, body, sections)
    return text.strip() + "\n"


def _replace_section(text: str, section: LetterSection, body: str, sections: Sequence[LetterSection]) -> str:
    spans = _heading_spans(text, sections)
    for i, (start, _body_start, s) in enumerate(spans):
        if s.key != section.key:
            continue
        end = spans[i + 1][0] if i + 1 < len(spans) else len(text)
        return f"{text[:start]}## {section.label}\n\n{body}\n\n{text[end:].lstrip()}".strip()
    return f"{text}\n\n## {section.label}\n\n{body}".strip()


def word_count(text: str) -> int:
    return len(re.findall(r"\S+", text or ""))


def letter_thinking_requested(tpl: Any) -> bool:
    """Letters answer without thinking unless the template asks (`letter_thinking: true`)."""
    return (getattr(tpl, "front", {}) or {}).get("letter_thinking") is True
