"""Keeps explicit text out of what Margin sends a harness while an endpoint is on for it.

`is_private` is the check from `review_pipeline.harness_private_text`: None when no endpoint is on,
and then nothing here removes anything. Pure.
"""
from __future__ import annotations

import re
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence

IsPrivate = Optional[Callable[[str], bool]]

REDACTED_PARAGRAPH = (
    "[REDACTED: this paragraph is finished prose kept out of this conversation; it is not a placeholder. "
    "Use the bridge's audit tools for it.]"
)
_COUNTED = re.compile(r", (?=“)")
#: This many words in a row from an explicit paragraph count as a quote of it
QUOTED_RUN = 5


def strings_in(value: Any) -> Iterator[str]:
    """Every string inside a JSON-like value, one by one."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from strings_in(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from strings_in(item)


def any_private(value: Any, is_private: IsPrivate) -> bool:
    return is_private is not None and any(is_private(s) for s in strings_in(value))


def drop_private_lines(text: str, is_private: IsPrivate) -> str:
    """`text` without the lines a harness must not see."""
    if is_private is None or not is_private(text):
        return text
    return "\n".join(line for line in text.split("\n") if not is_private(line))


def _paragraphs(text: str) -> List[str]:
    return [p for p in re.split(r"\n[ \t]*\n+", text) if p.strip()]


def private_paragraphs(text: str, is_private: IsPrivate) -> List[str]:
    """The paragraphs of `text` that are explicit, even in part."""
    if is_private is None or not is_private(text):
        return []
    return [p for p in _paragraphs(text) if is_private(p)]


def redact_private_paragraphs(text: str, is_private: IsPrivate, whole: str = "") -> str:
    """Story text with a tag in place of each paragraph that is explicit, even in part. `whole` is the
    chapter that `text` was selected from: a selection can start in the middle of such a paragraph."""
    if is_private is None or not (is_private(text) or is_private(whole)):
        return text
    private = private_paragraphs(whole, is_private)
    parts = re.split(r"(\n[ \t]*\n+)", text)
    return "".join(REDACTED_PARAGRAPH if p.strip() and (is_private(p) or any(p.strip() in b for b in private)) else p
                   for p in parts)


def _words(text: str) -> List[str]:
    return re.findall(r"[^\W_]+", text.lower())


def quotes_private(value: Any, private: Sequence[str]) -> bool:
    """Whether any string in `value` repeats a run of words from one of the `private` paragraphs: the
    harmless-looking part of an explicit paragraph is still part of it."""
    if not private:
        return False
    held = [f" {' '.join(_words(p))} " for p in private]
    for text in strings_in(value):
        words = _words(text)
        runs = (f" {' '.join(words[i:i + QUOTED_RUN])} " for i in range(len(words) - QUOTED_RUN + 1))
        if any(run in p for run in runs for p in held):
            return True
    return False


def _public_counts(line: str, is_private: Callable[[str], bool], public_words: str) -> str:
    """A `- Repeated words: “a” ×3, “b” ×2.` line with only the entries the public paragraphs have too; ""
    when none is left."""
    label, sep, rest = line.partition(": ")
    kept = [item for item in _COUNTED.split(rest.rstrip("."))
            if not is_private(item) and f" {' '.join(_words(item.rpartition('”')[0]))} " in public_words]
    return f"{label}{sep}{', '.join(kept)}." if kept and sep and not is_private(label) else ""


def public_facts(facts: str, is_private: IsPrivate, story: str) -> str:
    """The computed facts about `story` without the counted words that only its explicit paragraphs have."""
    if is_private is None or not is_private(story):
        return facts
    public_words = f" {' '.join(_words(' '.join(p for p in _paragraphs(story) if not is_private(p))))} "
    lines = (_public_counts(line, is_private, public_words) if "“" in line else line for line in facts.split("\n"))
    return "\n".join(line for line in lines if line and not is_private(line))


def fail_closed(is_private: IsPrivate) -> IsPrivate:
    """The same check, where text it cannot classify counts as private."""
    if is_private is None:
        return None

    def check(text: str) -> bool:
        try:
            return bool(is_private(text))
        except Exception as e:  # whatever went wrong, the text was not cleared
            print(f"[Review] Could not classify text for the harness: {type(e).__name__}")
            return True
    return check


#: Template values that are the author's own request, or Margin's text about craft
_OWN_VALUES = ("target", "author_focus", "craft")


def public_values(values: Dict[str, str], is_private: IsPrivate) -> Dict[str, str]:
    """A review template's values without explicit lines from the workspace (summaries, profiles, tics)."""
    return {k: v if k in _OWN_VALUES else drop_private_lines(v, is_private) for k, v in values.items()}
