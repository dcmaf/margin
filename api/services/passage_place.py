"""Which of several places in a chapter a passage is at, told by the text around it in the editor.

The editor shows rendered text and the file holds Markdown, so only letters and digits are compared.
"""
from __future__ import annotations

import html
import re
from dataclasses import dataclass
from typing import Iterator, Optional

from api.services.review_service import _canon
from api.services.review_suggest import Target

#: Characters of the editor's text sent from either side of a passage; fewer means the chapter starts or ends there
BESIDE_CHARS = 400
#: Letters and digits compared on either side
COMPARED = 80

_IMAGE = re.compile(r"!\[[^\]]*\]\([^)]*\)")
_LINK = re.compile(r"\[([^\]]*)\]\([^)]*\)")
_TAG = re.compile(r"</?[A-Za-z][^>\n]*>")
_LIST_NUMBER = re.compile(r"^[ \t>]*\d+[.)][ \t]", re.MULTILINE)


@dataclass(frozen=True)
class Beside:
    """The editor's text just before and after a passage, across paragraphs."""
    before: str
    after: str


def _letters(text: str) -> str:
    return "".join(c for c in text if c.isalnum())


def _shown_letters(markdown: str) -> str:
    """The letters and digits of Markdown as the editor shows them."""
    text = _LINK.sub(r"\1", _IMAGE.sub(" ", _LIST_NUMBER.sub(" ", markdown)))
    return _letters(html.unescape(_TAG.sub(" ", text)))


def _occurrences(text: str, words: str) -> Iterator[int]:
    haystack, needle = _canon(text).lower(), _canon(words).lower()
    at = haystack.find(needle) if needle else -1
    while at != -1:
        yield at
        at = haystack.find(needle, at + 1)


def is_only_place(target: Target) -> bool:
    """Whether the words are in the text once, whatever their formatting."""
    words = _letters(target.flagged).lower()
    return bool(words) and _shown_letters(target.text).lower().count(words) == 1


def place_shown(target: Target, beside: Optional[Beside]) -> Optional[Target]:
    """The place the editor meant: `target`, or another one with the same words. None when it can't be told."""
    if is_only_place(target):
        return target
    if beside is None:
        return None
    before, after = _letters(beside.before), _letters(beside.after)
    found, exact = [], []
    for start in _occurrences(target.text, target.flagged):
        end = start + len(target.flagged)
        left, right = _shown_letters(target.text[:start]), _shown_letters(target.text[end:])
        if not (left.endswith(before[-COMPARED:]) and right.startswith(after[:COMPARED])):
            continue
        place = Target(target.path, target.text, start, end)
        found.append(place)
        if (len(beside.before) >= BESIDE_CHARS or left == before) and (len(beside.after) >= BESIDE_CHARS or right == after):
            exact.append(place)
    best = exact if len(exact) == 1 else found
    return best[0] if len(best) == 1 else None
