"""Mechanical prose checks, computed in code on every tier (design 8.3). Pure: no I/O.

Counts, positions and lengths come from here and are handed to models as facts, so no
call is ever asked to count, measure or re-tally (design 10.1).
"""
from __future__ import annotations

import hashlib
import math
import re
from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

# Repetition thresholds: occurrences per 1,000 words, with a floor so short texts aren't noisy
WORD_RATE_PER_1K = 2.5
WORD_MIN_COUNT = 5
PHRASE_RATE_PER_1K = 0.75
PHRASE_MIN_COUNT = 3
OPENING_RATE_PER_1K = 1.0
OPENING_MIN_COUNT = 3
HEDGE_RATE_PER_1K = 1.0
HEDGE_MIN_COUNT = 3
# With a baseline, a word is flagged only above this multiple of its usual rate
BASELINE_FACTOR = 2.0
# Names: a word capitalized this often mid-sentence is treated as a name and not counted
NAME_CAPITAL_SHARE = 0.8
EM_DASH_PER_1K = 8.0
ELLIPSIS_PER_1K = 4.0
SAME_START_RUN = 3
SENTENCE_RUN_MIN = 5
CONTEXT_WORDS = 5
MAX_ANCHORS = 100
MAX_ITEMS_PER_KIND = 25
# "Nearby" for a suggestion's new wording: this many words either side of the passage it changes.
# A longer phrase is an echo the first time; a word pair or a single word can be plain coincidence.
NEARBY_WORDS = 300
NEARBY_USES = {5: 1, 4: 1, 3: 1, 2: 2, 1: 3}  # words in the phrase -> uses nearby that make it a repeat
NEARBY_WORD_MIN_LETTERS = 5

STOP_WORDS = frozenset("""
a about above after again against all almost also although am an and any are aren't as at away be
because been before being below between both but by can can't could couldn't did didn't do does
doesn't doing don't down during each either else even ever every few for from further get got had
hadn't has hasn't have haven't having he he'd he'll he's her here here's hers herself him himself his
how i i'd i'll i'm i've if in into is isn't it it's its itself just let's like me more most much
mustn't my myself neither no nor not now of off on once one only onto or other ought our ours
ourselves out over own really said same say says shan't she she'd she'll she's should shouldn't so
some still such than that that's the their theirs them themselves then there there's these they
they'd they'll they're they've this those though through to too under until up upon us very was
wasn't we we'd we'll we're we've were weren't what what's when when's where where's which while who
who's whom why why's will with won't would wouldn't yet you you'd you'll you're you've your yours
yourself yourselves back around again
""".split())

# Too ordinary for one new use to read as an echo; they still count inside a phrase
_PLAIN_WORDS = frozenset("""
always another anything asked before behind being beside better beyond called could enough every
everything first found front going heard herself house inside knew known later leave little looked
looking maybe moment never night nothing other people place point right round seemed short
small someone something started stood stopped their thing things think thought today together told
toward towards tried turned under voice waited walked wanted water where while whole without words
world would years
""".split())

_WORD = re.compile(r"[A-Za-z0-9]+(?:['’][A-Za-z]+)*")
_SENTENCE_END = re.compile(r"[.!?…]+[\"'”’)\]*_]*(?=\s|$)")
_EM_DASH = re.compile(r"—|(?<!-)--(?!-)")
_ELLIPSIS = re.compile(r"…|\.\s?\.\s?\.")
_MARKDOWN_MARKERS = re.compile(r"[*_`\[\]#>]")


@dataclass
class RepeatedItem:
    text: str
    kind: str                         # word | phrase | opening | hedge | tic | em_dash | ellipsis
    count: int
    threshold: int
    occurrences: List[Tuple[int, int]] = field(default_factory=list)


@dataclass
class SentenceRun:
    start: int
    end: int
    count: int
    avg_words: float


@dataclass
class ProseMetrics:
    words: int
    sentences: int
    paragraphs: int
    target: Optional[Dict[str, Any]]
    repeated_words: List[RepeatedItem]
    repeated_phrases: List[RepeatedItem]
    repeated_openings: List[RepeatedItem]
    same_start_runs: List[RepeatedItem]
    hedges: List[RepeatedItem]
    tics: List[RepeatedItem]
    em_dash: Dict[str, Any]
    ellipsis: Dict[str, Any]
    sentence_runs: List[SentenceRun]
    rates: Dict[str, float]           # per-1k rate of every content word (for baselines)

    def to_dict(self) -> Dict[str, Any]:
        def items(lst: List[RepeatedItem]) -> List[Dict[str, Any]]:
            return [{"text": i.text, "kind": i.kind, "count": i.count, "threshold": i.threshold} for i in lst]
        return {
            "words": self.words, "sentences": self.sentences, "paragraphs": self.paragraphs,
            "target": self.target,
            "repeated_words": items(self.repeated_words), "repeated_phrases": items(self.repeated_phrases),
            "repeated_openings": items(self.repeated_openings), "same_start_runs": items(self.same_start_runs),
            "hedges": items(self.hedges), "tics": items(self.tics),
            "em_dash": {k: v for k, v in self.em_dash.items() if k != "occurrences"},
            "ellipsis": {k: v for k, v in self.ellipsis.items() if k != "occurrences"},
            "sentence_runs": [{"count": r.count, "avg_words": r.avg_words} for r in self.sentence_runs],
        }


# ---------------------------------------------------------------------------
# Tokens and sentences
# ---------------------------------------------------------------------------

@dataclass
class _Token:
    text: str
    low: str
    start: int
    end: int
    sentence: int


def normalize_text(text: str) -> str:
    return (text or "").replace("\r\n", "\n").replace("\r", "\n")


def _sentence_spans(text: str) -> List[Tuple[int, int]]:
    """Sentence (start, end) offsets; sentences never cross a line break."""
    spans: List[Tuple[int, int]] = []
    pos = 0
    for line in text.split("\n"):
        line_start, cursor = pos, 0
        pos += len(line) + 1
        if not line.strip() or re.match(r"^\s*(#{1,6}\s|(?:[*\-_~]\s*){3,}$)", line):
            continue
        for m in _SENTENCE_END.finditer(line):
            if line[cursor:m.end()].strip():
                spans.append(_trim(line, line_start, cursor, m.end()))
            cursor = m.end()
        if line[cursor:].strip():
            spans.append(_trim(line, line_start, cursor, len(line)))
    return spans


def _trim(line: str, offset: int, a: int, b: int) -> Tuple[int, int]:
    seg = line[a:b]
    lead = len(seg) - len(seg.lstrip())
    return offset + a + lead, offset + a + len(seg.rstrip())


def _tokens(text: str, spans: List[Tuple[int, int]]) -> List[_Token]:
    tokens = []
    for idx, (a, b) in enumerate(spans):
        for m in _WORD.finditer(text, a, b):
            word = m.group(0).replace("’", "'")
            tokens.append(_Token(m.group(0), word.lower(), m.start(), m.end(), idx))
    return tokens


def _is_content(low: str) -> bool:
    return len(low) >= 3 and low not in STOP_WORDS and not low.isdigit()


def word_count(text: str) -> int:
    return len(_WORD.findall(normalize_text(text)))


def _threshold(words: int, rate: float, minimum: int) -> int:
    return max(minimum, math.ceil(rate * words / 1000.0))


# ---------------------------------------------------------------------------
# Target length
# ---------------------------------------------------------------------------

def parse_target_words(spec: str) -> Optional[Tuple[int, int]]:
    """'2500-3500', '2,500–3,500', '3000' (±10%), '<4000', '>2000' → (min, max)."""
    s = (spec or "").replace(",", "").replace(" ", "").lower().replace("words", "")
    if not s:
        return None
    m = re.fullmatch(r"(\d+)[-–—to]+(\d+)", s)
    if m:
        lo, hi = sorted((int(m.group(1)), int(m.group(2))))
        return lo, hi
    m = re.fullmatch(r"([<>]=?|~)?(\d+)", s)
    if not m:
        return None
    n, op = int(m.group(2)), m.group(1) or ""
    if op.startswith("<"):
        return 0, n
    if op.startswith(">"):
        return n, 10 ** 9
    return int(n * 0.9), int(n * 1.1)


def target_status(words: int, spec: str) -> Optional[Dict[str, Any]]:
    bounds = parse_target_words(spec)
    if bounds is None:
        return None
    lo, hi = bounds
    status = "under" if words < lo else "over" if words > hi else "within"
    return {"spec": spec, "min": lo, "max": hi if hi < 10 ** 9 else None, "status": status}


# ---------------------------------------------------------------------------
# Repetition
# ---------------------------------------------------------------------------

def _name_like(tokens: List[_Token], sentence_starts: set) -> set:
    """Lowercased words that are capitalized nearly every time they appear mid-sentence."""
    caps: Dict[str, List[int]] = {}
    for i, t in enumerate(tokens):
        if i in sentence_starts:
            continue
        caps.setdefault(t.low, [0, 0])
        caps[t.low][0] += 1
        caps[t.low][1] += t.text[0].isupper()
    return {w for w, (n, c) in caps.items() if n and c / n >= NAME_CAPITAL_SHARE}


def _word_threshold(word: str, words: int, baseline: Optional[Dict[str, float]]) -> int:
    rate = WORD_RATE_PER_1K
    if baseline and word in baseline:
        rate = max(rate, BASELINE_FACTOR * float(baseline[word]))
    return _threshold(words, rate, WORD_MIN_COUNT)


def _repeated_words(tokens: List[_Token], words: int, names: set, baseline: Optional[Dict[str, float]]) -> Tuple[List[RepeatedItem], Dict[str, float]]:
    occ: Dict[str, List[Tuple[int, int]]] = {}
    for t in tokens:
        if _is_content(t.low) and t.low not in names:
            occ.setdefault(t.low, []).append((t.start, t.end))
    rates = {w: round(len(o) * 1000.0 / max(1, words), 3) for w, o in occ.items()}
    items = []
    for w, spans in occ.items():
        limit = _word_threshold(w, words, baseline)
        if len(spans) >= limit:
            items.append(RepeatedItem(w, "word", len(spans), limit, spans))
    return _sorted_items(items), rates


def _ngram_ok(grams: Sequence[_Token]) -> bool:
    if len({g.sentence for g in grams}) > 1:
        return False
    if not (_is_content(grams[0].low) and _is_content(grams[-1].low)):
        return False
    return sum(_is_content(g.low) for g in grams) >= 2


def _repeated_phrases(text: str, tokens: List[_Token], words: int) -> List[RepeatedItem]:
    limit = _threshold(words, PHRASE_RATE_PER_1K, PHRASE_MIN_COUNT)
    found: Dict[str, List[Tuple[int, int]]] = {}
    for n in (3, 2):
        for i in range(len(tokens) - n + 1):
            grams = tokens[i:i + n]
            if _ngram_ok(grams):
                key = " ".join(g.low for g in grams)
                found.setdefault(key, []).append((grams[0].start, grams[-1].end))
    items = [RepeatedItem(k, "phrase", len(v), limit, v) for k, v in found.items() if len(v) >= limit]
    return _sorted_items(_drop_subsumed(items))


def _phrases(tokens: Sequence[_Token], n: int, names: set) -> List[str]:
    """Phrases of `n` words that could be noticed as repeated (a single word, when n is 1)."""
    if n == 1:
        return [t.low for t in tokens if _is_content(t.low) and t.low not in _PLAIN_WORDS and t.low not in names
                and len(t.low) >= NEARBY_WORD_MIN_LETTERS]
    grams = (tokens[i:i + n] for i in range(len(tokens) - n + 1))
    return [" ".join(t.low for t in g) for g in grams
            if _ngram_ok(g) and sum(_is_content(t.low) and t.low not in names for t in g) >= 2]


def _word_tokens(text: str) -> List[_Token]:
    return _tokens(text, _sentence_spans(text))


def nearby_repeats(text: str, start: int, end: int, revised: str, single_words: bool = True) -> List[str]:
    """Distinctive words and phrases `revised` would add to [start, end) that `text` already uses
    close by. Names and wording the passage already had are not counted."""
    tokens = _word_tokens(text)
    before = [t for t in tokens if t.end <= start][-NEARBY_WORDS:]
    after = [t for t in tokens if t.start >= end][:NEARBY_WORDS]
    original, new = _word_tokens(text[start:end]), _word_tokens(revised)
    names = _name_like(tokens, {i for i, t in enumerate(tokens) if i == 0 or tokens[i - 1].sentence != t.sentence})
    found: List[str] = []
    for n, limit in NEARBY_USES.items():
        if n == 1 and not single_words:
            continue
        nearby = Counter(_phrases(before, n, names) + _phrases(after, n, names))
        had = set(_phrases(original, n, names))
        for phrase in dict.fromkeys(_phrases(new, n, names)):
            known = phrase in had or any(phrase in longer for longer in found)
            if not known and nearby[phrase] >= limit:
                found.append(phrase)
    return found


def _drop_subsumed(items: List[RepeatedItem]) -> List[RepeatedItem]:
    """A 2-word phrase that only ever occurs inside a repeated 3-word phrase is dropped."""
    longer = [i for i in items if len(i.text.split()) == 3]
    kept = []
    for item in items:
        if len(item.text.split()) == 2 and any(
            item.text in big.text and item.count <= big.count for big in longer
        ):
            continue
        kept.append(item)
    return kept


def _sentence_firsts(tokens: List[_Token]) -> Dict[int, List[_Token]]:
    firsts: Dict[int, List[_Token]] = {}
    for t in tokens:
        bucket = firsts.setdefault(t.sentence, [])
        if len(bucket) < 2:
            bucket.append(t)
    return firsts


def _repeated_openings(tokens: List[_Token], words: int) -> List[RepeatedItem]:
    limit = _threshold(words, OPENING_RATE_PER_1K, OPENING_MIN_COUNT)
    found: Dict[str, List[Tuple[int, int]]] = {}
    for first in _sentence_firsts(tokens).values():
        if len(first) == 2:
            found.setdefault(f"{first[0].low} {first[1].low}", []).append((first[0].start, first[1].end))
    items = [RepeatedItem(k, "opening", len(v), limit, v) for k, v in found.items() if len(v) >= limit]
    return _sorted_items(items)


def opening_count(text: str, key: str) -> int:
    """Sentences in `text` whose first two words are `key` (as `_repeated_openings` keys them)."""
    want = " ".join((key or "").replace("’", "'").lower().split())
    if not want:
        return 0
    text = normalize_text(text)
    firsts = _sentence_firsts(_tokens(text, _sentence_spans(text))).values()
    return sum(1 for f in firsts if len(f) == 2 and f"{f[0].low} {f[1].low}" == want)


def _same_start_runs(tokens: List[_Token]) -> List[RepeatedItem]:
    """Runs of SAME_START_RUN+ consecutive sentences that begin with the same word."""
    firsts = [f[0] for _, f in sorted(_sentence_firsts(tokens).items())]
    runs: List[RepeatedItem] = []
    i = 0
    while i < len(firsts):
        j = i
        while j + 1 < len(firsts) and firsts[j + 1].low == firsts[i].low and firsts[j + 1].sentence == firsts[j].sentence + 1:
            j += 1
        if j - i + 1 >= SAME_START_RUN:
            spans = [(t.start, t.end) for t in firsts[i:j + 1]]
            runs.append(RepeatedItem(firsts[i].low, "same_start", len(spans), SAME_START_RUN, spans))
        i = j + 1
    return runs


def _phrase_pattern(phrase: str) -> re.Pattern:
    parts = [re.escape(p) for p in phrase.replace("’", "'").split()]
    body = r"\s+".join(parts).replace("'", "['’]")
    return re.compile(rf"(?<![A-Za-z0-9]){body}(?![A-Za-z0-9])", re.IGNORECASE)


def _phrase_hits(text: str, phrases: Sequence[str], kind: str, limit_fn) -> List[RepeatedItem]:
    items = []
    seen = set()
    for phrase in phrases:
        key = " ".join(phrase.lower().split())
        if not key or key in seen:
            continue
        seen.add(key)
        spans = [(m.start(), m.end()) for m in _phrase_pattern(key).finditer(text)]
        limit = limit_fn()
        if len(spans) >= limit:
            items.append(RepeatedItem(key, kind, len(spans), limit, spans))
    return _sorted_items(items)


def _sorted_items(items: List[RepeatedItem]) -> List[RepeatedItem]:
    items.sort(key=lambda i: (-i.count, i.text))
    return items[:MAX_ITEMS_PER_KIND]


# ---------------------------------------------------------------------------
# Punctuation density and rhythm
# ---------------------------------------------------------------------------

def _density(text: str, pattern: re.Pattern, words: int, limit_per_1k: float) -> Dict[str, Any]:
    spans = [(m.start(), m.end()) for m in pattern.finditer(text)]
    per_1k = round(len(spans) * 1000.0 / max(1, words), 2)
    return {"count": len(spans), "per_1k": per_1k, "limit_per_1k": limit_per_1k,
            "flagged": len(spans) >= 3 and per_1k > limit_per_1k, "occurrences": spans}


def _similar(lengths: Sequence[int]) -> bool:
    mean = sum(lengths) / len(lengths)
    return max(lengths) - min(lengths) <= max(3.0, 0.25 * mean)


def _sentence_runs(spans: List[Tuple[int, int]], tokens: List[_Token]) -> List[SentenceRun]:
    """Runs of SENTENCE_RUN_MIN+ consecutive sentences of similar length (flat rhythm)."""
    lengths = [0] * len(spans)
    for t in tokens:
        lengths[t.sentence] += 1
    runs: List[SentenceRun] = []
    i = 0
    while i < len(spans):
        j = i
        while j + 1 < len(spans) and _similar(lengths[i:j + 2]):
            j += 1
        if j - i + 1 >= SENTENCE_RUN_MIN:
            seg = lengths[i:j + 1]
            runs.append(SentenceRun(spans[i][0], spans[j][1], len(seg), round(sum(seg) / len(seg), 1)))
            i = j + 1
        else:
            i += 1
    return runs


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def compute_metrics(
    text: str,
    *,
    target_words: str = "",
    hedge_words: Sequence[str] = (),
    known_tics: Sequence[str] = (),
    baseline: Optional[Dict[str, float]] = None,
) -> ProseMetrics:
    """All mechanical checks for one text. `baseline` maps words to their per-1k rate in
    other chapters; a word the author always uses then needs a higher count to be flagged."""
    text = normalize_text(text)
    spans = _sentence_spans(text)
    tokens = _tokens(text, spans)
    words = word_count(text)
    starts = {i for i, t in enumerate(tokens) if i == 0 or tokens[i - 1].sentence != t.sentence}
    names = _name_like(tokens, starts)
    repeated_words, rates = _repeated_words(tokens, words, names, baseline)
    tics = _phrase_hits(text, known_tics, "tic", lambda: 1)
    tic_keys = {t.text for t in tics}
    return ProseMetrics(
        words=words,
        sentences=len(spans),
        paragraphs=len([p for p in re.split(r"\n\s*\n", text) if p.strip()]),
        target=target_status(words, target_words),
        repeated_words=[i for i in repeated_words if i.text not in tic_keys],
        repeated_phrases=[i for i in _repeated_phrases(text, tokens, words) if i.text not in tic_keys],
        repeated_openings=_repeated_openings(tokens, words),
        same_start_runs=_same_start_runs(tokens),
        hedges=_phrase_hits(text, hedge_words, "hedge", lambda: _threshold(words, HEDGE_RATE_PER_1K, HEDGE_MIN_COUNT)),
        tics=tics,
        em_dash=_density(text, _EM_DASH, words, EM_DASH_PER_1K),
        ellipsis=_density(text, _ELLIPSIS, words, ELLIPSIS_PER_1K),
        sentence_runs=_sentence_runs(spans, tokens),
        rates=rates,
    )


# ---------------------------------------------------------------------------
# Findings
# ---------------------------------------------------------------------------

def anchor_context(text: str, start: int, end: int, words: int = CONTEXT_WORDS) -> Tuple[str, str]:
    """Up to `words` words either side of [start, end) on the same line, cut at markdown markers
    (the editor renders without them, so a prefix containing one would never match)."""
    line_start = text.rfind("\n", 0, start) + 1
    line_end = text.find("\n", end)
    line_end = len(text) if line_end < 0 else line_end
    before, after = text[line_start:start], text[end:line_end]
    markers = list(_MARKDOWN_MARKERS.finditer(before))
    if markers:
        before = before[markers[-1].end():]
    marker = _MARKDOWN_MARKERS.search(after)
    if marker:
        after = after[:marker.start()]
    before_tokens = re.findall(r"\s*\S+\s*", before)
    prefix = "".join(before_tokens[-words:]).lstrip() if before_tokens else before
    m = re.match(r"(?:\s*\S+){0,%d}" % words, after)
    return prefix, (m.group(0) if m else "")


def _anchor(text: str, chapter_rel: str, span: Tuple[int, int], role: str) -> Dict[str, Any]:
    prefix, suffix = anchor_context(text, span[0], span[1])
    return {"file": chapter_rel, "prefix": prefix, "exact_quote": text[span[0]:span[1]],
            "suffix": suffix, "role": role, "offset": span[0]}


def _issue_id(chapter_rel: str, kind: str, key: str) -> str:
    return "mech_" + hashlib.sha1(f"{chapter_rel}|{kind}|{key}".encode("utf-8")).hexdigest()[:10]


def _issue(chapter_rel: str, text: str, spec: Dict[str, Any], spans: List[Tuple[int, int]]) -> Dict[str, Any]:
    anchors = [_anchor(text, chapter_rel, s, "primary" if i == 0 else "occurrence")
               for i, s in enumerate(spans[:MAX_ANCHORS])]
    first = anchors[0] if anchors else {"prefix": "", "exact_quote": "", "suffix": ""}
    issue = {
        "id": _issue_id(chapter_rel, spec["category"], spec["key"]),
        "run_id": "",
        "kind": "chapter",
        "title": spec["title"],
        "category": spec["category"],
        "section": spec["section"],
        "severity": spec["severity"],
        "diagnosis": spec["diagnosis"],
        "anchors": anchors,
        "status": "pending",
        "placement": "queue",
        "origin": "mechanical",
        "new_from_thread": None,
        "metric": spec.get("metric", {}),
        "chapter": chapter_rel,
        "prefix": first["prefix"], "exact_quote": first["exact_quote"], "suffix": first["suffix"],
    }
    if len(spans) > MAX_ANCHORS:
        issue["metric"]["anchors_truncated"] = len(spans) - MAX_ANCHORS
    return issue


def _severity(count: int, threshold: int) -> str:
    return "major" if count >= 2 * threshold else "minor"


_ITEM_TEXT = {
    "word": ("Repeated word", "repetition", "repetition",
             "“{t}” appears {n} times ({r} per 1,000 words; flagged at {th}). Vary or cut the weaker uses."),
    "phrase": ("Repeated phrase", "repetition", "repetition",
               "“{t}” appears {n} times (flagged at {th}). Keep the strongest use and rework the others."),
    "opening": ("Repeated sentence opening", "repetition", "repetition",
                "{n} sentences open with “{t}” (flagged at {th}). Vary how these sentences start."),
    "same_start": ("Consecutive sentences start alike", "rhythm", "ai_patterns",
                   "{n} sentences in a row start with “{t}”. Vary the openings."),
    "hedge": ("Hedging/filler", "ai_pattern", "ai_patterns",
              "“{t}” appears {n} times (flagged at {th}). Hedges and filler soften the prose; cut most uses."),
    "tic": ("Known tic", "known_tic", "repetition",
            "“{t}” is on this workspace's known-tics list and appears {n} time(s)."),
}


def _item_issue(item: RepeatedItem, chapter_rel: str, text: str, words: int) -> Dict[str, Any]:
    title, category, section, template = _ITEM_TEXT[item.kind]
    rate = round(item.count * 1000.0 / max(1, words), 1)
    severity = ("major" if item.count >= 3 else "minor") if item.kind == "tic" else _severity(item.count, item.threshold)
    spec = {
        "key": f"{item.kind}:{item.text}:{item.occurrences[0][0] if item.kind == 'same_start' else ''}",
        "title": f"{title}: “{item.text}” ×{item.count}",
        "category": category, "section": section, "severity": severity,
        "diagnosis": template.format(t=item.text, n=item.count, r=rate, th=item.threshold),
        "metric": {"kind": item.kind, "text": item.text, "count": item.count, "threshold": item.threshold},
    }
    return _issue(chapter_rel, text, spec, item.occurrences)


def _density_issue(name: str, label: str, data: Dict[str, Any], chapter_rel: str, text: str) -> Dict[str, Any]:
    spec = {
        "key": name, "title": f"{label} density: {data['count']} ({data['per_1k']} per 1,000 words)",
        "category": "punctuation", "section": "ai_patterns", "severity": "minor",
        "diagnosis": f"{data['count']} {label.lower()}s, {data['per_1k']} per 1,000 words (flagged above "
                     f"{data['limit_per_1k']}). Replace some with commas, colons, full stops or rewording.",
        "metric": {"kind": name, "count": data["count"], "per_1k": data["per_1k"]},
    }
    return _issue(chapter_rel, text, spec, data["occurrences"])


def _run_issue(run: SentenceRun, chapter_rel: str, text: str) -> Dict[str, Any]:
    spec = {
        "key": f"run:{run.start}", "title": f"Flat rhythm: {run.count} sentences of similar length",
        "category": "rhythm", "section": "ai_patterns", "severity": "minor",
        "diagnosis": f"{run.count} consecutive sentences of about {run.avg_words:g} words each. "
                     "Vary sentence length to break the even rhythm.",
        "metric": {"kind": "sentence_run", "count": run.count, "avg_words": run.avg_words},
    }
    issue = _issue(chapter_rel, text, spec, [(run.start, run.end)])
    issue["kind"] = "passage"
    return issue


def metrics_to_findings(metrics: ProseMetrics, chapter_rel: str, text: str) -> List[Dict[str, Any]]:
    """Issue-shaped dicts (origin `mechanical`), one per flagged item, with an anchor per occurrence.

    Word count is not an issue: it belongs in the summary (see `metrics_facts`).
    """
    text = normalize_text(text)
    findings: List[Dict[str, Any]] = []
    for group in (metrics.tics, metrics.repeated_phrases, metrics.repeated_words, metrics.repeated_openings,
                  metrics.same_start_runs, metrics.hedges):
        findings.extend(_item_issue(item, chapter_rel, text, metrics.words) for item in group)
    for name, label, data in (("em_dash", "Em-dash", metrics.em_dash), ("ellipsis", "Ellipsis", metrics.ellipsis)):
        if data.get("flagged"):
            findings.append(_density_issue(name, label, data, chapter_rel, text))
    findings.extend(_run_issue(run, chapter_rel, text) for run in metrics.sentence_runs)
    return findings


def _top(items: List[RepeatedItem], n: int = 8) -> str:
    return ", ".join(f"“{i.text}” ×{i.count}" for i in items[:n])


def metrics_facts(metrics: ProseMetrics, repetition: bool = True) -> str:
    """The computed statistics as plain facts for a prompt (the model must not recount them).

    `repetition=False` leaves out the repetition counts (known tics, repeated phrases, words and
    openings), for templates that leave repetition to another review.
    """
    repeats = (("Known tics", metrics.tics), ("Repeated phrases", metrics.repeated_phrases),
               ("Repeated words", metrics.repeated_words), ("Repeated sentence openings", metrics.repeated_openings))
    lines = [f"- Length: {metrics.words:,} words, {metrics.sentences:,} sentences, {metrics.paragraphs:,} paragraphs."]
    if metrics.target:
        t = metrics.target
        upper = f"{t['max']:,}" if t.get("max") else "no limit"
        lines.append(f"- Target: {t['min']:,}–{upper} words; the text is {t['status']} the target.")
    for label, items in (*(repeats if repetition else ()), ("Hedges/filler", metrics.hedges)):
        if items:
            lines.append(f"- {label}: {_top(items)}.")
    lines.append(f"- Em dashes: {metrics.em_dash['count']} ({metrics.em_dash['per_1k']} per 1,000 words); "
                 f"ellipses: {metrics.ellipsis['count']} ({metrics.ellipsis['per_1k']} per 1,000 words).")
    if metrics.sentence_runs:
        lines.append(f"- Flat-rhythm runs (5+ similar-length sentences): {len(metrics.sentence_runs)}.")
    return "\n".join(lines)
