"""Draft an image prompt from the manuscript around an Imagine insertion point.

Pure helpers (scene splitting, context matching, length budgeting, output
cleanup) live here so they are testable without an LLM; the router owns the
model call. The system prompt is `prompts/image-prompt.md`, editable from
Settings → Context → Agent prompts.
"""
from __future__ import annotations

import re
from typing import Any, Dict, Iterable, List, Optional, Tuple

from api.services.folder_rules import PLANS_FOLDER

PROMPT_FILE = "image-prompt.md"

#: Folders that never feed image context: chapters arrive as the excerpt,
#: writing styles are prose guidance (the visual style is the Look), and
#: prompts are agent instructions, and plans are not written yet.
EXCLUDED_FOLDERS = {"chapters", "styles", "prompts", PLANS_FOLDER}

#: How many paragraphs right before the insertion point are "the moment".
IMMEDIATE_PARAGRAPHS = 3

#: Known hard prompt limits (characters) when the provider entry sets none.
#: Matched by provider, then by a substring of the model name.
_KNOWN_LIMITS: List[Tuple[str, str, int]] = [
    ("openai-compatible", "dall-e-2", 1000),
    ("openai-compatible", "dall-e-3", 4000),
    ("openai-compatible", "gpt-image", 32000),
    ("stability", "", 10000),
]

#: Provider names that share the OpenAI-compatible limits.
_OPENAI_ALIASES = ("openai", "lmstudio", "local")


def canonical_provider(provider: Optional[str]) -> str:
    p = str(provider or "openai-compatible").strip().lower()
    return "openai-compatible" if p in _OPENAI_ALIASES else p


def known_limit(provider: Optional[str], model: Optional[str]) -> Optional[int]:
    """Known hard prompt limit for a provider/model, or None."""
    p = canonical_provider(provider)
    m = str(model or "").strip().lower()
    for kp, needle, limit in _KNOWN_LIMITS:
        if kp == p and needle in m:
            return limit
    return None


def known_limits_table() -> List[Dict[str, Any]]:
    """The known-limit table for the settings UI (one source of truth)."""
    return [{"provider": p, "model_contains": needle, "limit": limit}
            for p, needle, limit in _KNOWN_LIMITS]


def provider_aliases() -> Dict[str, str]:
    return {a: "openai-compatible" for a in _OPENAI_ALIASES}


#: `compose_final_prompt` joins prompt and look with this separator.
LOOK_SEPARATOR = "\nStyle: "

#: Floor for a usable prompt once the look has taken its share.
MIN_PROMPT_BUDGET = 40

_SCENE_BREAK = re.compile(r"^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,}|(?:~\s*){3,}|#+|#{1,6}\s.*)\s*$")


# ---------------------------------------------------------------------------
# Prompt length
# ---------------------------------------------------------------------------

def uses_edit_model(entry: Optional[Dict[str, Any]], for_edit: bool) -> bool:
    """True when an edit request runs on the entry's separate edit model.
    Without an `edit_model`, edits use the generation model and its limit."""
    return bool(for_edit and isinstance(entry, dict)
                and str(entry.get("edit_model") or "").strip())


def prompt_char_limit(entry: Optional[Dict[str, Any]], for_edit: bool = False) -> Optional[int]:
    """Hard prompt limit for the active image provider entry, or None.

    Generation reads `model`/`max_prompt_chars`; an edit with a separate
    `edit_model` reads `edit_model`/`edit_max_prompt_chars`. An explicit
    positive limit wins; otherwise a known provider/model limit applies;
    otherwise there is no limit."""
    if not isinstance(entry, dict):
        return None
    edit = uses_edit_model(entry, for_edit)
    raw = entry.get("edit_max_prompt_chars" if edit else "max_prompt_chars")
    try:
        explicit = int(raw) if raw not in (None, "") else 0
    except (TypeError, ValueError):
        explicit = 0
    if explicit > 0:
        return explicit
    return known_limit(entry.get("provider"), entry.get("edit_model" if edit else "model"))


def prompt_budget(limit: Optional[int], look: Optional[str]) -> Optional[int]:
    """Characters left for the generated prompt after the look is appended.

    Raises ValueError when the look alone leaves no usable room."""
    if limit is None:
        return None
    look = (look or "").strip()
    overhead = len(LOOK_SEPARATOR) + len(look) if look else 0
    budget = limit - overhead
    if budget < MIN_PROMPT_BUDGET:
        raise ValueError(
            f"The selected look uses {overhead} of the provider's {limit}-character "
            "prompt limit, leaving no room for a scene description — shorten the "
            "look or raise the limit in Settings → Imagine.")
    return budget


def fit_to_budget(text: str, budget: Optional[int]) -> Tuple[str, bool]:
    """Trim to the budget at the last phrase boundary. Returns (text, trimmed)."""
    if budget is None or len(text) <= budget:
        return text, False
    cut = text[:budget]
    boundary = max(cut.rfind(", "), cut.rfind(". "), cut.rfind("; "))
    if boundary >= budget // 2:
        cut = cut[:boundary]
    else:
        space = cut.rfind(" ")
        if space >= budget // 2:
            cut = cut[:space]
    return cut.rstrip(" ,;:-"), True


def clean_model_output(raw: str) -> str:
    """Strip wrappers models add despite instructions: fences, labels, quotes."""
    text = (raw or "").strip()
    text = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", text).strip()
    text = re.sub(r"^(?:\*\*)?(?:image\s+)?prompt(?:\*\*)?\s*:(?:\*\*)?\s*", "", text, flags=re.I).strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'“”":
        text = text[1:-1].strip()
    if text.startswith("“") and text.endswith("”"):
        text = text[1:-1].strip()
    return re.sub(r"\s+", " ", text).strip()


def strip_look_echo(prompt: str, look: Optional[str]) -> str:
    """Remove phrases of the look that the model echoed into the prompt.

    The look is appended at generation time, so an echo would duplicate it
    (and spend the length budget twice). Only whole comma/period-delimited
    phrases that match a look phrase exactly (case-insensitive) are removed —
    the model's own wording is never touched."""
    if not look or not look.strip():
        return prompt
    look_phrases = {p.strip().lower() for p in re.split(r"[,;.\n]", look) if p.strip()}
    if not look_phrases:
        return prompt
    # Split keeping the delimiter that ended each phrase.
    pieces = re.split(r"([,;.](?:\s+|$))", prompt)
    kept: List[str] = []
    for i in range(0, len(pieces), 2):
        phrase = pieces[i]
        delim = pieces[i + 1] if i + 1 < len(pieces) else ""
        if phrase.strip().lower() in look_phrases:
            continue
        kept.append(phrase + delim)
    out = "".join(kept).strip()
    return out.rstrip(" ,;") or prompt


# ---------------------------------------------------------------------------
# Manuscript excerpt
# ---------------------------------------------------------------------------

def split_paragraphs(text: str) -> List[str]:
    normalized = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    return [p.strip() for p in re.split(r"\n\s*\n", normalized) if p.strip()]


def scene_start(paragraphs: List[str]) -> int:
    """Index of the first paragraph of the current scene (after the last
    scene break or heading before the insertion point)."""
    for i in range(len(paragraphs) - 1, -1, -1):
        if _SCENE_BREAK.match(paragraphs[i]):
            return i + 1
    return 0


def build_excerpt(text_before: str, char_budget: int) -> Tuple[str, str, List[str]]:
    """Split the text before the insertion point into the immediate moment
    and earlier context, filling the budget closest-first.

    Returns (immediate, earlier, scene_paragraphs). `scene_paragraphs` is the
    whole current scene, used for character/lore matching."""
    paragraphs = split_paragraphs(text_before)
    start = scene_start(paragraphs)
    scene = [p for p in paragraphs[start:] if not _SCENE_BREAK.match(p)]
    if not scene:
        # Insertion right after a break: the previous scene is the context.
        scene = [p for p in paragraphs if not _SCENE_BREAK.match(p)]

    immediate_parts = scene[-IMMEDIATE_PARAGRAPHS:]
    immediate = "\n\n".join(immediate_parts)
    if len(immediate) > char_budget:
        immediate = immediate[-char_budget:]
    remaining = char_budget - len(immediate)

    # Everything earlier in the chapter, closest first, scene breaks kept as
    # markers so the model knows where the current scene begins.
    earlier_pool = paragraphs[:len(paragraphs) - len(immediate_parts)] if immediate_parts else paragraphs
    picked: List[str] = []
    for p in reversed(earlier_pool):
        if _SCENE_BREAK.match(p):
            p = "* * *"
        cost = len(p) + 2
        if cost > remaining:
            break
        picked.append(p)
        remaining -= cost
    earlier = "\n\n".join(reversed(picked))
    return immediate, earlier, scene


# ---------------------------------------------------------------------------
# Context selection
# ---------------------------------------------------------------------------

def _folder(path: str) -> str:
    return path.split("/")[0] if "/" in path else ""


def _is_manifest(path: str) -> bool:
    folder = _folder(path)
    return bool(folder) and path.split("/")[-1] == f"{folder.upper()}.md"


_HONORIFICS = {"dr", "mr", "mrs", "ms", "mx", "st", "prof", "sr", "jr", "capt", "lt", "sgt"}


def _manifest_title(description: str) -> str:
    """Leading name in a manifest description ("Dr. Lena Hayes. Scientist…"
    → "dr. lena hayes"): words up to the first full stop that does not end
    an honorific. Empty unless it is a short, capitalised name."""
    words: List[str] = []
    for word in (description or "").split():
        bare = word.rstrip(".,;:")
        if not bare or not bare[0].isupper():
            break
        words.append(word.rstrip(",;:"))
        if word.endswith(".") and bare.lower() not in _HONORIFICS:
            break
        if len(words) > 5:
            return ""
    title = " ".join(words).rstrip(".").lower()
    return title if 0 < len(words) <= 5 else ""


def _name_terms(path: str, description: str) -> Tuple[List[str], List[str]]:
    """(phrases, tokens) a file can be mentioned by.

    Phrases come from the file stem ("beach_club_pool" → "beach club pool")
    and the manifest title ("Dr. Lena Hayes. Scientist…" → "Dr. Lena Hayes").
    Tokens are the individual name words, used for characters (first or last
    name alone) and for multi-word lore names (all words present)."""
    stem = path.split("/")[-1].rsplit(".", 1)[0]
    stem_phrase = re.sub(r"[_\-]+", " ", stem).strip().lower()
    phrases = [stem_phrase] if stem_phrase else []
    title = _manifest_title(description)
    if title and title not in phrases:
        phrases.append(title)
    tokens = [t for t in re.split(r"\s+", stem_phrase) if len(t) >= 3 and not t.isdigit()]
    return phrases, tokens


def _mentions(term: str, text_lower: str) -> List[int]:
    return [m.start() for m in re.finditer(r"(?<![\w])" + re.escape(term) + r"(?![\w])", text_lower)]


def select_context_files(files: Iterable[Dict[str, Any]], scene_text: str,
                         blocked: Iterable[str] = ()) -> List[str]:
    """Workspace files whose subject is mentioned in the current scene,
    most relevant first (mention count, weighted towards the insertion
    point).

    Characters match on their full name or any single name word; other
    reference folders (lore, places, items…) match on their full name or
    when every name word appears in the scene."""
    blocked = set(blocked)
    text_lower = (scene_text or "").lower()
    length = max(len(text_lower), 1)
    scored: List[Tuple[float, str]] = []
    for f in files:
        path = str(f.get("path") or "")
        folder = _folder(path)
        if not path.endswith(".md") or not folder or folder.lower() in EXCLUDED_FOLDERS:
            continue
        if _is_manifest(path) or path in blocked or f"{folder}/{folder.upper()}.md" in blocked:
            continue
        phrases, tokens = _name_terms(path, str(f.get("description") or ""))
        positions: List[int] = []
        for phrase in phrases:
            positions += _mentions(phrase, text_lower)
        is_character = "character" in folder.lower()
        if is_character:
            for t in tokens:
                positions += _mentions(t, text_lower)
        elif not positions and len(tokens) > 1:
            token_hits = [_mentions(t, text_lower) for t in tokens]
            if all(token_hits):
                positions = [min(h) for h in token_hits]
        if not positions:
            continue
        # Later mentions (closer to the insertion point) weigh up to 2x.
        score = sum(1 + p / length for p in set(positions))
        if is_character:
            score += 0.5
        scored.append((score, path))
    scored.sort(key=lambda s: (-s[0], s[1]))
    return [p for _, p in scored]


# ---------------------------------------------------------------------------
# Model-assisted selection (non-standard folders, unnamed references)
# ---------------------------------------------------------------------------

SELECTION_PROMPT_FILE = "image-context.md"

#: Index limits for the selection step — one line per file, kept small.
MAX_CANDIDATES = 150
SUMMARY_CHARS = 220


def candidate_files(files: Iterable[Dict[str, Any]], blocked: Iterable[str] = ()) -> List[Dict[str, Any]]:
    """Every workspace file that could describe something visible: all
    folders except chapters/styles/prompts/plans (characters, lore, places, items
    — standard or not, with or without a manifest), minus manifests and
    blocked files."""
    blocked = set(blocked)
    out: List[Dict[str, Any]] = []
    for f in files:
        path = str(f.get("path") or "")
        folder = _folder(path)
        if not path.endswith(".md") or not folder or folder.lower() in EXCLUDED_FOLDERS:
            continue
        if _is_manifest(path) or path in blocked or f"{folder}/{folder.upper()}.md" in blocked:
            continue
        out.append(f)
    return out


def summarize_file(content: str) -> str:
    """One-line stand-in for a manifest description: the first heading or
    sentences of the file, for folders that have no manifest."""
    lines = [ln.strip().lstrip("#").strip() for ln in (content or "").splitlines()]
    text = " ".join(ln for ln in lines if ln and not ln.startswith(("---", "```")))
    text = re.sub(r"\s+", " ", text)
    return text[:SUMMARY_CHARS].rstrip() + ("…" if len(text) > SUMMARY_CHARS else "")


def build_selection_prompt(*, scene_text: str, guidance: str,
                           candidates: List[Tuple[str, str]],
                           preselected: List[str]) -> str:
    """User prompt for the selection step. `candidates` is (path, summary)."""
    index = "\n".join(f"- {p} — {s}" if s else f"- {p}" for p, s in candidates[:MAX_CANDIDATES])
    parts = []
    if guidance.strip():
        parts.append(f"USER_GUIDANCE:\n{guidance.strip()}")
    parts.append(f"SCENE:\n{scene_text.strip() or '(empty)'}")
    if preselected:
        parts.append("ALREADY_SELECTED (named in the scene):\n" + "\n".join(preselected))
    parts.append(f"AVAILABLE_FILES:\n{index}")
    return "\n\n".join(parts)


#: Non-character files kept from the selection step (model order). Models
#: tend to over-select every room of a place; characters are never capped.
MAX_PICKED_OTHER = 3


def cap_selection(picked: List[str]) -> List[str]:
    out: List[str] = []
    others = 0
    for p in picked:
        if "character" in _folder(p).lower():
            out.append(p)
        elif others < MAX_PICKED_OTHER:
            out.append(p)
            others += 1
    return out


def parse_selection(raw: str, candidate_paths: List[str]) -> List[str]:
    """Paths the model picked, validated against the candidates. Accepts a
    JSON array or {"files": [...]}, full paths or bare file names; anything
    unparseable or unknown is dropped (the step is best-effort)."""
    import json

    text = (raw or "").strip()
    text = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", text).strip()
    data: Any = None
    for start, end in (("[", "]"), ("{", "}")):
        i, j = text.find(start), text.rfind(end)
        if i != -1 and j > i:
            try:
                data = json.loads(text[i:j + 1])
                break
            except ValueError:
                continue
    if isinstance(data, dict):
        data = data.get("files") or data.get("context_needed") or []
    if not isinstance(data, list):
        return []
    by_name: Dict[str, str] = {}
    for p in candidate_paths:
        by_name.setdefault(p.split("/")[-1].lower(), p)
        by_name.setdefault(p.split("/")[-1].rsplit(".", 1)[0].lower(), p)
    picked: List[str] = []
    for item in data:
        s = str(item).strip().strip("/")
        path = s if s in candidate_paths else by_name.get(s.split("/")[-1].lower())
        if path and path not in picked:
            picked.append(path)
    return picked


# ---------------------------------------------------------------------------
# Prompt assembly
# ---------------------------------------------------------------------------

def context_label(path: str) -> str:
    folder = _folder(path)
    folder_str = folder[:-1] if folder.lower().endswith("s") else folder
    label = path.split("/")[-1].replace("_", " ").replace(".md", "").upper()
    return f"--- {folder_str.upper()} CONTEXT: {label} ---" if folder_str else f"--- CONTEXT: {label} ---"


def build_user_prompt(*, guidance: str, immediate: str, earlier: str,
                      look: Optional[str], budget: Optional[int]) -> str:
    parts: List[str] = []
    if guidance.strip():
        parts.append(f"USER_GUIDANCE:\n{guidance.strip()}")
    parts.append(f"IMMEDIATE_SCENE:\n{immediate or '(no text before the insertion point)'}")
    if earlier.strip():
        parts.append(f"EARLIER_IN_CHAPTER:\n{earlier}")
    if look and look.strip():
        parts.append(f"LOOK (appended automatically — do not restate or override):\n{look.strip()}")
    limit_text = (f"{budget}" if budget is not None
                  else "none — keep setting and mood concise, but include every character detail")
    parts.append(f"PROMPT_LIMIT:\n{limit_text}")
    return "\n\n".join(parts)
