"""How safe a suggested fix is to apply without a closer look: `low`, `medium` or `high`, and why
(docs/design/review-automation.md, section 2).

Risk is about whether a fix could change what the story says, not how serious the problem is. The
kind of fix (`change`) gives the starting level and the rules here can only raise it. The model names
the kind; everything else is measured in the text. Pure: no model calls and no file access.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from api.services.review_history import SHORT_QUOTE, SettledIssue, _terms
from api.services.review_runs import RISK_LEVELS
from api.services.review_service import _canon
from api.services.scene_search import _BREAK_RE, _HEADING_RE

LEVELS = RISK_LEVELS
LOW, MEDIUM, HIGH = range(3)

STARTING_LEVEL = {
    "grammar": LOW, "stock_phrase": LOW, "filler": LOW,
    "rhythm": MEDIUM, "voice": MEDIUM, "image": MEDIUM, "dialogue": MEDIUM, "fact": MEDIUM,
    "motive": HIGH, "structure": HIGH,
}
KIND_REASONS = {
    "rhythm": "changes the rhythm", "voice": "changes the voice", "image": "changes an image",
    "dialogue": "changes dialogue", "fact": "changes a fact", "motive": "touches why someone acts",
    "structure": "changes the structure",
}
MAX_WORDS = 40
ENDING_PARAGRAPHS = 3
#: Fewer quoted words than this could match anywhere, so they don't show where something was said
MIN_RESTATED_WORDS = 3

Span = Tuple[int, int]
Finding = Tuple[int, str]  # (level, reason)


@dataclass(frozen=True)
class Fix:
    """A suggestion in its place: `text[start:end]` becomes `replacement`."""
    issue: Dict[str, Any]
    path: str
    text: str
    start: int
    end: int
    #: The file the review was about, when known
    target: str = ""

    @property
    def replacement(self) -> str:
        return str(self.issue.get("suggested_replacement") or "")

    @property
    def is_cut(self) -> bool:
        return self.issue.get("suggestion_action") == "cut"

    @property
    def removed(self) -> str:
        return self.text[self.start:self.end]


# ---------------------------------------------------------------------------
# The text's layout
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Paragraph:
    start: int
    end: int
    index: int
    scene: int


def paragraphs(text: str) -> List[Paragraph]:
    """Every line of prose, numbered, with the scene it is in; headings and scene breaks start a new one."""
    out: List[Paragraph] = []
    at = scene = 0
    for line in text.split("\n"):
        if _HEADING_RE.match(line) or _BREAK_RE.match(line):
            scene += 1
        elif line.strip():
            out.append(Paragraph(at, at + len(line), len(out), scene))
        at += len(line) + 1
    return out


def _covering(layout: Sequence[Paragraph], start: int, end: int) -> List[Paragraph]:
    return [p for p in layout if p.start < max(end, start + 1) and p.end > start] or \
           [p for p in layout if p.start <= start <= p.end]


def _occurrences(text: str, needle: str) -> List[Span]:
    text, needle = _canon(text), _canon(needle)
    return [m.span() for m in re.finditer(re.escape(needle), text)] if needle else []


# ---------------------------------------------------------------------------
# Restated text: the level is the distance to the other occurrence
# ---------------------------------------------------------------------------

def _restated(fix: Fix, layout: Sequence[Paragraph]) -> Finding:
    restates = fix.issue.get("restates") if isinstance(fix.issue.get("restates"), dict) else {}
    quote = str(restates.get("exact_quote") or "")
    if len(re.findall(r"\w+", quote)) < MIN_RESTATED_WORDS:
        return HIGH, "says it repeats something, but not what"
    if (restates.get("file") or fix.path) != fix.path:
        return HIGH, "repeats something from another file"
    here = _covering(layout, fix.start, fix.end)
    elsewhere = [_covering(layout, *span) for span in _occurrences(fix.text, quote)
                 if span[1] <= fix.start or span[0] >= fix.end]
    if not here or not any(elsewhere):
        return HIGH, "the words it repeats weren't found"
    return min(_distance(here, there) for there in elsewhere if there)


def _distance(here: Sequence[Paragraph], there: Sequence[Paragraph]) -> Finding:
    if {p.scene for p in here} != {p.scene for p in there}:
        return HIGH, "repeats something from another scene"
    gap = max(there[0].index - here[-1].index, here[0].index - there[-1].index)
    return (LOW, "repeats something right beside it") if gap <= 1 else (MEDIUM, "repeats something earlier or later in the scene")


# ---------------------------------------------------------------------------
# Rules that raise the level
# ---------------------------------------------------------------------------

# These read `_canon` text, where every kind of quote mark is " or ' and every dash is -
_SINGLE_OPEN = re.compile(r"(?:(?<=[\s(-])|^)'(?=\w)")
_SINGLE_CLOSE = re.compile(r"(?<=[\w.,;:!?…-])'(?!\w)")


def _speech(line: str) -> List[Span]:
    """Where `line` has someone speaking. When in doubt it is speech: that can only raise a level."""
    if re.match(r"\s*-", line):
        return [(0, len(line))]
    spans: List[Span] = []
    at = 0
    while (opening := line.find('"', at)) >= 0:
        closing = line.find('"', opening + 1)
        at = closing + 1 if closing >= 0 else len(line)
        spans.append((opening, at))
    single = _SINGLE_OPEN.search(line)
    if single:  # an apostrophe can look like the closing mark, so take the last one
        closings = [m.end() for m in _SINGLE_CLOSE.finditer(line, single.end())]
        if closings:
            spans.append((single.start(), closings[-1]))
    return spans


def _changes_speech(fix: Fix, layout: Sequence[Paragraph]) -> bool:
    text, new = _canon(fix.text), _canon(fix.replacement)
    if '"' in new or _SINGLE_OPEN.search(new):
        return True
    for p in _covering(layout, fix.start, fix.end):
        lo, hi = fix.start - p.start, max(fix.end, fix.start + 1) - p.start
        if any(lo < end and hi > start for start, end in _speech(text[p.start:p.end])):
            return True
    return False


_NUMBER_WORDS = (
    "two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen "
    "nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million dozen half twice first "
    "third fourth fifth"
).split()
_TIME_WORDS = (
    "dawn sunrise morning noon midday afternoon dusk sunset evening night midnight tonight yesterday today tomorrow "
    "o'clock second minute hour day week weekend month year decade spring summer autumn winter"
).split()
_FACT_WORDS = frozenset(_NUMBER_WORDS + _TIME_WORDS + [w + "s" for w in _TIME_WORDS])
#: Words that often start a sentence, which a short chapter may never have written in lower case
_OPENERS = frozenset(
    "a after all an and as at before both but by each even every everyone everything few for from he her here hers "
    "his how i if in into it its maybe my neither no nobody none nor not nothing now of off on once only or our out "
    "outside over perhaps she so some somebody someone something somewhere soon still that the their then there these "
    "they this those though through to too under until up we what when where which while who why with without yes yet "
    "you your".split()
)
_WORD = re.compile(r"[^\W_]+(?:'[^\W_]+)*")
_SENTENCE_START = re.compile(r"(?:^|[.!?…:][\"')\]]*\s+|\n\s*|[\"(])[\"'(*_]*$")


def _names(text: str) -> set:
    """Words with a capital in mid-sentence."""
    return {re.sub(r"'s$", "", m.group()) for m in _WORD.finditer(text)
            if m.group()[0].isupper() and not re.match(r"I(?:'|$)", m.group())
            and not _SENTENCE_START.search(text[max(0, m.start() - 12):m.start()])}


def _known_names(text: str) -> set:
    """Words the chapter only ever writes with a capital, to recognise a name that starts a sentence."""
    prose = "\n".join(line for line in text.split("\n") if not _HEADING_RE.match(line))
    words = {re.sub(r"'s$", "", w) for w in _WORD.findall(prose)}
    return {w for w in words if w[0].isupper() and w.lower() not in words
            and w.lower().split("'")[0] not in _OPENERS}


def _adds_fact(fix: Fix) -> bool:
    """A name, number, date or time that the passage didn't have."""
    old, new, text = map(_canon, (fix.removed, fix.replacement, fix.text))
    had = {re.sub(r"'s$", "", w) for w in _WORD.findall(old)}
    words = {re.sub(r"'s$", "", w) for w in _WORD.findall(new)} - had
    if any(re.search(r"\d", w) or w.lower() in _FACT_WORDS for w in words if w.lower() not in {h.lower() for h in had}):
        return True
    before = text[max(0, fix.start - 12):fix.start]
    in_place = _names(before + new) if before else _names(new)
    return bool(words & (in_place | _known_names(text)))


_NEGATION = re.compile(r"\b(?:not|no|never|nobody|nothing|none|neither|nor|nowhere|without|cannot)\b|n't\b", re.IGNORECASE)


def _loses_fact(fix: Fix) -> bool:
    """New wording without a name, number or time that the old had. A cut is judged as a whole instead."""
    if fix.is_cut:
        return False
    old, new, text = map(_canon, (fix.removed, fix.replacement, fix.text))
    kept = {w.lower() for w in _WORD.findall(re.sub(r"'s\b", "", new))}
    lost = {w for w in _WORD.findall(re.sub(r"'s\b", "", old)) if w.lower() not in kept}
    return bool(lost & _known_names(text)) or any(re.search(r"\d", w) or w.lower() in _FACT_WORDS for w in lost)


def _flips_negation(fix: Fix) -> bool:
    old, new = (len(_NEGATION.findall(_canon(t))) for t in (fix.removed, fix.replacement))
    return not fix.is_cut and old != new


def _is_rewritten(fix: Fix) -> bool:
    """Regenerate or Refine wrote the wording shown; the kind of change was named for an earlier one."""
    history, index = fix.issue.get("history"), fix.issue.get("history_index")
    if not isinstance(history, list) or not isinstance(index, int) or not 0 <= index < len(history):
        return False
    return isinstance(history[index], dict) and history[index].get("source") in ("regenerate", "refine")


_NEXT_SENTENCE = re.compile(r"[.!?…][\"”’')\]*_]*\s+(?=\S)")


def _cuts_sentences(fix: Fix) -> bool:
    return fix.is_cut and bool(_NEXT_SENTENCE.search(fix.removed.strip()) or "\n" in fix.removed.strip())


def _is_long(fix: Fix) -> bool:
    return max(len(fix.removed.split()), len(fix.replacement.split())) > MAX_WORDS


def _already_ruled(fix: Fix, settled: Sequence[SettledIssue]) -> bool:
    """The author dismissed or resolved an earlier finding about these words."""
    for old in settled:
        if old.status not in ("dismissed", "resolved") or old.file != fix.path:
            continue
        for wording in old.wordings:
            if len(wording) >= SHORT_QUOTE and any(lo < fix.end and hi > fix.start
                                                   for lo, hi in _occurrences(fix.text, wording)):
                return True
    return False


def _touches_ruling(fix: Fix, rulings: Sequence[str]) -> bool:
    """The words that change share two telling words with a ruling in the plan, and not only names."""
    changed = _terms(f"{fix.removed} {fix.replacement}")
    names = _known_names(fix.text)
    for ruling in rulings:
        shared = _terms(ruling) & changed
        if len(shared) >= 2 and shared - _terms(" ".join(names | _names(ruling))):
            return True
    return False


# ---------------------------------------------------------------------------
# The level
# ---------------------------------------------------------------------------

def _starting(fix: Fix, layout: Sequence[Paragraph]) -> List[Finding]:
    change = str(fix.issue.get("change") or "")
    found: List[Finding] = []
    if change == "restated" or (fix.is_cut and fix.issue.get("restates")):
        found.append(_restated(fix, layout))
    if change in STARTING_LEVEL:
        found.append((STARTING_LEVEL[change], KIND_REASONS.get(change, "")))
    return found or [(HIGH, "the kind of change is unknown")]


def _always_high(fix: Fix, layout: Sequence[Paragraph], is_explicit: Callable[[str], bool]) -> List[Finding]:
    here = _covering(layout, fix.start, fix.end)
    checks = [
        (any(is_explicit(fix.text[p.start:p.end]) for p in here) or is_explicit(fix.replacement), "explicit passage"),
        (any(p.index >= len(layout) - ENDING_PARAGRAPHS for p in here), "the end of the chapter"),
        (bool(fix.target) and fix.path != fix.target or fix.issue.get("kind") == "cross_file",
         "involves another file"),
    ]
    return [(HIGH, reason) for applies, reason in checks if applies]


def _at_least_medium(fix: Fix, layout: Sequence[Paragraph]) -> List[Finding]:
    checks = [(_changes_speech(fix, layout), "changes dialogue"),
              (_adds_fact(fix), "adds a name, number or time"),
              (_loses_fact(fix), "drops a name, number or time"),
              (_flips_negation(fix), "adds or removes a \"not\""),
              (_is_rewritten(fix), "rewritten since the review")]
    return [(MEDIUM, reason) for applies, reason in checks if applies]


def _raising(fix: Fix, settled: Sequence[SettledIssue], rulings: Sequence[str]) -> List[str]:
    checks = [
        (_already_ruled(fix, settled), "you settled an earlier finding here"),
        (_touches_ruling(fix, rulings), "touches something you've ruled on"),
        (_is_long(fix), f"changes more than {MAX_WORDS} words"),
        (_cuts_sentences(fix), "cuts more than one sentence"),
        (fix.issue.get("severity") == "critical", "the finding is critical"),
    ]
    return [reason for applies, reason in checks if applies]


def assess(fix: Fix, is_explicit: Callable[[str], bool], settled: Sequence[SettledIssue] = (),
           rulings: Sequence[str] = ()) -> Dict[str, Any]:
    """`{"risk", "risk_reasons"}` for a suggestion; the reasons say what kept it from being lower."""
    if fix.issue.get("suggestion_action") == "discuss":
        return {"risk": LEVELS[HIGH], "risk_reasons": ["needs a decision first"]}
    layout = paragraphs(fix.text)
    floors = _starting(fix, layout) + _at_least_medium(fix, layout) + _always_high(fix, layout, is_explicit)
    raising = _raising(fix, settled, rulings)
    level = min(max(f[0] for f in floors) + len(raising), HIGH)
    # A reason for a lower level than the result explains nothing, unless something raised it from there
    needed = max(f[0] for f in floors)
    reasons = [reason for at, reason in floors if reason and at == needed] + raising
    return {"risk": LEVELS[level], "risk_reasons": list(dict.fromkeys(reasons))}


def unchecked(reason: str = "the passage couldn't be found to check it") -> Dict[str, Any]:
    return {"risk": LEVELS[HIGH], "risk_reasons": [reason]}


def wording(issue: Optional[Dict[str, Any]]) -> Tuple[str, ...]:
    """What a level was given for: another wording, place or severity needs a level of its own."""
    issue = issue or {}
    return tuple(str(issue.get(k) or "") for k in ("suggestion_action", "chapter", "exact_quote", "suggested_replacement", "severity"))
