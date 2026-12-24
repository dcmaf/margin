import difflib
import json
import math
import re
import uuid
import time
from collections import Counter
from pathlib import Path
from typing import Any, Dict, Iterator, List, Literal, Optional, Sequence, Tuple

import requests
from pydantic import BaseModel, Field

from api.services.file_storage import storage
from api.services.assist_helpers import load_simple_prompt
from api.services.folder_rules import PLANS_FOLDER
from api.routers.assist import resolve_simple_assist_client, _log_simple_assist, get_active_context_window
import llm


class ReviewScope(BaseModel):
    """What part of the target a run reviews (contract: chapter | selection | scenes)."""
    kind: Literal["chapter", "selection", "scenes"] = "chapter"
    selection_text: Optional[str] = None
    scene_indexes: List[int] = Field(default_factory=list)


class ReviewRequest(BaseModel):
    active_file: str
    active_filename: Optional[str] = None
    message: str = "Review chapter for continuity, pacing, character voice, and style."
    # Alias for `show` when `show` is absent (Phase 1-2 clients)
    max_issues: int = Field(default=10, ge=1, le=50)
    session_id: Optional[str] = None
    harness: Optional[str] = None
    # Phase 3a (all optional; without a template the run is the built-in `freeform` template)
    template_id: Optional[str] = None
    author_focus: Optional[str] = None
    prompt_override: Optional[str] = Field(default=None, max_length=200_000)
    scope: ReviewScope = Field(default_factory=ReviewScope)
    focus_sections: List[str] = Field(default_factory=list)
    show: Optional[int] = Field(default=None, ge=1, le=50)
    min_severity: Optional[Literal["minor", "major", "critical"]] = None
    depth: Optional[Literal["quick", "full"]] = None


class ReviewRegenerateRequest(BaseModel):
    active_file: str
    quote: str
    diagnosis: str
    prefix: str = ""
    suffix: str = ""
    previous_replacement: str = ""
    user_guidance: str = ""
    preceding_context: str = ""
    following_context: str = ""
    author_goal: Optional[str] = None
    context_files: List[str] = Field(default_factory=list)
    reference_chapters: List[str] = Field(default_factory=list)
    category: str = ""
    session_id: Optional[str] = None
    harness: Optional[str] = None
    # The saved issue this is for: a harness then writes its suggestion as the review itself does
    run_id: Optional[str] = None
    issue_id: Optional[str] = None


# Echo detection: 8-word runs copied from the manuscript, measured over the latest thinking window
ECHO_SHINGLE = 8
ECHO_WINDOW_WORDS = 600
ECHO_RATIO_LIMIT = 0.5
# Compose thinking legitimately quotes its target sentences and drafts near-copies of them,
# so only near-total copying (walking the chapter) counts as an echo there
COMPOSE_ECHO_RATIO_LIMIT = 0.8

# Conservative chars-per-token for English prose (lower than 3.8 so budgets err on the safe side)
CHARS_PER_TOKEN = 3.5

# Chapters above this many words are triaged in sequential chunks of ~REVIEW_CHUNK_WORDS
SINGLE_PASS_MAX_WORDS = 1800
REVIEW_CHUNK_WORDS = 1200

# Findings sent to each compose call
COMPOSE_BATCH_SIZE = 5
# Thinking allowance for a compose call (tokens): a base, plus per finding a part for reading its
# scene and the pick, and a part per option drafted and judged
COMPOSE_THINK_BASE_TOKENS = 800
COMPOSE_THINK_PER_FINDING_TOKENS = 400
COMPOSE_THINK_PER_OPTION_TOKENS = 250
# Options per finding, most first. Extra options (above the last step) need full thinking, the
# story floor, and a batch of at least COMPOSE_MIN_BATCH_FOR_OPTIONS, so they never make the
# story narrower or the review much slower
COMPOSE_OPTION_STEPS = (4, 3, 2)
COMPOSE_MIN_BATCH_FOR_OPTIONS = 3
# A compose call may quote the sentences it is revising this many times before it counts as a loop
COMPOSE_QUOTE_REPEAT_LIMIT = 6
# Most thinking from a cut-off compose call carried into its retry as notes
COMPOSE_NOTES_MAX_CHARS = 12000
# Sentences either side of each finding when the whole chapter does not fit the compose prompt,
# widest first; 0 leaves only the flagged sentences (their neighbours are in the finding blocks)
COMPOSE_WINDOW_STEPS = (48, 24, 12, 6, 2, 0)
# A compose batch shrinks until it gets at least this share of its full thinking allowance
COMPOSE_MIN_THINK_SHARE = 0.75
# Below this a compose call answers without thinking (tokens)
COMPOSE_MIN_THINK_TOKENS = 300

# Refine/regenerate revises one passage after weighing several options. The number of options,
# most first, is the largest the window affords once the story has its floor (below); thinking
# is a base (reading the scene, the brief, the pick) plus a draft and a one-line judgement per
# option (tokens). Sized from real runs, where six options used about 13-14k chars of thinking
REFINE_OPTION_STEPS = (6, 5, 4, 3, 2)
REFINE_THINK_BASE_TOKENS = 1500
REFINE_THINK_PER_OPTION_TOKENS = 700
# Story kept in view before extra options get room (refine and compose): the whole chapter, or
# this many sentences either side of each passage
STORY_FLOOR_SENTENCES = 48
# The same draft line written this many times in one call's thinking counts as a loop
DRAFT_REPEAT_LIMIT = 3
# Compose output per finding: the diagnosis and pick, plus each alternative it keeps
COMPOSE_OUT_PER_FINDING = 320
COMPOSE_OUT_PER_ALTERNATIVE = 90
# Extra time a call gets past its cap once its answer has started streaming
ANSWER_GRACE_SECONDS = 120.0

# Smallest context window a chapter review can run in (tokens); below it (the Minimal tier)
# only a selection or scene can be reviewed
MIN_REVIEW_CONTEXT_TOKENS = 8000
# Below this no review call fits at all, not even one short selection triage (tokens)
MIN_SELECTION_CONTEXT_TOKENS = 2048
# Self-measurement phrases ("that's 14 words", "let me count") allowed in one call's thinking
MEASURE_PHRASE_LIMIT = 6
# Times the same letter section heading may appear before it counts as cycling
SECTION_REPEAT_LIMIT = 2
# Triage chunk sizes (words) tried in turn when the default chunking does not fit the window
TRIAGE_CHUNK_STEPS = (900, 600, 400, 250)


def _words(text: str) -> List[str]:
    return re.findall(r"[a-z0-9']+", text.lower())


_DRAFT_LABEL = re.compile(
    r"^[\s\-*•>]*(?:(?:option|draft|candidate)\s*)?(?:F?\d+[A-Za-z]?|[A-Za-z])?\s*[:.)]\s+", re.IGNORECASE
)


def _draft_key(line: str) -> str:
    """A thinking line without its option label, so a draft rewritten under a new label still matches."""
    return re.sub(r"\s+", " ", _DRAFT_LABEL.sub("", line, count=1)).strip().strip("\"'“”").lower()


def _plain(text: str) -> str:
    """Lowercased text without markdown, quotes or target marks, for spotting restated input."""
    return re.sub(r"\s+", " ", re.sub(r"[*`⟦⟧\"“”]", "", text)).strip().lower()


# A field label the model copies from a finding block ("- **Note:** …", "before: …")
_FIELD_LABEL = re.compile(r"^[\s\-•>]*[a-z_ ]{1,20}:\s*")


def estimate_tokens(chars: int) -> int:
    return int(math.ceil(chars / CHARS_PER_TOKEN))


def completion_headroom(context_window: int, input_chars: int, floor: int = 1024) -> int:
    """Tokens left for a completion (thinking + output) after the prompt, with a 5% margin."""
    return max(floor, int(context_window * 0.95) - estimate_tokens(input_chars))


class ReviewContextError(RuntimeError):
    """The review cannot fit the endpoint's context window."""


def check_review_context(context_window: int, endpoint_name: str) -> None:
    if context_window < MIN_REVIEW_CONTEXT_TOKENS:
        raise ReviewContextError(
            f"Review needs a context window of at least {MIN_REVIEW_CONTEXT_TOKENS:,} tokens, but "
            f"'{endpoint_name}' is set to {context_window:,}. Choose an endpoint with a larger "
            f"context window in Settings (or correct its context size if it is set too low)."
        )


def check_chapter_review_context(context_window: int, endpoint_name: str, scope_kind: str) -> None:
    """Minimal tier (design 8.2): a chapter needs MIN_REVIEW_CONTEXT_TOKENS, a selection or
    scene only MIN_SELECTION_CONTEXT_TOKENS. Raises ReviewContextError with what still works."""
    if context_window < MIN_SELECTION_CONTEXT_TOKENS:
        raise ReviewContextError(
            f"'{endpoint_name}' is set to a {context_window:,}-token context window, too small for any "
            f"review call (at least {MIN_SELECTION_CONTEXT_TOKENS:,} tokens). Choose an endpoint with a "
            f"larger context window in Settings (or correct its context size if it is set too low)."
        )
    if scope_kind == "chapter" and context_window < MIN_REVIEW_CONTEXT_TOKENS:
        raise ReviewContextError(
            f"Chapter review needs a context window of at least {MIN_REVIEW_CONTEXT_TOKENS:,} tokens, but "
            f"'{endpoint_name}' is set to {context_window:,}. Review a selection or a scene instead "
            f"(Scope: Selection or Scenes): that runs the mechanical checks plus one short call. "
            f"A larger context window or a harness unlocks chapter review."
        )


_CONTEXT_LENGTH_ERROR = re.compile(
    r"context[ _-]?(?:length|window)|maximum context|n_ctx|too many tokens|prompt is too long|"
    r"exceeds? the (?:model'?s? )?(?:maximum|max)|context_length_exceeded|reduce the length",
    re.IGNORECASE,
)


def is_context_length_error(exc: BaseException) -> bool:
    """True when an endpoint rejected a call because the prompt did not fit its window."""
    return bool(_CONTEXT_LENGTH_ERROR.search(str(exc) or ""))


# Genuine self-measurement loop phrasing only: recounting, "still N words, too long", "shorten it again".
# A bare "it's 12 words" or "about 14 words" is ordinary thinking and must not count.
_MEASURE_PHRASE = re.compile(
    r"\blet me (?:re-?count|count (?:again|the words|them|once more))\b|\bre-?count(?:ing)?\b"
    r"|\bcount(?:ing)? (?:the )?(?:words|characters) (?:again|once more)\b"
    r"|\bstill\s+(?:~\s*)?\d[\d,]*\s+(?:words?|characters?|chars)\b[^.\n]{0,30}\b(?:too long|over|too many|count|shorten|trim|cut)"
    r"|\bthat'?s\s+(?:~\s*)?\d[\d,]*\s+(?:words?|characters?|chars)\b[^.\n]{0,15}\b(?:too long|over|too many|still)"
    r"|\btoo long\b[^.\n]{0,40}\b(?:shorten|cut|trim|tighten)"
    r"|\b(?:shorten|trim|cut) (?:it|this|that) (?:again|more|further|down)\b",
    re.IGNORECASE,
)


def _section_heading_pattern(label: str) -> re.Pattern:
    """A line that is the heading of a letter section: `## Verdict`, `**Verdict**`, `Verdict:`."""
    words = r"\s+".join(re.escape(w) for w in label.split())
    return re.compile(
        rf"(?im)^[ \t]*(?:\d+[.)][ \t]*)?(?:#{{1,6}}[ \t]*(?:\*\*)?{words}(?![\w])"
        rf"|(?:\*\*|__){words}[ \t]*:?[ \t]*(?:\*\*|__)"
        rf"|{words}[ \t]*:[ \t]*$)"
    )


class RepetitionDetector:
    """Detect pathological looping and candidate re-ranking cycles in model thinking."""

    def __init__(
        self,
        target_chapter_text: str = "",
        echo_limit: float = ECHO_RATIO_LIMIT,
        quoted_sentences: Sequence[str] = (),
        cycle_limit: int = 3,
        input_text: str = "",
        list_limit: int = 4,
        measure_limit: Optional[int] = None,
        section_headings: Sequence[str] = (),
        section_limit: int = SECTION_REPEAT_LIMIT,
    ):
        # Self-measurement phrases allowed before counting/shortening counts as a loop; None turns the
        # check off (only letter calls, which trim their own word counts, enable it)
        self.measure_limit = measure_limit
        # Letter section headings the call writes once each (letter calls only)
        self._section_patterns = [_section_heading_pattern(h) for h in section_headings if h.strip()]
        self._section_labels = [h.strip() for h in section_headings if h.strip()]
        self.section_limit = section_limit
        self.echo_limit = echo_limit
        # What the call was given (finding blocks, the chapter): restating it is not redrafting
        self._input = _plain(f"{input_text}\n{target_chapter_text}")
        # Candidate-list headings allowed before it counts as re-ranking (refine lists options once)
        self.cycle_limit = cycle_limit
        # Numbered lists allowed: compose may number one list per finding, and restate the prompt's steps
        self.list_limit = list_limit
        clean_text = re.sub(r"\s+", " ", target_chapter_text).strip()
        raw_sentences = re.split(r"(?<=[.!?])\s+", clean_text)
        self.manuscript_sentences = [
            s.strip().lower() for s in raw_sentences if len(s.strip()) > 35
        ]
        # Sentences the call is working on (compose quotes and re-reads these legitimately)
        quoted = [re.sub(r"\s+", " ", q).strip().lower() for q in quoted_sentences]
        self._quoted = {
            s for s in self.manuscript_sentences if any(s in q or q in s for q in quoted if q)
        }
        words = _words(target_chapter_text)
        self._manuscript_shingles = {
            tuple(words[i : i + ECHO_SHINGLE]) for i in range(len(words) - ECHO_SHINGLE + 1)
        }
        self._list_cycle_pattern = re.compile(
            r"(?:^|\n)\s*(?:let me (?:re-?rank|finalize|pick|select)|top tier|candidates?|priority:)",
            re.IGNORECASE,
        )

    def check(self, thinking_text: str) -> Tuple[bool, str]:
        """Return (is_looping, reason)."""
        section = self.section_cycle(thinking_text or "")
        if section:
            return True, f"Letter section '{section}' written more than once"
        if not thinking_text or len(thinking_text) < 1500:
            return False, ""

        measures = len(_MEASURE_PHRASE.findall(thinking_text)) if self.measure_limit is not None else 0
        if self.measure_limit is not None and measures >= self.measure_limit:
            return True, f"Self-measurement loop ({measures} word counts or length checks)"

        cycle_phrases = len(self._list_cycle_pattern.findall(thinking_text))
        if cycle_phrases >= self.cycle_limit:
            return True, "Repeated candidate list re-ranking passes detected"

        num_ones = len(re.findall(r"(?:^|\n)\s*1\.\s+[\"']?", thinking_text))
        if num_ones >= self.list_limit:
            return True, f"Model generated {num_ones} distinct numbered candidate lists in thinking"

        drafts = Counter(
            d for d in (_draft_key(line) for line in thinking_text.splitlines()) if len(d) > 40
        )
        for draft, count in drafts.most_common():
            if count < DRAFT_REPEAT_LIMIT:
                break
            # Findings often share a triage note, and the model restates each one as it starts it
            if not self._restates_input(draft):
                return True, "Same draft written out repeatedly"

        lower_thinking = thinking_text.lower()
        echo_count = 0
        for sent in self.manuscript_sentences[:50]:
            limit = COMPOSE_QUOTE_REPEAT_LIMIT if sent in self._quoted else 3
            if sent and lower_thinking.count(sent) >= limit:
                echo_count += 1
                if echo_count >= 2:
                    return True, "Repeated sentence re-scanning loops detected"

        ratio = self.echo_ratio(thinking_text)
        if ratio >= self.echo_limit:
            return True, f"Thinking is copying manuscript text ({ratio:.0%} verbatim)"

        return False, ""

    def section_cycle(self, text: str) -> Optional[str]:
        """The first letter section heading written `section_limit` times or more, if any."""
        if not text or not self._section_patterns:
            return None
        for label, pattern in zip(self._section_labels, self._section_patterns):
            if len(pattern.findall(text)) >= self.section_limit:
                return label
        return None

    def _restates_input(self, draft: str) -> bool:
        core = _plain(draft)
        return bool(self._input) and (core in self._input or _FIELD_LABEL.sub("", core, count=1) in self._input)

    def echo_ratio(self, thinking_text: str) -> float:
        """Share of the most recent thinking words that sit inside a verbatim manuscript run.

        Catches single-pass echoes (pasting the chapter, or walking it sentence by sentence)
        that never repeat a sentence and so slip past the re-scan check above.
        """
        if not self._manuscript_shingles:
            return 0.0
        words = _words(thinking_text)[-ECHO_WINDOW_WORDS:]
        if len(words) < ECHO_SHINGLE * 4:
            return 0.0
        covered = [False] * len(words)
        for i in range(len(words) - ECHO_SHINGLE + 1):
            if tuple(words[i : i + ECHO_SHINGLE]) in self._manuscript_shingles:
                for j in range(i, i + ECHO_SHINGLE):
                    covered[j] = True
        return sum(covered) / len(words)


class ThinkingGuard:
    """Decides when a streaming call's thinking should be cut off.

    Trips on a char cap (derived from the call's token allowance), a wall-clock cap,
    or any RepetitionDetector pattern. Checks are throttled so the shingle scan stays cheap.
    """

    def __init__(self, detector: "RepetitionDetector", max_chars: int, max_seconds: float = 150.0):
        self.detector = detector
        self.max_chars = max_chars
        self.max_seconds = max_seconds
        self.started = time.time()
        self._last_checked_len = 0

    def check(self, thinking_text: str) -> Optional[str]:
        if len(thinking_text) > self.max_chars:
            return f"thinking allowance reached ({len(thinking_text):,} > {self.max_chars:,} chars)"
        elapsed = time.time() - self.started
        if elapsed > self.max_seconds:
            return f"thinking duration exceeded ({elapsed:.0f}s > {self.max_seconds:.0f}s)"
        if len(thinking_text) - self._last_checked_len < 400:
            return None
        self._last_checked_len = len(thinking_text)
        is_loop, reason = self.detector.check(thinking_text)
        return reason if is_loop else None

    def check_output(self, output_text: str) -> Optional[str]:
        """Visible output (letters write their sections there): only the section-cycling check,
        since restating sections in the answer is the loop and the answer has `max_tokens`."""
        label = self.detector.section_cycle(output_text)
        return f"Letter section '{label}' written more than once" if label else None


def load_workspace_manifests() -> str:
    """Read available workspace manifests (CHAPTERS, CHARACTERS, STYLES, LORE), without future plans."""
    manifest_sections = []
    try:
        ws = storage.workspace_dir
        for f in sorted(ws.glob("*/*.md")):
            folder_name = f.parent.name
            if folder_name.lower() == PLANS_FOLDER:
                continue
            if f.name.lower() == f"{folder_name.lower()}.md":
                raw = f.read_text(encoding="utf-8")
                if raw.strip():
                    manifest_sections.append(f"--- {folder_name.upper()} ---\n{raw.strip()}")
    except Exception as e:
        print(f"Error scanning manifests for review planner: {e}")

    return "\n\n".join(manifest_sections)


def resolve_file_with_path(rel_path: str) -> Optional[Tuple[str, str]]:
    """Resolve file safely using storage._safe_resolve and return (canonical_rel_path, content)."""
    clean = rel_path.strip().replace("\\", "/").lstrip("/")
    candidates = [clean]
    if not clean.endswith(".md"):
        candidates.append(f"{clean}.md")

    # 1. Direct candidates
    for cand in candidates:
        try:
            resolved = storage._safe_resolve(cand)
            if resolved.exists() and resolved.is_file():
                rel = str(resolved.relative_to(storage.workspace_dir)).replace("\\", "/")
                return rel, resolved.read_text(encoding="utf-8")
        except Exception:
            pass

    # 2. Search common prefixes
    for prefix in ("characters", "styles", "lore", "chapters"):
        for cand in candidates:
            sub_cand = cand if cand.startswith(f"{prefix}/") else f"{prefix}/{cand}"
            try:
                resolved = storage._safe_resolve(sub_cand)
                if resolved.exists() and resolved.is_file():
                    rel = str(resolved.relative_to(storage.workspace_dir)).replace("\\", "/")
                    return rel, resolved.read_text(encoding="utf-8")
            except Exception:
                continue

    # 3. Case-insensitive stem matching in subdirectories
    try:
        clean_stem = Path(clean).stem.lower()
        for prefix in ("styles", "characters", "lore", "chapters"):
            prefix_dir = storage.workspace_dir / prefix
            if prefix_dir.exists() and prefix_dir.is_dir():
                for f in prefix_dir.iterdir():
                    if f.is_file() and f.suffix == ".md" and f.stem.lower() == clean_stem:
                        rel = str(f.relative_to(storage.workspace_dir)).replace("\\", "/")
                        return rel, f.read_text(encoding="utf-8")
    except Exception:
        pass

    return None


def resolve_file_safely(rel_path: str) -> Optional[str]:
    """Read file content safely using storage._safe_resolve."""
    res = resolve_file_with_path(rel_path)
    return res[1] if res else None


_MANIFEST_ENTRY = re.compile(r"^(\s*[-*]\s+\S+?\.md)(\s+[—–-]\s+)(.*)$")


def fit_manifests(text: str, max_chars: Optional[int]) -> str:
    """Shorten manifest entries until the list fits: trimmed descriptions, then titles only."""
    if max_chars is None or len(text) <= max_chars:
        return text
    lines = text.splitlines()
    for limit in (400, 160, 0):
        out = []
        for line in lines:
            m = _MANIFEST_ENTRY.match(line)
            if not m or len(m.group(3)) <= limit:
                out.append(line)
            elif limit:
                cut = m.group(3)[:limit].rsplit(" ", 1)[0]
                out.append(f"{m.group(1)}{m.group(2)}{cut}…")
            else:
                title = re.match(r"[^.!?]*[.!?]?", m.group(3)).group(0)
                out.append(f"{m.group(1)}{m.group(2)}{title}".rstrip())
        shortened = "\n".join(out)
        if len(shortened) <= max_chars:
            return shortened
    return shortened[: max(0, max_chars - 20)].rsplit("\n", 1)[0] + "\n[list truncated]"


def build_review_planner_prompts(
    active_file: str, message: str, max_manifest_chars: Optional[int] = None
) -> Tuple[str, str]:
    """Construct (system_prompt, user_prompt) for Stage 1 Review Planner."""
    system_prompt = load_simple_prompt("review-planner.md")
    manifests_text = fit_manifests(load_workspace_manifests(), max_manifest_chars)

    active_simple = Path(active_file).name
    user_prompt_lines = [
        f"USER_INSTRUCTION:\n{message}\n",
        f"ACTIVE_FILE:\n{active_simple}\n",
    ]
    if manifests_text:
        user_prompt_lines.append(f"AVAILABLE_CONTEXT:\n{manifests_text}\n")
    user_prompt_lines.append(
        "CRITICAL REMINDER: Keep internal thinking ultra-concise (strictly under 150 words, 2–3 short bullet lines). "
        "Do NOT evaluate every manifest entry one by one or critique the chapter in thinking. "
        "Conclude thinking immediately and output ONLY the JSON plan.\n"
    )
    user_prompt = "\n".join(user_prompt_lines)
    return system_prompt, user_prompt


def parse_review_plan(raw_output: str, active_file: str, message: str) -> Dict[str, Any]:
    """Parse JSON plan dictionary from review planner raw output."""
    active_simple = Path(active_file).name
    plan = {
        "chapters_needed": [active_simple],
        "context_needed": [],
        "reasoning": "Default review plan focused on active chapter.",
    }

    try:
        start_idx = raw_output.find("{")
        end_idx = raw_output.rfind("}")
        if start_idx != -1 and end_idx != -1 and end_idx > start_idx:
            parsed = json.loads(raw_output[start_idx : end_idx + 1])
            if isinstance(parsed, dict):
                ch_needed = parsed.get("chapters_needed")
                if isinstance(ch_needed, list) and ch_needed:
                    plan["chapters_needed"] = [str(c) for c in ch_needed]
                if isinstance(parsed.get("context_needed"), list):
                    plan["context_needed"] = [str(c) for c in parsed["context_needed"]]
                if parsed.get("reasoning"):
                    plan["reasoning"] = str(parsed["reasoning"])
    except Exception as e:
        print(f"Failed to parse review planner output: {e}. Using fallback.")

    # Defense against dumping all styles: limit to at most 1 style file unless user explicitly asked
    cleaned_context = []
    seen_style = False
    for item in plan["context_needed"]:
        resolved = resolve_file_with_path(item)
        is_style = False
        if resolved and resolved[0].startswith("styles/"):
            is_style = True
        elif "style" in item.lower() and not "character" in item.lower():
            is_style = True

        if is_style:
            if seen_style and "all styles" not in message.lower():
                continue
            seen_style = True
        cleaned_context.append(item)
    plan["context_needed"] = cleaned_context

    # Ensure active_file is always present in chapters_needed
    norm_active = active_file.replace("\\", "/")
    active_name = active_simple.lower()
    active_stem = Path(active_file).stem.lower()
    has_active = any(
        c.replace("\\", "/") == norm_active
        or c.lower() == active_name
        or Path(c).stem.lower() == active_stem
        or c.endswith(norm_active)
        or norm_active.endswith(c)
        for c in plan["chapters_needed"]
    )
    if not has_active:
        plan["chapters_needed"].insert(0, active_simple)

    return plan


def planner_budget(context_window: int) -> Tuple[int, int]:
    """(max_tokens, max_manifest_chars) for the Stage 1 planner call."""
    max_tokens = min(4096, max(2048, int(context_window * 0.25)))
    system_chars = len(load_simple_prompt("review-planner.md"))
    # 600 chars covers the instruction and active file lines around the manifests
    manifest_chars = int((int(context_window * 0.95) - max_tokens) * CHARS_PER_TOKEN) - system_chars - 600
    return max_tokens, max(0, manifest_chars)


def run_review_planner(
    active_file: str,
    message: str,
    client: llm.LLMClient,
) -> Tuple[Dict[str, Any], str, str, float, Optional[Dict[str, Any]]]:
    """Stage 1: Review Planner to discover required chapters and context files."""
    system_prompt, user_prompt = build_review_planner_prompts(active_file, message)

    start_time = time.time()
    try:
        raw_output = client.generate_to_completion(
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            temperature=0.1,
        )
    except Exception as e:
        setattr(e, "planner_system_prompt", system_prompt)
        setattr(e, "planner_user_prompt", user_prompt)
        setattr(e, "planner_thinking", getattr(client, "last_thinking_output", None))
        setattr(e, "planner_duration_s", time.time() - start_time)
        raise e

    planner_duration = time.time() - start_time
    planner_tokens = getattr(client, "last_usage", None)
    plan = parse_review_plan(raw_output, active_file, message)

    return plan, system_prompt, user_prompt, planner_duration, planner_tokens


# ---------------------------------------------------------------------------
# Triage + compose pipeline helpers
#
# The writer used to read the whole chapter, think, and emit every issue as one
# JSON blob. Reasoning models echoed the chapter into their thinking and ran out
# of tokens before the JSON. Instead:
#   1. The target chapter is split into numbered sentences ([S12] ...), so the
#      model can cite sentences by id instead of copying them.
#   2. Triage asks for one short pipe-delimited line per finding, as visible
#      output, so every completed line survives a truncated response.
#   3. Compose writes diagnosis + replacement for a few findings at a time,
#      seeing only the cited sentence and its neighbours.
#   4. exact_quote/prefix/suffix are taken from the source text by the server,
#      so the model never has to reproduce or count surrounding words.
# ---------------------------------------------------------------------------


class Sentence(BaseModel):
    sid: str
    line: int
    start: int
    end: int


class NumberedChapter(BaseModel):
    path: str
    text: str
    sentences: List[Sentence]
    # (start, end) char offsets of each non-empty line, indexed by Sentence.line
    lines: List[Tuple[int, int]]

    def sentence_text(self, s: Sentence) -> str:
        return self.text[s.start : s.end]

    def by_id(self) -> Dict[str, Sentence]:
        return {s.sid: s for s in self.sentences}


class ReviewChunk(BaseModel):
    index: int
    sentences: List[Sentence]
    word_count: int
    quota: int = 0


class TriageFinding(BaseModel):
    ref: str
    sid: str
    category: str
    quote: str
    note: str
    start: int
    end: int
    # Optional fourth field of a triage line (design 9.2); older lines omit it
    severity: str = "minor"
    # Other sentences the finding involves, from a "(see S40)" at the end of its note: [start, end)
    evidence: List[Tuple[int, int]] = []


# A break needs terminal punctuation (plus closing quotes/markers), whitespace, then a capital or an
# opening quote, so '"Wait?" she asked.' stays one sentence.
_SENTENCE_BREAK = re.compile(
    r"(?<=[.!?…])[\"'”’)\]*_]*\s+(?=[A-Z0-9\"'“‘(*_\[])"
)
_ABBREVIATION_END = re.compile(r"\b(?:Mr|Mrs|Ms|Dr|St|Jr|Sr|Prof|Mt|vs|etc|[A-Z])\.$")


def number_sentences(path: str, text: str) -> NumberedChapter:
    """Split chapter text into sentences with ids S1..SN and absolute char offsets.

    Each non-empty line is treated as its own block (matching editor paragraphs), and
    sentences never cross a line, so prefix/suffix derived later stay inside one block.
    """
    sentences: List[Sentence] = []
    lines: List[Tuple[int, int]] = []
    pos = 0
    for raw_line in text.split("\n"):
        line_start = pos
        pos += len(raw_line) + 1
        stripped = raw_line.strip()
        if not stripped:
            continue
        lead = len(raw_line) - len(raw_line.lstrip())
        l_start = line_start + lead
        l_end = l_start + len(stripped)
        line_idx = len(lines)
        lines.append((l_start, l_end))

        cursor = l_start
        for m in _SENTENCE_BREAK.finditer(text, l_start, l_end):
            seg_end = m.start() + len(m.group(0).rstrip())
            if _ABBREVIATION_END.search(text, cursor, seg_end):
                continue
            if seg_end > cursor:
                sentences.append(Sentence(sid=f"S{len(sentences) + 1}", line=line_idx, start=cursor, end=seg_end))
            cursor = m.end()
        if cursor < l_end:
            sentences.append(Sentence(sid=f"S{len(sentences) + 1}", line=line_idx, start=cursor, end=l_end))

    return NumberedChapter(path=path, text=text, sentences=sentences, lines=lines)


def render_numbered(chapter: NumberedChapter, sentences: List[Sentence]) -> str:
    """Render sentences as '[S#] text', one paragraph per source line."""
    paragraphs: List[str] = []
    current_line = None
    for s in sentences:
        piece = f"[{s.sid}] {chapter.sentence_text(s)}"
        if s.line != current_line:
            paragraphs.append(piece)
            current_line = s.line
        else:
            paragraphs[-1] += " " + piece
    return "\n\n".join(paragraphs)


_WHOLE_CHAPTER_GOALS = re.compile(
    r"continuity|consisten|timeline|plot\s*hole|contradict|\barc\b|foreshadow|through.?line",
    re.IGNORECASE,
)


def goal_needs_whole_chapter(message: str) -> bool:
    """Goals that compare distant passages must see the whole chapter in one triage call."""
    return bool(_WHOLE_CHAPTER_GOALS.search(message or ""))


def plan_chunks(
    chapter: NumberedChapter,
    max_issues: int,
    whole_chapter: bool = False,
    chunk_words: int = REVIEW_CHUNK_WORDS,
    single_pass_max_words: int = SINGLE_PASS_MAX_WORDS,
) -> List[ReviewChunk]:
    """Group sentences into chunks on paragraph boundaries and share max_issues between them."""
    sent_words = [len(_words(chapter.sentence_text(s))) for s in chapter.sentences]
    total_words = sum(sent_words)

    if whole_chapter or total_words <= single_pass_max_words:
        groups = [list(range(len(chapter.sentences)))]
    else:
        n_chunks = max(1, round(total_words / chunk_words))
        target = total_words / n_chunks
        groups, current, current_words = [], [], 0
        for i, s in enumerate(chapter.sentences):
            current.append(i)
            current_words += sent_words[i]
            next_starts_paragraph = i + 1 < len(chapter.sentences) and chapter.sentences[i + 1].line != s.line
            if current_words >= target and next_starts_paragraph and len(groups) < n_chunks - 1:
                groups.append(current)
                current, current_words = [], 0
        if current:
            groups.append(current)

    chunks = [
        ReviewChunk(
            index=gi,
            sentences=[chapter.sentences[i] for i in g],
            word_count=sum(sent_words[i] for i in g),
        )
        for gi, g in enumerate(groups)
        if g
    ]

    # Largest-remainder share of max_issues by word count, at least one per chunk
    total = sum(c.word_count for c in chunks) or 1
    raw = [max_issues * c.word_count / total for c in chunks]
    quotas = [max(1, int(r)) for r in raw]
    remainder = max_issues - sum(quotas)
    for i in sorted(range(len(chunks)), key=lambda i: raw[i] - int(raw[i]), reverse=True):
        if remainder <= 0:
            break
        quotas[i] += 1
        remainder -= 1
    for c, q in zip(chunks, quotas):
        c.quota = q
    return chunks


_QUOTE_CHARS = "\"'“”‘’`"

_CANON_TABLE = str.maketrans({
    "‘": "'", "’": "'", "‚": "'", "‛": "'", "′": "'", "‵": "'", "`": "'",
    "“": '"', "”": '"', "„": '"', "‟": '"', "″": '"', "‶": '"',
    "«": '"', "»": '"',
    " ": " ", " ": " ", " ": " ",
    "–": "-", "—": "-", "―": "-",
})


def _canon(text: str) -> str:
    """1:1 length-preserving normalisation of quotes, dashes and spaces (mirrors the UI anchor resolver)."""
    return text.translate(_CANON_TABLE)


def _find_span(haystack: str, needle: str) -> int:
    """Index of needle in haystack: exact, then quote/dash-normalised, then case-insensitive."""
    if not needle:
        return -1
    idx = haystack.find(needle)
    if idx != -1:
        return idx
    h, n = _canon(haystack), _canon(needle)
    idx = h.find(n)
    if idx != -1:
        return idx
    return h.lower().find(n.lower())


def locate_quote(chapter: NumberedChapter, sentence: Sentence, quote: str) -> Optional[Tuple[int, int]]:
    """Resolve a triage quote to absolute (start, end) offsets in the chapter text.

    Searches the cited sentence first, then its line, then the whole chapter (unique hits only).
    Returns None when the quote can't be anchored, so unanchorable findings are dropped.
    """
    q = quote.strip().strip(_QUOTE_CHARS).strip()
    if q.endswith("...") or q.endswith("…"):
        q = q.rstrip(".…").rstrip()
    if len(q) < 2:
        return None

    line_start, line_end = chapter.lines[sentence.line]
    for lo, hi in ((sentence.start, sentence.end), (line_start, line_end)):
        idx = _find_span(chapter.text[lo:hi], q)
        if idx != -1:
            return lo + idx, lo + idx + len(q)

    idx = _find_span(chapter.text, q)
    if idx != -1 and _find_span(chapter.text[idx + 1 :], q) == -1:
        return idx, idx + len(q)
    return None


_MARKDOWN_MARKERS = re.compile(r"[*_`\[\]#>]")


def derive_prefix_suffix(chapter: NumberedChapter, start: int, end: int, words: int = 5) -> Tuple[str, str]:
    """Take up to `words` words either side of [start, end) from the same line.

    Text beyond a markdown marker is cut, because the editor renders without those characters
    and a prefix containing them would never match during anchoring.
    """
    line = next(((ls, le) for ls, le in chapter.lines if ls <= start < le), (start, end))
    before = chapter.text[line[0] : start]
    after = chapter.text[end : line[1]]

    markers = list(_MARKDOWN_MARKERS.finditer(before))
    if markers:
        before = before[markers[-1].end() :]
    marker = _MARKDOWN_MARKERS.search(after)
    if marker:
        after = after[: marker.start()]

    before_tokens = re.findall(r"\s*\S+\s*", before)
    prefix = "".join(before_tokens[-words:]).lstrip() if before_tokens else before
    after_match = re.match(r"(?:\s*\S+){0,%d}" % words, after)
    suffix = after_match.group(0) if after_match else ""
    return prefix, suffix


# "(see S40)" or "(see S40, S52)" closing a triage note: the other passages a conflict involves
_SEE_SENTENCES = re.compile(r"\s*\(see\s+(S\d+(?:\s*,\s*S\d+)*)\)\s*\.?\s*$", re.IGNORECASE)
MAX_TRIAGE_EVIDENCE = 3


def split_see_refs(note: str, by_id: Dict[str, "Sentence"], own_sid: str) -> Tuple[str, List[Tuple[int, int]]]:
    """The note without its "(see S40)" tail, and the spans of the sentences it names."""
    m = _SEE_SENTENCES.search(note or "")
    if not m:
        return note, []
    spans = []
    for sid in re.split(r"\s*,\s*", m.group(1).upper()):
        sentence = by_id.get(sid)
        if sentence is not None and sid != own_sid and (sentence.start, sentence.end) not in spans:
            spans.append((sentence.start, sentence.end))
    return note[:m.start()].rstrip(), spans[:MAX_TRIAGE_EVIDENCE]


_TRIAGE_LINE = re.compile(
    r"^\s*(?:[-*•]|\d+[.)])?\s*\[?(S\d+)\]?\s*\|\s*([^|]+?)\s*\|"
    r"\s*(?:(?i:(minor|major|critical))\s*\|)?\s*(.+?)\s*\|\s*(.*?)\s*$"
)


def parse_triage_lines(
    text: str,
    chapter: NumberedChapter,
    allowed_sids: Optional[set] = None,
    limit: Optional[int] = None,
) -> List[TriageFinding]:
    """Parse 'S12 | category | "quote" | note' lines, anchoring each quote in the source text."""
    by_id = chapter.by_id()
    findings: List[TriageFinding] = []
    taken: List[Tuple[int, int]] = []
    for raw in (text or "").splitlines():
        m = _TRIAGE_LINE.match(raw)
        if not m:
            continue
        sid, category, severity, quote, note = m.groups()
        sentence = by_id.get(sid)
        if sentence is None or (allowed_sids is not None and sid not in allowed_sids):
            continue
        span = locate_quote(chapter, sentence, quote)
        if span is None:
            continue
        if any(span[0] < e and s < span[1] for s, e in taken):
            continue
        taken.append(span)
        note, evidence = split_see_refs(note, by_id, sid)
        findings.append(
            TriageFinding(
                ref="",
                sid=sid,
                category=re.sub(r"[^a-z\- ]", "", category.lower()).strip() or "general",
                quote=chapter.text[span[0] : span[1]],
                note=note.strip(),
                start=span[0],
                end=span[1],
                severity=(severity or "minor").lower(),
                evidence=evidence,
            )
        )
        if limit is not None and len(findings) >= limit:
            break
    return findings


def build_triage_user_prompt(
    message: str,
    quota: int,
    context_text: str,
    reference_chapters_text: str,
    chapter_path: str,
    numbered_text: str,
    chunk_label: str = "",
    retry_note: str = "",
    criteria: Sequence[str] = (),
    facts: str = "",
    limits: str = "",
) -> str:
    parts = [
        f"AUTHOR_GOAL:\n{message}\n",
        f"MAX_FINDINGS:\n{quota}\n",
    ]
    if criteria:
        parts.append("REVIEW_CRITERIA:\n" + "\n".join(f"- {c}" for c in criteria) + "\n")
    if limits:
        parts.append(f"REVIEW_LIMITS:\n{limits}\n")
    if facts:
        parts.append(f"COMPUTED_FACTS (exact; do not recount or measure):\n{facts}\n")
    parts.append(f"CONTEXT_FILES:\n{context_text or 'None provided.'}\n")
    if reference_chapters_text:
        parts.append(f"REFERENCE_CHAPTERS (context only, do not cite):\n{reference_chapters_text}\n")
    label = f", {chunk_label}" if chunk_label else ""
    parts.append(f"TARGET_TEXT ({chapter_path}{label}):\n{numbered_text}\n")
    if retry_note:
        parts.append(retry_note + "\n")
    parts.append(
        f"Write at most {quota} finding lines now, in sentence order, as "
        f"`S# | category | severity | \"exact words\" | note`, then END."
    )
    return "\n".join(parts)


def triage_allowance(quota: int, numbered_chars: int, retry: bool = False) -> Tuple[int, int]:
    """(output_tokens, thinking_tokens) reserved for a triage call."""
    out = quota * 60 + 200
    think = 600 if retry else max(1500, quota * 150 + estimate_tokens(numbered_chars) // 3)
    return out, think


def fit_triage_chunks(
    chapter: NumberedChapter,
    max_issues: int,
    whole_chapter: bool,
    context_window: int,
    fixed_chars: int,
    endpoint_name: str,
) -> Tuple[List[ReviewChunk], int]:
    """Chunk the chapter so every triage call fits the window, trying smaller chunks as needed.

    `fixed_chars` is everything in a triage call except the chapter text and reference chapters.
    Returns (chunks, spare_chars): the room left in the tightest call, for reference chapters.
    """
    limit = int(context_window * 0.95)
    attempts = [{"whole_chapter": whole_chapter}] + [
        {"chunk_words": w, "single_pass_max_words": w} for w in TRIAGE_CHUNK_STEPS
    ]
    for kwargs in attempts:
        chunks = plan_chunks(chapter, max_issues, **kwargs)
        spare = min(
            int((limit - sum(triage_allowance(c.quota, n))) * CHARS_PER_TOKEN) - fixed_chars - n
            for c in chunks
            for n in [len(render_numbered(chapter, c.sentences))]
        )
        if spare >= 0:
            return chunks, spare
    raise ReviewContextError(
        f"The review instructions and context files need about {estimate_tokens(fixed_chars):,} tokens "
        f"before any chapter text, which leaves too little of '{endpoint_name}''s {context_window:,}-token "
        f"context window to review the chapter. Use fewer or shorter context files, or an endpoint "
        f"with a larger context window."
    )


def fit_reference_chapters(chapters: Sequence[Tuple[str, str]], max_chars: int) -> str:
    """Reference chapters, in plan order, that fit whole in max_chars; the rest are left out."""
    blocks, used = [], 0
    for path, text in chapters:
        block = f'<chapter file="{path}">\n{text}\n</chapter>'
        if used + len(block) + 2 <= max_chars:
            blocks.append(block)
            used += len(block) + 2
    return "\n\n".join(blocks)


def passage_bounds(chapter: NumberedChapter, finding: TriageFinding) -> Tuple[int, int]:
    """Offsets of the flagged sentence, widened if the quote was anchored outside it."""
    sentence = chapter.by_id()[finding.sid]
    return min(sentence.start, finding.start), max(sentence.end, finding.end)


def compose_story_context(
    chapter: NumberedChapter,
    findings: List[TriageFinding],
    reference_chapters_text: str,
    budget_chars: int,
) -> Tuple[str, str]:
    """Pick the story text a compose call can afford: (chapter_text, reference_chapters_text).

    The whole numbered chapter is preferred so suggestions know who the characters are and
    what is happening; when it does not fit, the widest window of sentences around each finding
    that fits is used. Reference chapters are added only if room remains.
    """
    full = render_numbered(chapter, chapter.sentences)
    if len(full) <= budget_chars:
        chapter_text = full
    else:
        for width in COMPOSE_WINDOW_STEPS:
            chapter_text = story_windows(chapter, findings, width)
            if len(chapter_text) <= budget_chars:
                break
    remaining = budget_chars - len(chapter_text)
    references = reference_chapters_text if 0 < len(reference_chapters_text) <= remaining else ""
    return chapter_text, references


def story_windows(chapter: NumberedChapter, findings: List[TriageFinding], width: int) -> str:
    """Numbered sentences within `width` of each finding, with […] marking the gaps."""
    by_index = {s.sid: i for i, s in enumerate(chapter.sentences)}
    ranges: List[List[int]] = []
    for i in sorted(by_index[f.sid] for f in findings):
        lo = max(0, i - width)
        hi = min(len(chapter.sentences), i + width + 1)
        if ranges and lo <= ranges[-1][1]:
            ranges[-1][1] = max(ranges[-1][1], hi)
        else:
            ranges.append([lo, hi])
    windows = [render_numbered(chapter, chapter.sentences[lo:hi]) for lo, hi in ranges]
    text = "\n\n[…]\n\n".join(windows)
    if ranges[0][0] > 0:
        text = "[…]\n\n" + text
    if ranges[-1][1] < len(chapter.sentences):
        text += "\n\n[…]"
    return text


def compose_allowance(
    context_window: int,
    prompt_chars: int,
    n_findings: int,
    min_story_chars: int,
    thinking: bool,
    think_tokens: Optional[int] = None,
    options: int = 1,
) -> Tuple[int, int, int, int]:
    """Budget one compose call: (output_tokens, thinking_tokens, full_thinking_tokens, story_chars).

    `prompt_chars` is the system prompt plus the user prompt without story text. Thinking gets
    its full allowance (`think_tokens`, or the compose per-finding allowance) when the window has
    room, otherwise what is left after the narrowest story windows; the story text then gets
    whatever remains. Each finding's output also returns its other kept `options` as alternatives.
    """
    out = n_findings * (COMPOSE_OUT_PER_FINDING + COMPOSE_OUT_PER_ALTERNATIVE * max(0, options - 1)) + 150
    if not thinking:
        full_think = 500
    elif think_tokens is not None:
        full_think = think_tokens
    else:
        full_think = compose_think_tokens(n_findings, COMPOSE_OPTION_STEPS[-1])
    # 300 chars covers the story section headers, which the prompt without story text lacks
    avail = int(context_window * 0.95) - estimate_tokens(prompt_chars + 300) - out
    think = max(0, min(full_think, avail - estimate_tokens(min_story_chars)))
    story_chars = int((avail - think) * CHARS_PER_TOKEN)
    return out, think, full_think, story_chars


def compose_think_tokens(n_findings: int, options: int) -> int:
    per_finding = COMPOSE_THINK_PER_FINDING_TOKENS + COMPOSE_THINK_PER_OPTION_TOKENS * options
    return COMPOSE_THINK_BASE_TOKENS + per_finding * n_findings


def story_floor_chars(chapter: NumberedChapter, findings: List[TriageFinding]) -> int:
    """Story a call keeps before extra options get room: the whole chapter or wide windows."""
    return min(
        len(render_numbered(chapter, chapter.sentences)),
        len(story_windows(chapter, findings, STORY_FLOOR_SENTENCES)),
    )


def compose_plan(
    context_window: int,
    system_chars: int,
    message: str,
    context_text: str,
    chapter: NumberedChapter,
    findings: List[TriageFinding],
) -> Tuple[int, int]:
    """(batch_size, options per finding) for Stage 3.

    With the fewest options, the batch is the largest (up to COMPOSE_BATCH_SIZE) whose thinking
    keeps most of its full allowance. More options are used only when a batch of at least
    COMPOSE_MIN_BATCH_FOR_OPTIONS still gets full thinking and the story floor.
    """
    min_batch = min(COMPOSE_MIN_BATCH_FOR_OPTIONS, len(findings))
    for options in COMPOSE_OPTION_STEPS[:-1]:
        for size in range(min(COMPOSE_BATCH_SIZE, len(findings)), max(min_batch, 1) - 1, -1):
            sample = findings[:size]
            prompt = build_compose_user_prompt(message, context_text, chapter, sample, max_options=options)
            _, think, full_think, story_chars = compose_allowance(
                context_window, system_chars + len(prompt), size,
                len(story_windows(chapter, sample, COMPOSE_WINDOW_STEPS[-1])),
                thinking=True, think_tokens=compose_think_tokens(size, options), options=options,
            )
            if think >= full_think and story_chars >= story_floor_chars(chapter, sample):
                return size, options
    options = COMPOSE_OPTION_STEPS[-1]
    for size in range(min(COMPOSE_BATCH_SIZE, len(findings)), 1, -1):
        sample = findings[:size]
        prompt = build_compose_user_prompt(message, context_text, chapter, sample, max_options=options)
        _, think, full_think, _ = compose_allowance(
            context_window, system_chars + len(prompt), size,
            len(story_windows(chapter, sample, COMPOSE_WINDOW_STEPS[-1])),
            thinking=True, think_tokens=compose_think_tokens(size, options), options=options,
        )
        if think >= full_think * COMPOSE_MIN_THINK_SHARE:
            return size, options
    return 1, options


def build_compose_user_prompt(
    message: str,
    context_text: str,
    chapter: NumberedChapter,
    findings: List[TriageFinding],
    chapter_text: str = "",
    reference_chapters_text: str = "",
    earlier_notes: str = "",
    notes_max_chars: int = COMPOSE_NOTES_MAX_CHARS,
    max_options: int = COMPOSE_OPTION_STEPS[-1],
) -> str:
    """Show each finding with its sentence (target marked) and one neighbouring sentence each side,
    after the story text the model needs to keep characters and events straight. `earlier_notes`
    is the thinking of a cut-off attempt at the same findings, so a retry builds on it."""
    parts = _story_prompt_parts(message, context_text, chapter, chapter_text, reference_chapters_text)
    blocks = [_finding_block(chapter, f) for f in findings]
    parts.append("FINDINGS:\n\n" + "\n\n".join(blocks) + "\n")
    parts.append(f"MAX_OPTIONS (per finding):\n{max_options}\n")
    parts.extend(_notes_part(earlier_notes, notes_max_chars))
    parts.append("Return the JSON object now, one entry per finding you keep.")
    return "\n".join(parts)


def _story_prompt_parts(
    message: str, context_text: str, chapter: NumberedChapter, chapter_text: str, reference_chapters_text: str
) -> List[str]:
    parts = [
        f"AUTHOR_GOAL:\n{message}\n",
        f"CONTEXT_FILES:\n{context_text or 'None provided.'}\n",
    ]
    if reference_chapters_text:
        parts.append(f"REFERENCE_CHAPTERS (earlier story, for context):\n{reference_chapters_text}\n")
    if chapter_text:
        parts.append(f"CHAPTER_TEXT ({chapter.path}):\n{chapter_text}\n")
    return parts


def _finding_block(chapter: NumberedChapter, f: TriageFinding, note_label: str = "note") -> str:
    """A finding's sentence with the target marked, and one neighbouring sentence each side."""
    by_index = {s.sid: i for i, s in enumerate(chapter.sentences)}
    i = by_index[f.sid]
    prev_s = chapter.sentences[i - 1] if i > 0 else None
    next_s = chapter.sentences[i + 1] if i + 1 < len(chapter.sentences) else None
    lo, hi = passage_bounds(chapter, f)
    marked = chapter.text[lo : f.start] + "⟦" + chapter.text[f.start : f.end] + "⟧" + chapter.text[f.end : hi]
    before = chapter.sentence_text(prev_s) if prev_s else "(start of chapter)"
    after = chapter.sentence_text(next_s) if next_s else "(end of chapter)"
    return (
        f"[{f.ref}] sentence: {f.sid}\n"
        f"category: {f.category}\n"
        f"{note_label}: {f.note}\n"
        f"before: {before}\n"
        f"passage: {marked}\n"
        f"after: {after}"
    )


def findings_text(chapter: NumberedChapter, findings: Sequence[TriageFinding]) -> str:
    """The finding blocks a compose or refine call is given, for telling restated input from drafts."""
    return "\n\n".join(_finding_block(chapter, f) for f in findings)


def _notes_part(earlier_notes: str, notes_max_chars: int) -> List[str]:
    notes_max_chars = min(notes_max_chars, COMPOSE_NOTES_MAX_CHARS)
    # Notes too short to carry the decisions are not worth the room
    if not earlier_notes.strip() or notes_max_chars < 400:
        return []
    notes = earlier_notes.strip()
    if len(notes) > notes_max_chars:
        half = notes_max_chars // 2
        notes = notes[:half] + "\n[…]\n" + notes[-half:]
    return [f"YOUR_EARLIER_NOTES (cut off before the answer):\n{notes}\n"]


def locate_refine_target(text: str, quote: str, prefix: str, suffix: str) -> Optional[Tuple[int, int]]:
    """Offsets of an issue's quote in `text`, using its prefix/suffix to pick the right occurrence."""
    if not quote:
        return None
    for before, after in ((prefix, suffix), (prefix, ""), ("", suffix), ("", "")):
        idx = _find_span(text, before + quote + after)
        if idx == -1:
            continue
        # A bare quote is only trusted when it occurs once
        if not (before or after) and _find_span(text[idx + 1 :], quote) != -1:
            continue
        return idx + len(before), idx + len(before) + len(quote)
    return None


def _comparable(text: str) -> str:
    return re.sub(r"\s+", " ", _MARKDOWN_MARKERS.sub("", _canon(text))).strip()


def build_refine_target(
    path: str,
    saved_text: str,
    quote: str,
    prefix: str,
    suffix: str,
    preceding: str,
    following: str,
    category: str,
    diagnosis: str,
) -> Tuple[NumberedChapter, TriageFinding]:
    """Number the chapter and rebuild the finding for an issue being refined or regenerated.

    The saved chapter is used when the issue's sentence reads the same there as in the editor,
    so the model sees the whole story; otherwise the editor text around the issue stands in.
    """
    editor_text = f"{preceding}{quote}{following}"
    # Without the editor's surrounding text there is nothing to check the saved chapter against
    editor_view = _comparable(editor_text) if (preceding.strip() or following.strip()) else None
    for text in (saved_text, editor_text):
        span = locate_refine_target(text, quote, prefix, suffix) if text else None
        if text is editor_text and span is None:
            span = (len(preceding), len(preceding) + len(quote))
        if span is None:
            continue
        chapter = number_sentences(path, text)
        sentence = next((s for s in reversed(chapter.sentences) if s.start <= span[0]), None)
        if sentence is None:
            continue
        if (
            text is not editor_text
            and editor_view is not None
            and _comparable(chapter.sentence_text(sentence)) not in editor_view
        ):
            continue
        finding = TriageFinding(
            ref="F1",
            sid=sentence.sid,
            category=(category or "style").lower(),
            quote=text[span[0] : span[1]],
            note=diagnosis,
            start=span[0],
            end=span[1],
        )
        return chapter, finding
    raise ValueError("Could not find the passage to revise.")


def previous_passage(chapter: NumberedChapter, finding: TriageFinding, previous_replacement: str) -> str:
    """The flagged sentence as the last suggestion would leave it."""
    lo, hi = passage_bounds(chapter, finding)
    return chapter.text[lo : finding.start] + previous_replacement + chapter.text[finding.end : hi]


def refine_think_tokens(options: int) -> int:
    return REFINE_THINK_BASE_TOKENS + REFINE_THINK_PER_OPTION_TOKENS * options


def refine_option_count(
    context_window: int, prompt_chars: int, chapter: NumberedChapter, finding: TriageFinding
) -> int:
    """Most options a refine call can weigh with full thinking while the story keeps its floor.

    `prompt_chars` is the system prompt plus the user prompt without story text. Story comes
    first, so a small window gets fewer options rather than less of the scene.
    """
    floor = story_floor_chars(chapter, [finding])
    min_story = len(story_windows(chapter, [finding], COMPOSE_WINDOW_STEPS[-1]))
    for options in REFINE_OPTION_STEPS:
        _, think, full, story_chars = compose_allowance(
            context_window, prompt_chars, 1, min_story, thinking=True, think_tokens=refine_think_tokens(options)
        )
        if think >= full and story_chars >= floor:
            return options
    return REFINE_OPTION_STEPS[-1]


def build_refine_user_prompt(
    message: str,
    context_text: str,
    chapter: NumberedChapter,
    finding: TriageFinding,
    previous_passage_text: str = "",
    guidance: str = "",
    chapter_text: str = "",
    reference_chapters_text: str = "",
    earlier_notes: str = "",
    notes_max_chars: int = COMPOSE_NOTES_MAX_CHARS,
    max_options: int = REFINE_OPTION_STEPS[-1],
) -> str:
    """Compose-style prompt for revising one passage again, with the last suggestion and any guidance."""
    parts = _story_prompt_parts(message, context_text, chapter, chapter_text, reference_chapters_text)
    parts.append("FINDING:\n\n" + _finding_block(chapter, finding, note_label="diagnosis") + "\n")
    if previous_passage_text.strip():
        parts.append(f"PREVIOUS_SUGGESTION:\n{previous_passage_text.strip()}\n")
    if guidance.strip():
        parts.append(f"AUTHOR_GUIDANCE:\n{guidance.strip()}\n")
    parts.append(f"MAX_OPTIONS:\n{max_options}\n")
    parts.extend(_notes_part(earlier_notes, notes_max_chars))
    if guidance.strip():
        parts.append("Revise the passage as AUTHOR_GUIDANCE asks and return the JSON object now.")
    else:
        parts.append("Write a revision that fixes the problem differently from PREVIOUS_SUGGESTION and return the JSON object now.")
    return "\n".join(parts)


def _extract_json_objects(text: str, key: str) -> List[Dict[str, Any]]:
    """Pull complete JSON objects containing `key` out of truncated or noisy output."""
    results = []
    for m in re.finditer(r'["\']%s["\']\s*:' % re.escape(key), text):
        open_pos = text.rfind("{", 0, m.start())
        if open_pos == -1:
            continue
        depth, in_string, escape, close_pos = 0, False, False, -1
        for i in range(open_pos, len(text)):
            c = text[i]
            if escape:
                escape = False
                continue
            if c == "\\":
                escape = True
                continue
            if c == '"':
                in_string = not in_string
                continue
            if not in_string:
                if c == "{":
                    depth += 1
                elif c == "}":
                    depth -= 1
                    if depth == 0:
                        close_pos = i
                        break
        if close_pos != -1:
            try:
                obj = json.loads(text[open_pos : close_pos + 1])
                if isinstance(obj, dict) and key in obj:
                    results.append(obj)
            except Exception:
                pass
    return results


def _extract_individual_issues(text: str) -> List[Dict[str, Any]]:
    """Fallback scanner to extract complete individual issue dictionaries from truncated or messy JSON."""
    results = []
    # Find positions where "exact_quote" occurs
    matches = list(re.finditer(r'["\']exact_quote["\']\s*:', text))
    for m in matches:
        eq_pos = m.start()
        # Find opening brace before this key
        open_pos = text.rfind('{', 0, eq_pos)
        if open_pos == -1:
            continue
        # Find closing brace by balancing braces
        depth = 0
        in_string = False
        escape = False
        close_pos = -1
        for i in range(open_pos, len(text)):
            c = text[i]
            if escape:
                escape = False
                continue
            if c == '\\':
                escape = True
                continue
            if c == '"':
                in_string = not in_string
                continue
            if not in_string:
                if c == '{':
                    depth += 1
                elif c == '}':
                    depth -= 1
                    if depth == 0:
                        close_pos = i
                        break
        if close_pos != -1:
            candidate = text[open_pos : close_pos + 1]
            try:
                obj = json.loads(candidate)
                if isinstance(obj, dict) and "exact_quote" in obj:
                    results.append(obj)
            except Exception:
                pass
    return results


def parse_review_issues(raw_output: str, max_issues: int) -> List[Dict[str, Any]]:
    """Parse JSON issues array from the review generator output, with robust recovery for truncated or dirty JSON."""
    if not raw_output or not raw_output.strip():
        return []

    # 1. Clean out any reasoning tags that might be in the output
    clean = re.sub(r'<think>[\s\S]*?</think>', '', raw_output, flags=re.IGNORECASE)
    clean = re.sub(r'<\|?channel\|?>[\s\S]*?<[\|/]?channel[\|>]', '', clean, flags=re.IGNORECASE)

    issues_raw = None

    # 2. First, check for ```json ... ``` or ``` ... ``` code fences from last to first
    fence_matches = re.findall(r"```(?:json)?\s*([\s\S]*?)\s*```", clean, re.IGNORECASE)
    for fence in reversed(fence_matches):
        fence_clean = fence.strip()
        try:
            parsed = json.loads(fence_clean)
            if isinstance(parsed, list):
                issues_raw = parsed
                break
            if isinstance(parsed, dict) and isinstance(parsed.get("issues"), list):
                issues_raw = parsed["issues"]
                break
        except Exception:
            pass

        s_idx = fence_clean.find("[")
        e_idx = fence_clean.rfind("]")
        if s_idx != -1 and e_idx > s_idx:
            try:
                parsed = json.loads(fence_clean[s_idx : e_idx + 1])
                if isinstance(parsed, list):
                    issues_raw = parsed
                    break
            except Exception:
                pass

    # 3. If no fence matched, search for JSON array [ ... ] iterating backwards over all '['
    if issues_raw is None:
        open_brackets = [m.start() for m in re.finditer(r"\[", clean)]
        for s_idx in reversed(open_brackets):
            e_idx = clean.rfind("]")
            if e_idx > s_idx:
                try:
                    parsed = json.loads(clean[s_idx : e_idx + 1])
                    if isinstance(parsed, list):
                        issues_raw = parsed
                        break
                except Exception:
                    pass

    # 4. Check for { "issues": [...] } iterating backwards over all '{'
    if issues_raw is None:
        open_braces = [m.start() for m in re.finditer(r"\{", clean)]
        for b_idx in reversed(open_braces):
            e_brace = clean.rfind("}")
            if e_brace > b_idx:
                try:
                    parsed = json.loads(clean[b_idx : e_brace + 1])
                    if isinstance(parsed, dict) and isinstance(parsed.get("issues"), list):
                        issues_raw = parsed["issues"]
                        break
                except Exception:
                    pass

    # 5. Robust Fallback: If full JSON parse failed (e.g. truncated JSON or syntax glitch),
    # extract individual issue objects using regex / balanced braces
    if not isinstance(issues_raw, list) or len(issues_raw) == 0:
        extracted = _extract_individual_issues(clean)
        if extracted:
            issues_raw = extracted

    if not isinstance(issues_raw, list):
        return []

    parsed_issues = []
    for idx, item in enumerate(issues_raw):
        if not isinstance(item, dict):
            continue
        exact_quote = str(item.get("exact_quote") or item.get("target_quote") or "").strip()
        if not exact_quote:
            continue

        raw_source_ref = item.get("source_ref")
        source_ref = None
        if isinstance(raw_source_ref, str) and raw_source_ref.strip():
            # Could be "characters/elena.md:24" or "characters/elena.md"
            parts = raw_source_ref.strip().rsplit(":", 1)
            if len(parts) == 2 and parts[1].isdigit():
                source_ref = {"file": parts[0], "line_hint": int(parts[1])}
            else:
                source_ref = {"file": raw_source_ref.strip()}
        elif isinstance(raw_source_ref, dict):
            f_val = str(raw_source_ref.get("file") or raw_source_ref.get("filePath") or "").strip()
            if f_val:
                source_ref = {"file": f_val}
                if raw_source_ref.get("excerpt"):
                    source_ref["excerpt"] = str(raw_source_ref["excerpt"]).strip()
                line_val = raw_source_ref.get("line_hint") or raw_source_ref.get("line")
                if line_val is not None and str(line_val).isdigit():
                    source_ref["line_hint"] = int(line_val)

        prefix = str(item.get("prefix") or item.get("prefix_context") or "")
        suffix = str(item.get("suffix") or item.get("suffix_context") or "")

        issue = {
            "id": str(item.get("id") or f"issue-{idx + 1}-{uuid.uuid4().hex[:6]}"),
            "chapter": str(item.get("chapter") or ""),
            "category": str(item.get("category") or "general").lower(),
            "diagnosis": str(item.get("diagnosis") or ""),
            "prefix": prefix,
            "exact_quote": exact_quote,
            "suffix": suffix,
            "suggested_replacement": str(item.get("suggested_replacement") or ""),
            "status": "pending",
        }
        if source_ref:
            issue["source_ref"] = source_ref
        # Raw here; the harness review normalizes them (harness_issue_alternatives) once anchored
        if isinstance(item.get("alternatives"), list):
            issue["alternatives"] = item["alternatives"]

        parsed_issues.append(issue)
        if len(parsed_issues) >= max_issues:
            break

    return parsed_issues



def parse_compose_output(raw_output: str) -> Dict[str, Dict[str, Any]]:
    """Map finding ref -> {diagnosis, revised_passage | suggested_replacement, alternatives?}."""
    clean = re.sub(r"<think>[\s\S]*?</think>", "", raw_output or "", flags=re.IGNORECASE)
    clean = re.sub(r"```(?:json)?\s*", "", clean, flags=re.IGNORECASE).replace("```", "")
    entries: List[Dict[str, Any]] = []
    start, end = clean.find("{"), clean.rfind("}")
    if start != -1 and end > start:
        try:
            obj = json.loads(clean[start : end + 1])
            if isinstance(obj, dict) and isinstance(obj.get("issues"), list):
                entries = [e for e in obj["issues"] if isinstance(e, dict)]
        except Exception:
            pass
    if not entries:
        entries = _extract_json_objects(clean, "ref")

    out: Dict[str, Dict[str, Any]] = {}
    for e in entries:
        ref = str(e.get("ref") or "").strip().strip("[]")
        if not ref:
            continue
        entry = {"diagnosis": str(e.get("diagnosis") or "").strip()}
        if isinstance(e.get("revised_passage"), str) and e["revised_passage"].strip():
            entry["revised_passage"] = e["revised_passage"].strip().replace("⟦", "").replace("⟧", "")
        elif e.get("suggested_replacement") is not None:
            entry["suggested_replacement"] = str(e["suggested_replacement"]).strip()
        else:
            continue
        alternatives = e.get("alternatives")
        if isinstance(alternatives, list):
            entry["alternatives"] = [
                a.strip().replace("⟦", "").replace("⟧", "") for a in alternatives if isinstance(a, str) and a.strip()
            ]
        out[ref] = entry
    return out


def parse_refine_output(raw_output: str) -> Optional[str]:
    """The revised passage from a refine call's JSON (the last complete one), or None."""
    clean = re.sub(r"<think>[\s\S]*?</think>", "", raw_output or "", flags=re.IGNORECASE)
    for obj in reversed(_extract_json_objects(clean, "revised_passage")):
        value = obj.get("revised_passage")
        if isinstance(value, str) and value.strip():
            return value.strip().replace("⟦", "").replace("⟧", "")
    return None


_DIFF_TOKEN = re.compile(r"\w+(?:['’]\w+)*|\s+|[^\w\s]")


def _has_word(tokens: List[str]) -> bool:
    return any(re.search(r"\w", t) for t in tokens)


def diff_revision(original: str, revised: str) -> Optional[Tuple[int, int, str]]:
    """Smallest whole-token span of `original` that `revised` changes.

    Returns (start, end, replacement) relative to `original`, or None when nothing changed
    or the revision is a fragment rather than a rewrite of the passage. Pure insertions and
    deletions are widened by a neighbouring word so the highlight is visible and the
    replacement is never empty.
    """
    a, b = _DIFF_TOKEN.findall(original), _DIFF_TOKEN.findall(revised)
    matcher = difflib.SequenceMatcher(None, a, b, autojunk=False)
    ops = [op for op in matcher.get_opcodes() if op[0] != "equal"]
    if not ops:
        return None
    # A reply of just the new words ("Elara") would otherwise replace the whole sentence
    words_a, words_b = sum(1 for t in a if re.match(r"\w", t)), sum(1 for t in b if re.match(r"\w", t))
    if words_a >= 8 and words_b < 0.4 * words_a and matcher.ratio() < 0.5:
        return None

    i1, i2, j1, j2 = ops[0][1], ops[-1][2], ops[0][3], ops[-1][4]
    # Widen with shared neighbours until both sides contain a word (a, b match outside the span)
    while not (_has_word(a[i1:i2]) and _has_word(b[j1:j2])):
        if i2 < len(a):
            i2, j2 = i2 + 1, j2 + 1
        elif i1 > 0:
            i1, j1 = i1 - 1, j1 - 1
        else:
            break
    # Never start or end the highlight on shared whitespace
    while i1 < i2 and j1 < j2 and a[i1] == b[j1] and a[i1].isspace():
        i1, j1 = i1 + 1, j1 + 1
    while i2 > i1 and j2 > j1 and a[i2 - 1] == b[j2 - 1] and a[i2 - 1].isspace():
        i2, j2 = i2 - 1, j2 - 1

    start = sum(len(t) for t in a[:i1])
    end = start + sum(len(t) for t in a[i1:i2])
    return start, end, "".join(b[j1:j2])


class CallResult:
    """Outcome of one streamed model call."""

    def __init__(self):
        self.content = ""
        self.thinking = ""
        self.tripped: Optional[str] = None
        self.finish_reason: Optional[str] = None
        self.usage: Dict[str, Any] = {}
        self.duration = 0.0
        self.session_id: Optional[str] = None  # the harness conversation, when the call was a harness turn

    @property
    def ran_out(self) -> bool:
        """True when the call ended because of a budget, not because the model finished."""
        return bool(self.tripped) or self.finish_reason == "length"

    @property
    def prompt_tokens(self) -> int:
        """Prompt tokens the endpoint reported (0 when it sent no usage)."""
        return _usage_int(self.usage, "prompt_tokens")

    @property
    def completion_tokens(self) -> int:
        """Completion tokens the endpoint reported (0 when it sent no usage)."""
        return _usage_int(self.usage, "completion_tokens")


def _usage_int(usage: Dict[str, Any], key: str) -> int:
    try:
        return max(0, int((usage or {}).get(key) or 0))
    except (TypeError, ValueError):
        return 0


def stream_model_call(
    client: llm.LLMClient,
    system_prompt: str,
    user_prompt: str,
    result: CallResult,
    *,
    max_tokens: int,
    temperature: float,
    reasoning: Optional[str],
    stop_event,
    guard: Optional[ThinkingGuard] = None,
    timeout_s: float = 300.0,
    guard_output: bool = False,
) -> Iterator[Tuple[str, str]]:
    """Stream one call, yielding ("thinking"|"chunk"|"tripped", text) and filling `result`.

    When the guard trips, the stream is closed (which closes the HTTP response) so the
    endpoint stops spending tokens, instead of silently draining thinking to max_tokens.
    `guard_output` also checks the visible answer (letters: a section heading written twice).
    """
    start = time.time()
    used_stream = False
    try:
        gen = client.generate(
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            stream=True,
            temperature=temperature,
            max_tokens=max_tokens,
            stop_event=stop_event,
            reasoning=reasoning,
        )
        if hasattr(gen, "__iter__"):
            used_stream = True
            try:
                for kind, chunk in gen:
                    if stop_event is not None and stop_event.is_set():
                        return
                    # Once the answer is coming, let it finish rather than discard it at the cap
                    answering = kind == "chunk" or bool(result.content)
                    if time.time() - start > timeout_s + (ANSWER_GRACE_SECONDS if answering else 0):
                        raise TimeoutError(f"Review model call exceeded {timeout_s:.0f}s wall-clock timeout.")
                    if kind == "thinking":
                        result.thinking += chunk
                        yield "thinking", chunk
                        reason = guard.check(result.thinking) if guard else None
                        if reason:
                            result.tripped = reason
                            yield "tripped", reason
                            break
                    elif kind == "chunk":
                        result.content += chunk
                        yield "chunk", chunk
                        reason = guard.check_output(result.content) if (guard and guard_output) else None
                        if reason:
                            result.tripped = reason
                            yield "tripped", reason
                            break
            finally:
                close = getattr(gen, "close", None)
                if callable(close):
                    close()
    except (TimeoutError, llm.EndpointTimeout):
        # A silent endpoint would only keep a blocking retry of the same request waiting longer
        raise
    except Exception:
        if stop_event is not None and stop_event.is_set():
            return
        if result.content or result.thinking:
            raise
        used_stream = False

    if not used_stream or (not result.content and not result.thinking and not result.tripped):
        if stop_event is not None and stop_event.is_set():
            return
        # The blocking fallback cannot be stopped mid-call, so it gets only what is left of the cap
        remaining = timeout_s - (time.time() - start)
        if remaining < 1:
            raise TimeoutError(f"Review model call exceeded {timeout_s:.0f}s wall-clock timeout.")
        try:
            result.content = client.generate_to_completion(
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                temperature=temperature,
                max_tokens=max_tokens,
                reasoning=reasoning,
                timeout=remaining,
            ) or ""
        except requests.exceptions.Timeout as e:
            raise TimeoutError(f"Review model call exceeded {timeout_s:.0f}s wall-clock timeout.") from e
        thinking = getattr(client, "last_thinking_output", None)
        result.thinking = thinking if isinstance(thinking, str) else ""

    result.duration = time.time() - start
    if result.tripped:
        # The stream was cut before the usage frame arrived; client attrs may be from a prior call
        result.usage = {
            "prompt_tokens": estimate_tokens(len(system_prompt) + len(user_prompt)),
            "completion_tokens": estimate_tokens(len(result.thinking) + len(result.content)),
            "estimated": True,
        }
        return
    usage = getattr(client, "last_usage", None)
    result.usage = usage if isinstance(usage, dict) else {}
    finish = getattr(client, "last_finish_reason", None)
    result.finish_reason = finish if isinstance(finish, str) else None


def revision_span(chapter: NumberedChapter, finding: TriageFinding, revised: str) -> Optional[Dict[str, str]]:
    """The span a whole-sentence revision changes, as {prefix, exact_quote, suffix, suggested_replacement}."""
    lo, hi = passage_bounds(chapter, finding)
    change = diff_revision(chapter.text[lo:hi], revised)
    if change is None or not change[2].strip():
        return None
    start, end = lo + change[0], lo + change[1]
    prefix, suffix = derive_prefix_suffix(chapter, start, end)
    return {"prefix": prefix, "exact_quote": chapter.text[start:end], "suffix": suffix, "suggested_replacement": change[2]}


MAX_HARNESS_ALTERNATIVES = 4
# MCP privacy redactions and the bridge's harness-safe placeholders, never real prose
_HARNESS_PLACEHOLDER_RE = re.compile(
    r"\[(?:INTIMATE SCENE|MCP_REDACTED|REDACTED|Persisted directly|Unsanitized replacement)", re.IGNORECASE
)


def harness_issue_alternatives(issue: Dict[str, Any]) -> List[Dict[str, str]]:
    """A harness issue's `alternatives` in the pipeline's span form, ready for the editor.

    Harnesses (and the MCP bridge) write each alternative as another replacement for the
    issue's own `exact_quote`, or as an object with `suggested_replacement` and optionally its
    own `exact_quote`/`prefix`/`suffix`. Empty, duplicate and placeholder ones are dropped.
    """
    quote = str(issue.get("exact_quote") or "")
    seen = {str(issue.get("suggested_replacement") or "").strip()}
    out: List[Dict[str, str]] = []
    for alt in issue.get("alternatives") or []:
        if isinstance(alt, str):
            alt = {"suggested_replacement": alt}
        if not isinstance(alt, dict):
            continue
        replacement = str(alt.get("suggested_replacement") or alt.get("replacement") or "").strip()
        if not replacement or replacement in seen or _HARNESS_PLACEHOLDER_RE.search(replacement):
            continue
        seen.add(replacement)
        alt_quote = str(alt.get("exact_quote") or "").strip()
        if alt_quote and alt_quote != quote:
            span = {"prefix": str(alt.get("prefix") or ""), "exact_quote": alt_quote, "suffix": str(alt.get("suffix") or "")}
        else:
            span = {"prefix": str(issue.get("prefix") or ""), "exact_quote": quote, "suffix": str(issue.get("suffix") or "")}
        out.append({**span, "suggested_replacement": replacement})
        if len(out) >= MAX_HARNESS_ALTERNATIVES:
            break
    return out


def build_issue(
    chapter: NumberedChapter, finding: TriageFinding, composed: Dict[str, Any]
) -> Optional[Dict[str, Any]]:
    """Turn a composed finding into an editor issue, or None if it has no usable change.

    With `revised_passage` the highlighted span is whatever the rewrite changed, so a fix that
    also needs a neighbouring word (an article, a preposition) replaces that word too. The other
    options the model kept come along as `alternatives`, in its order, each with its own span.
    """
    if composed.get("revised_passage"):
        span = revision_span(chapter, finding, composed["revised_passage"])
    else:
        replacement = composed.get("suggested_replacement") or ""
        prefix, suffix = derive_prefix_suffix(chapter, finding.start, finding.end)
        span = {
            "prefix": prefix, "exact_quote": chapter.text[finding.start : finding.end], "suffix": suffix,
            "suggested_replacement": replacement,
        } if replacement.strip() else None
    if span is None:
        return None
    issue = {
        "id": f"issue-{finding.ref}-{uuid.uuid4().hex[:6]}",
        "chapter": chapter.path,
        "category": finding.category,
        "diagnosis": composed.get("diagnosis") or finding.note,
        **span,
        "status": "pending",
    }
    alternatives: List[Dict[str, str]] = []
    for revised in composed.get("alternatives") or []:
        alt = revision_span(chapter, finding, revised)
        if alt and alt != span and alt not in alternatives:
            alternatives.append(alt)
    if alternatives:
        issue["alternatives"] = alternatives
    return issue
