"""Checking a drafted chapter against its plan (docs/design/review-automation.md, section 3).

The checklist, the prompts, reading the checker's answer, word counts and the report. Nothing here
calls a model or touches a file; `plan_check_turn` does that.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field, replace
from typing import Any, Dict, List, Optional, Sequence, Tuple

from api.services.harness_privacy import IsPrivate
from api.services.plan_docs import LENGTH_TOLERANCE, Plan
from api.services.plan_draft import outline_beats, section_items, sections, words_of
from api.services.review_service import _extract_json_objects

MAX_POINTS = 80
MAX_NOTE_CHARS = 300
MAX_NOTES = 10
STOPPED = "it was stopped."
#: Worst first: a point with several entries takes the worst
VERDICTS = ("broken", "unclear", "not_checked", "met")

#: Plan sections whose items are each one point: (section, id prefix)
_ITEM_SECTIONS = (("Must stay true", "rule"), ("Ruled out", "ruled-out"), ("Facts", "fact"), ("Knowledge", "knowledge"))
_BACKGROUND = "Nothing the plan's Background section explains is spelled out in the narration or said aloud."
_STYLE = "The draft keeps the rules of the style guides that fit it."
_PREFERENCES = "The draft keeps the author's writing preferences."


@dataclass(frozen=True)
class Point:
    id: str
    label: str
    text: str


@dataclass(frozen=True)
class Breach:
    """One place where the draft breaks a point."""
    note: str = ""
    quote: str = ""


@dataclass(frozen=True)
class Result:
    verdict: str
    note: str = ""
    quote: str = ""
    #: The first words of a beat in the draft
    start: str = ""
    #: Each breach of a broken point; `note` and `quote` sum them up
    breaches: Tuple[Breach, ...] = ()


@dataclass(frozen=True)
class Limit:
    """A length the plan sets for some of its beats."""
    first: int
    last: int
    max_words: int = 0
    max_share: float = 0.0

    @property
    def label(self) -> str:
        return f"Length of beat {self.first}" if self.first == self.last else f"Length of beats {self.first} to {self.last}"


@dataclass
class Answer:
    results: Dict[str, Result]
    limits: List[Limit] = field(default_factory=list)


# ---------------------------------------------------------------------------
# The checklist
# ---------------------------------------------------------------------------

def checklist(plan_text: str, style: bool, preferences: bool) -> List[Point]:
    """What a draft of this plan has to meet, in the plan's own words."""
    parts = sections(plan_text)
    points = [Point(f"beat-{i}", f"Beat {i}", beat) for i, beat in enumerate(outline_beats(parts.get("Outline", "")), 1)]
    for name, prefix in _ITEM_SECTIONS:
        items = section_items(parts.get(name, ""))
        points += [Point(f"{prefix}-{i}", f"{name} {i}" if len(items) > 1 else name, item)
                   for i, item in enumerate(items, 1)]
    if "Background" in parts:
        points.append(Point("background", "Background", _BACKGROUND))
    if style:
        points.append(Point("style", "Style guides", _STYLE))
    if preferences:
        points.append(Point("preferences", "Writing preferences", _PREFERENCES))
    return points


def askable(points: Sequence[Point], is_private: IsPrivate = None) -> List[Point]:
    """The points to send: a limited number, and none whose text a harness must not see."""
    return [p for p in points if is_private is None or not is_private(p.text)][:MAX_POINTS]


def checklist_text(points: Sequence[Point]) -> str:
    lines = []
    for p in points:
        body = p.text.replace("\n", "\n  ")
        lines.append(f"- {p.id}: {body}")
    return "CHECKLIST:\n" + "\n".join(lines)


def harness_message(points: Sequence[Point], chapter: str, plan: Plan, blocked: str) -> str:
    """What a harness gets after the instructions: it reads the files itself."""
    lines = [
        "MODE: Check. Do not edit, create or delete files.",
        f"DRAFT: {chapter}\nPLAN: {plan.path}",
        "Read both in full, then the style guides in `styles/` that fit the chapter. Open a character sheet or an "
        "earlier chapter only when a point depends on it.",
    ]
    if blocked:
        lines.append(f"Never open these files: {blocked}")
    return "\n\n".join([*lines, checklist_text(points)])


def endpoint_message(points: Sequence[Point], plan_text: str, draft: str, references: Sequence[str]) -> str:
    """The same for an endpoint, which has only what is in the message."""
    return "\n\n".join([*references, f"PLAN:\n{plan_text.strip()}", f"DRAFT:\n{draft.strip()}", checklist_text(points),
                        "These texts are all you have to go on."])


# ---------------------------------------------------------------------------
# Reading the answer
# ---------------------------------------------------------------------------

def _line(value: Any, limit: int = MAX_NOTE_CHARS) -> str:
    text = re.sub(r"\s+", " ", value).strip() if isinstance(value, str) else ""
    return text if len(text) <= limit else text[:limit].rsplit(" ", 1)[0] + "…"


def _number(value: Any) -> float:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0 else 0.0


def _merge(entries: Sequence[Dict[str, Any]]) -> Result:
    """One result from a point's entries: the worst verdict, with every note that has it."""
    verdict = min((str(e["verdict"]).lower() for e in entries), key=VERDICTS.index)
    same = [e for e in entries if str(e["verdict"]).lower() == verdict]
    if verdict == "broken":
        breaches = tuple(dict.fromkeys(Breach(_line(e.get("note")), _line(e.get("quote"))) for e in same))[:MAX_NOTES]
        return _broken(breaches, next((s for s in (_line(e.get("start")) for e in entries) if s), ""))
    notes = list(dict.fromkeys(n for n in (_line(e.get("note")) for e in same) if n))[:MAX_NOTES]

    def first(key: str, among: Sequence[Dict[str, Any]]) -> str:
        return next((text for text in (_line(e.get(key)) for e in among) if text), "")

    return Result(verdict, "" if verdict == "met" else " ".join(notes), first("quote", same), first("start", entries))


def _broken(breaches: Tuple[Breach, ...], start: str) -> Result:
    notes = dict.fromkeys(b.note for b in breaches if b.note)
    return Result("broken", " ".join(notes), next((b.quote for b in breaches if b.quote), ""), start, breaches)


def _limits(found: Any, plan_text: str) -> List[Limit]:
    """The plan's limits on beats, as the checker read them; one whose words aren't in the plan is dropped."""
    plan_words, limits = words_of(plan_text), []
    for item in found if isinstance(found, list) else []:
        if not isinstance(item, dict) or find_words(plan_words, _line(item.get("text"))) is None:
            continue
        first, share = int(_number(item.get("first"))), _number(item.get("max_share"))
        limit = Limit(first, int(_number(item.get("last"))) or first, int(_number(item.get("max_words"))),
                      share if share < 1 else 0.0)
        if 1 <= limit.first <= limit.last and (limit.max_words or limit.max_share) and limit not in limits:
            limits.append(limit)
    return limits


def parse_answer(raw: str, points: Sequence[Point], plan_text: str) -> Optional[Answer]:
    """The checker's last answer, or None when it gave no usable verdict. An answer that was cut off
    counts for the points it reached."""
    clean = re.sub(r"<think>[\s\S]*?</think>", "", raw or "", flags=re.IGNORECASE)
    whole = [o for o in _extract_json_objects(clean, "results") if isinstance(o.get("results"), list)]
    entries = whole[-1]["results"] if whole else _extract_json_objects(clean, "verdict")
    by_id: Dict[str, List[Dict[str, Any]]] = {}
    for e in entries:
        if isinstance(e, dict) and str(e.get("verdict")).lower() in VERDICTS:
            by_id.setdefault(str(e.get("id")).lower(), []).append(e)
    results = {p.id: _merge(by_id[p.id]) for p in points if p.id in by_id}
    return Answer(results, _limits(whole[-1].get("limits"), plan_text) if whole else []) if results else None


# ---------------------------------------------------------------------------
# Finding and counting words
# ---------------------------------------------------------------------------

def find_words(words: Sequence[str], quote: str, after: int = 0) -> Optional[int]:
    """Where `quote` begins among `words`, at or after a position; None when it isn't there."""
    wanted = words_of(quote.lstrip("#"))
    if not wanted:
        return None
    size = len(wanted)
    return next((i for i in range(after, len(words) - size + 1) if words[i] == wanted[0] and words[i:i + size] == wanted), None)


def _beat_starts(points: Sequence[Point], results: Dict[str, Result], words: Sequence[str]) -> Dict[int, int]:
    """The word position of each beat that could be found, in order."""
    starts: Dict[int, int] = {}
    at = 0
    for number in range(1, 1 + sum(p.id.startswith("beat-") for p in points)):
        found = find_words(words, results.get(f"beat-{number}", Result("")).start, at)
        if found is not None:
            starts[number] = at = found
    return starts


def _limit_result(limit: Limit, starts: Dict[int, int], beats: int, total: int) -> Result:
    end = total if limit.last >= beats else starts.get(limit.last + 1)
    if limit.first not in starts or end is None:
        return Result("unclear", "Margin couldn't tell where these beats start and end, so it didn't count them.")
    count = end - starts[limit.first]
    most = limit.max_words or round(limit.max_share * total)
    note = f"{count:,} words; the plan allows about {most:,}."
    return Result("met" if count <= most * LENGTH_TOLERANCE else "broken", note)


def measure(answer: Answer, points: Sequence[Point], plan: Plan, draft: str) -> Tuple[List[Point], Dict[str, Result]]:
    """The full list of points with what Margin counts itself, and every result. A breach whose quote
    isn't in the draft becomes unclear."""
    words = words_of(draft)
    results = {p.id: answer.results.get(p.id, Result("not_checked")) for p in points}
    for key, result in results.items():
        if result.verdict != "broken":
            continue
        real = tuple(b for b in _breaches(result) if not b.quote or find_words(words, b.quote) is not None)
        if real:
            results[key] = _broken(real, result.start)
        else:
            note = f"{result.note} The words it quoted aren't in the draft, so this may be a mistake.".strip()
            results[key] = replace(result, verdict="unclear", note=note)
    every = list(points)
    starts = _beat_starts(points, answer.results, words)
    beats = sum(p.id.startswith("beat-") for p in points)
    for i, limit in enumerate(answer.limits, 1):
        every.append(Point(f"limit-{i}", limit.label, limit.label))
        results[f"limit-{i}"] = _limit_result(limit, starts, beats, len(words))
    if plan.length:
        every.append(Point("length", "Length", "Length"))
        over = len(words) > plan.length_max
        results["length"] = Result("broken" if over else "met",
                                   f"{len(words):,} words; the plan allows up to about {plan.length_max:,}.")
    return every, results


# ---------------------------------------------------------------------------
# Repair
# ---------------------------------------------------------------------------

def to_repair(points: Sequence[Point], results: Dict[str, Result]) -> List[Point]:
    """The broken points a repair may fix. A chapter that is too long as a whole is only reported:
    shortening it would mean rewriting far more than the broken passages."""
    return [p for p in points if results[p.id].verdict == "broken" and p.id != "length"]


def to_recheck(points: Sequence[Point], broken: Sequence[Point], with_beats: bool) -> List[Point]:
    """What to ask again after a repair. `with_beats`: the plan limits some beats, so Margin has to know
    where every beat starts now."""
    ids = {p.id for p in broken}
    return [p for p in points if p.id in ids or (with_beats and p.id.startswith("beat-"))]


def as_repaired(broken: Sequence[Point], results: Dict[str, Result]) -> Dict[str, Result]:
    """The results of repaired points that couldn't be checked again."""
    return {p.id: replace(results[p.id], verdict="repaired") for p in broken}


def repair_message(chapter: str, plan: Plan, broken: Sequence[Point], results: Dict[str, Result]) -> str:
    items = []
    for p in broken:
        what = "" if p.id.startswith("limit-") else "\n  The plan or guide says: " + p.text.replace("\n", "\n  ")
        for b in _breaches(results[p.id]):
            quote = f"\n  In the draft: “{b.quote}”" if b.quote else ""
            items.append(f"- {p.label}: {b.note or 'not met'}{quote}{what}")
    return "\n\n".join([
        f"MODE: Repair. A separate check compared the draft in `{chapter}` with `{plan.path}` and found the points below. "
        f"Fix them in `{chapter}`.",
        "BROKEN:\n" + "\n".join(items),
        "- Change only the passages these points are about, and as little of each as the fix needs. Leave every other "
        "sentence exactly as it is.\n"
        "- The new wording must read naturally with the text around it and keep the plan's other sections.\n"
        "- If the draft already does what a point asks, leave that passage alone.\n"
        "- Keep the blank line between paragraphs, also when you cut the end of one.\n"
        "- To shorten beats, cut or tighten what matters least in them. Never drop a beat.\n"
        "- Edit the file in place with small edits. Don't write the whole chapter again, and change no other file.\n"
        "- Then reply with one short line for each point. Don't repeat the story text.",
    ])


def _text_pairs(text: str) -> List[Tuple[str, str]]:
    lines = text.split("\n")
    return [(a, b) for a, b in zip(lines, lines[1:]) if a.strip() and b.strip()]


def keep_paragraph_breaks(before: str, after: str) -> str:
    """`after` with the blank lines a repair took out between paragraphs. An agent's edit tool can remove
    the line break after a passage it deletes, which runs two paragraphs together. Lines that already stood
    together in the draft, such as verse or a list, stay that way."""
    together = _text_pairs(before)
    firsts, seconds = {a for a, _ in together}, {b for _, b in together}
    known = {line for line in before.split("\n") if line.strip()}
    lines = after.split("\n")
    out = lines[:1]
    for a, b in zip(lines, lines[1:]):
        joined = a.strip() and b.strip() and (a, b) not in together
        apart = (a in known and a not in firsts) or (b in known and b not in seconds) or not together
        if joined and apart:
            out.append("")
        out.append(b)
    return "\n".join(out)


def lost_the_draft(before: str, after: str) -> bool:
    """True when a repair threw away much of the chapter instead of correcting passages."""
    return len(words_of(after)) < 0.6 * len(words_of(before))


# ---------------------------------------------------------------------------
# The report
# ---------------------------------------------------------------------------

def _breaches(result: Result) -> Tuple[Breach, ...]:
    return result.breaches or (Breach(result.note, result.quote),)


def _items(point: Point, breaches: Sequence[Breach]) -> List[str]:
    """One line for each breach, with its quote when the note alone doesn't tell it from another."""
    notes = [b.note for b in breaches]
    return [": ".join(p for p in (point.label, b.note) if p)
            + (f" (“{b.quote}”)" if b.quote and notes.count(b.note) > 1 else "") for b in breaches]


def _shared(a: Breach, b: Breach) -> int:
    return len(set(words_of(f"{a.note} {a.quote}")) & set(words_of(f"{b.note} {b.quote}")))


def _same_place(a: str, b: str) -> bool:
    """Two quotes from the draft are about the same passage when one holds the other or they share most words."""
    x, y = words_of(a), words_of(b)
    if not x or not y:
        return False
    short, long = sorted((x, y), key=len)
    return find_words(long, " ".join(short)) is not None or len(set(x) & set(y)) >= 0.6 * len(set(short))


@dataclass
class Outcome:
    """What a repair did about one point that is still broken."""
    fixed: List[Breach] = field(default_factory=list)
    left: List[Breach] = field(default_factory=list)
    #: In the draft all along, but only the second check found it, so nothing tried to fix it
    late: List[Breach] = field(default_factory=list)


def outcome(first: Result, last: Result, before: str, after: str) -> Outcome:
    """Sort the breaches of a point that a repair didn't settle."""
    if first.verdict != "broken":
        return Outcome(late=list(_breaches(last)))
    old_words, new_words = words_of(before), words_of(after)
    open_ones, result = list(_breaches(first)), Outcome()
    for b in _breaches(last):
        match = next((f for f in open_ones if _same_place(f.quote, b.quote)), None)
        if match is None and b.quote and find_words(old_words, b.quote) is not None:
            result.late.append(b)
            continue
        result.left.append(b)
        # New wording that is still wrong: the breach it is most like is the one that isn't fixed
        match = match or max(open_ones, key=lambda f: _shared(f, b), default=None)
        if match is not None:
            open_ones.remove(match)
    for f in open_ones:
        gone = bool(f.quote) and find_words(new_words, f.quote) is None
        (result.fixed if gone else result.left).append(f)
    return result


def _group(title: str, items: Sequence[str]) -> str:
    if len(items) < 2:
        return f"- **{title}:** {items[0]}" if items else ""
    return f"- **{title}:**\n" + "\n".join(f"  - {i}" for i in items)


def report(points: Sequence[Point], first: Dict[str, Result], last: Optional[Dict[str, Result]] = None,
           broken_title: str = "Not fixed", drafts: Tuple[str, str] = ("", "")) -> str:
    """What the author reads. `last` holds the results after a repair and `first` those before it;
    `drafts` is the chapter before and after the repair."""
    now = {**first, **(last or {})}

    def having(verdict: str) -> List[Point]:
        return [p for p in points if now[p.id].verdict == verdict]

    def listed_as(verdict: str, results: Dict[str, Result]) -> List[str]:
        return [i for p in having(verdict) for i in _items(p, _breaches(results[p.id]))]

    met = having("met")
    fixed = [i for p in met if first[p.id].verdict == "broken" for i in _items(p, _breaches(first[p.id]))]
    left, late = listed_as("broken", now), []
    if last is not None:
        sorted_out = [(p, outcome(first[p.id], now[p.id], *drafts)) for p in having("broken")]
        fixed += [i for p, o in sorted_out for i in _items(p, o.fixed)]
        left = [i for p, o in sorted_out for i in _items(p, o.left)]
        late = [i for p, o in sorted_out for i in _items(p, o.late)]
    count = f"all {len(points)} points met" if len(met) == len(points) else f"{len(met)} of {len(points)} points met"
    unchecked = [p.label for p in having("not_checked")]
    groups = [
        _group("Fixed", fixed),
        _group("Repaired, but not checked again", listed_as("repaired", now)),
        _group(broken_title, left),
        _group("Found only on the second look, so nothing has been changed", late),
        _group("Unclear", listed_as("unclear", now)),
        _group("Not checked", [", ".join(unchecked)] if unchecked else []),
    ]
    listed = "\n".join(g for g in groups if g)
    return f"**Checked against the plan:** {count}." + (f"\n\n{listed}" if listed else "")


def not_checked(reason: str) -> str:
    return f"**Not checked against the plan:** {reason}"
