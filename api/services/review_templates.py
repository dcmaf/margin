"""Review templates: loading, front matter, rendering, folder roles and template values.

Templates are markdown files with a small front matter block (design 4.1). They come from
the app's `prompts/reviews/` folder and the workspace's `<workspace>/prompts/reviews/`
folder, merged by `id` (the workspace wins). Templates may only assume the three standard
folders (`chapters/`, `characters/`, `styles/`) and their manifests; every other folder is
discovered at run time and used by role (design 4.4).

The front matter parser deliberately supports only the subset templates need (scalars,
`[...]` lists, `{...}` maps, block lists and one level of nested maps). Anything else is
skipped with a warning; no YAML dependency is added.
"""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from api.services import prompt_files
from api.services.file_storage import MANIFEST_ENTRY_REGEX, storage
from api.services.folder_rules import NOT_ESTABLISHED_FOLDERS, PLANS_FOLDER
from api.services.scene_search import natural_key

STANDARD_FOLDERS = ("chapters", "characters", "styles")
REVIEWS_SUBDIR = "reviews"
WORKSPACE_REVIEWS_REL = "prompts/reviews"
DEFAULT_KNOWN_TICS_FILE = "prompts/reviews/known-tics.md"
SETTINGS_FILE = "settings.yaml"
MAX_EARLIER_SCENES = 8
MAX_SCENE_SEARCHES = 10
NON_TEMPLATE_FILES = {"known-tics.md"}

DEFAULT_SHOW = 12
SEVERITIES = ("minor", "major", "critical")
DEPTHS = ("quick", "full")
# Sections that report repeats; only templates with one are given the repetition counts
REPETITION_SECTIONS = ("repetition", "tics")
OUTPUTS = ("issues", "letter", "letter+issues")
SECTION_TARGETS = ("issues", "summary", "priority")
ISSUE_KINDS = ("span", "passage", "chapter", "cross_file")
TIER_ORDER = ("minimal", "chunked", "windowed", "whole", "agent")

# Reference/character budgets (characters of prompt text)
REFERENCE_DEFAULT_CHARS = 6000
EXCERPT_MIN_CHARS = 1200
PER_FILE_MIN_CHARS = 500
MAX_REFERENCE_FILES = 6
MAX_FOCUS_KEYWORDS = 80
MAX_FILE_READ_CHARS = 200_000

_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_\-]{0,63}$")
_INCLUDE_RE = re.compile(r"^[A-Za-z0-9_\-]+(?:/[A-Za-z0-9_\-]+)*\.md$")
_KEY_LINE = re.compile(r"^([A-Za-z_][\w\-]*)\s*:(?:\s+(.*)|\s*)$")
_INT_RE = re.compile(r"^[-+]?\d+$")
_FLOAT_RE = re.compile(r"^[-+]?\d*\.\d+$")
_WORD_RE = re.compile(r"[A-Za-z][A-Za-z'’]*")
_HEADING_RE = re.compile(r"^#{1,6}\s+(.+?)\s*#*\s*$", re.MULTILINE)
_IF_BLOCK = re.compile(r"\{\{#if\s+([A-Za-z_][\w]*)\s*\}\}(.*?)\{\{/if\}\}", re.DOTALL)
_VAR = re.compile(r"\{\{\s*([A-Za-z_][\w]*)\s*\}\}")

_STOP_WORDS = frozenset("""
a about above after again against all also am an and any are as at be because been before being
below between both but by can could did do does doing down during each few for from further had has
have having he her here hers herself him himself his how i if in into is it its itself just me more
most my myself no nor not now of off on once only or other our ours ourselves out over own same she
should so some such than that the their theirs them themselves then there these they this those through
to too under until up very was we were what when where which while who whom why will with would you
your yours yourself yourselves said says back still even like one two into onto just then than
chapter scene
""".split())

GENRE_KEYWORDS: Dict[str, Tuple[str, ...]] = {
    "romance": ("romance", "romantic", "love story", "rom-com", "romcom"),
    "thriller": ("thriller", "suspense"),
    "mystery": ("mystery", "detective", "whodunit", "noir"),
    "fantasy": ("fantasy", "magic"),
    "science-fiction": ("science fiction", "sci-fi", "scifi"),
    "horror": ("horror",),
    "literary": ("literary",),
}


# ---------------------------------------------------------------------------
# Front matter: a deliberately small parser
# ---------------------------------------------------------------------------

class FrontMatterError(ValueError):
    """A front matter value outside the supported subset."""


def _to_lf(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def split_front_matter(text: str) -> Tuple[Optional[str], str]:
    """(front matter, body); front matter is None when the text doesn't start with `---`."""
    text = _to_lf(text).lstrip("﻿")
    if not text.startswith("---\n"):
        return None, text
    end = re.search(r"^---[ \t]*$", text[4:], re.MULTILINE)
    if not end:
        return None, text
    front = text[4 : 4 + end.start()]
    body = text[4 + end.end():]
    return front, body.lstrip("\n")


def _strip_comment(line: str) -> str:
    """Drop a `# comment` that is outside quotes and starts the line or follows whitespace."""
    quote = ""
    for i, ch in enumerate(line):
        if quote:
            quote = "" if ch == quote else quote
        elif ch in "\"'":
            quote = ch
        elif ch == "#" and (i == 0 or line[i - 1] in " \t"):
            return line[:i].rstrip()
    return line.rstrip()


def _scalar(token: str) -> Any:
    low = token.lower()
    if low in ("true", "false"):
        return low == "true"
    if low in ("null", "~"):
        return None
    if _INT_RE.match(token):
        return int(token)
    if _FLOAT_RE.match(token):
        return float(token)
    return token


class _Flow:
    """Recursive-descent reader for inline `[...]`, `{...}` and scalar values."""

    def __init__(self, text: str):
        self.s = text
        self.i = 0

    def _skip_ws(self) -> None:
        while self.i < len(self.s) and self.s[self.i] in " \t":
            self.i += 1

    def _peek(self) -> str:
        self._skip_ws()
        return self.s[self.i] if self.i < len(self.s) else ""

    def value(self, depth: int, stops: str) -> Any:
        ch = self._peek()
        if depth > 3:
            raise FrontMatterError("values nested too deeply")
        if ch == "[":
            return self._seq(depth)
        if ch == "{" and not self.s.startswith("{{", self.i):
            return self._map(depth)
        if ch in "\"'":
            return self._quoted(ch)
        return self._plain(stops)

    def _quoted(self, q: str) -> str:
        self.i += 1
        out: List[str] = []
        while self.i < len(self.s):
            ch = self.s[self.i]
            if q == '"' and ch == "\\" and self.i + 1 < len(self.s):
                nxt = self.s[self.i + 1]
                out.append({"n": "\n", "t": "\t"}.get(nxt, nxt))
                self.i += 2
                continue
            if ch == q:
                if q == "'" and self.s.startswith("''", self.i):
                    out.append("'")
                    self.i += 2
                    continue
                self.i += 1
                return "".join(out)
            out.append(ch)
            self.i += 1
        raise FrontMatterError("unterminated quoted string")

    def _plain(self, stops: str) -> Any:
        start = self.i
        while self.i < len(self.s):
            if self.s.startswith("{{", self.i):
                close = self.s.find("}}", self.i + 2)
                self.i = len(self.s) if close < 0 else close + 2
                continue
            if self.s[self.i] in stops:
                break
            self.i += 1
        return _scalar(self.s[start:self.i].strip())

    def _seq(self, depth: int) -> List[Any]:
        self.i += 1
        items: List[Any] = []
        while True:
            ch = self._peek()
            if ch == "]":
                self.i += 1
                return items
            if not ch:
                raise FrontMatterError("unterminated list")
            items.append(self.value(depth + 1, ",]"))
            if self._peek() == ",":
                self.i += 1

    def _map(self, depth: int) -> Dict[str, Any]:
        self.i += 1
        out: Dict[str, Any] = {}
        while True:
            ch = self._peek()
            if ch == "}":
                self.i += 1
                return out
            if not ch:
                raise FrontMatterError("unterminated map")
            key = self._plain(":,}")
            if self._peek() != ":":
                raise FrontMatterError(f"expected ':' after '{key}'")
            self.i += 1
            out[str(key)] = self.value(depth + 1, ",}")
            if self._peek() == ",":
                self.i += 1

    def done(self) -> bool:
        return self._peek() == ""


def parse_inline(text: str) -> Any:
    """One front matter value: a scalar, a `[...]` list or a `{...}` map."""
    text = text.strip()
    if text in ("|", ">", "|-", ">-") or text.startswith(("&", "*", "!")):
        raise FrontMatterError("block scalars, anchors and tags are not supported")
    if not text.startswith(("[", "{", '"', "'")) or text.startswith("{{"):
        return _scalar(text)
    reader = _Flow(text)
    value = reader.value(0, "")
    if not reader.done():
        raise FrontMatterError("unexpected text after value")
    return value


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _parse_block(lines: List[str], key: str, warnings: List[str]) -> Any:
    """A block under `key:`: a `- item` list or a one-level `name: value` map."""
    if not lines:
        return ""
    base = _indent(lines[0])
    is_list = lines[0].lstrip().startswith("- ") or lines[0].strip() == "-"
    items: List[Any] = []
    mapping: Dict[str, Any] = {}
    for line in lines:
        stripped = line.strip()
        if _indent(line) != base:
            warnings.append(f"'{key}': nesting deeper than one level is not supported; line skipped")
            continue
        try:
            if is_list and stripped.startswith("-"):
                items.append(parse_inline(stripped[1:].strip()))
                continue
            m = _KEY_LINE.match(stripped)
            if not is_list and m and (m.group(2) or "").strip():
                mapping[m.group(1)] = parse_inline(m.group(2))
                continue
        except FrontMatterError as exc:
            warnings.append(f"'{key}': {exc}; line skipped")
            continue
        warnings.append(f"'{key}': unsupported line skipped: {stripped[:60]}")
    return items if is_list else mapping


def _logical_lines(front: str) -> List[str]:
    out = []
    for raw in front.split("\n"):
        line = _strip_comment(raw.replace("\t", "  "))
        if line.strip():
            out.append(line)
    return out


def parse_front_matter(front: str) -> Tuple[Dict[str, Any], List[str]]:
    """Parse the supported subset; returns (data, warnings). Unsupported lines are skipped."""
    data: Dict[str, Any] = {}
    warnings: List[str] = []
    lines = _logical_lines(front)
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        m = _KEY_LINE.match(line)
        if _indent(line) or not m:
            warnings.append(f"unsupported front matter line skipped: {line.strip()[:60]}")
            continue
        key, rest = m.group(1), (m.group(2) or "").strip()
        if key in data:
            warnings.append(f"duplicate key '{key}'; the last value is used")
        if rest:
            try:
                data[key] = parse_inline(rest)
            except FrontMatterError as exc:
                warnings.append(f"'{key}': {exc}; value skipped")
            continue
        block: List[str] = []
        while i < len(lines) and _indent(lines[i]) > 0:
            block.append(lines[i])
            i += 1
        data[key] = _parse_block(block, key, warnings)
    return data, warnings


# ---------------------------------------------------------------------------
# Templates
# ---------------------------------------------------------------------------

MIN_SHOW, MAX_SHOW = 1, 50


def _is_int(value: Any) -> bool:
    """An int that is not a bool (`True` is an int in Python, but never a count)."""
    return isinstance(value, int) and not isinstance(value, bool)


@dataclass
class ReviewTemplate:
    id: str
    name: str
    description: str
    source: str                    # "app" | "workspace"
    filename: str                  # file name inside its reviews folder (never an absolute path)
    raw: str                       # full LF text, for hashing
    body: str
    front: Dict[str, Any] = field(default_factory=dict)
    warnings: List[str] = field(default_factory=list)

    @property
    def applies_to(self) -> str:
        v = str(self.front.get("applies_to") or "chapters")
        return v if v in ("chapters", "any") else "chapters"

    @property
    def output(self) -> str:
        v = str(self.front.get("output") or "issues")
        return v if v in OUTPUTS else "issues"

    @property
    def scope(self) -> str:
        return str(self.front.get("scope") or "chapter")

    @property
    def order(self) -> int:
        v = self.front.get("order")
        return v if _is_int(v) else 100

    @property
    def defaults(self) -> Dict[str, Any]:
        show = self.front.get("show")
        sev = str(self.front.get("min_severity") or "minor")
        depth = str(self.front.get("depth") or "full")
        return {
            "show": min(show, MAX_SHOW) if _is_int(show) and show >= MIN_SHOW else DEFAULT_SHOW,
            "min_severity": sev if sev in SEVERITIES else "minor",
            "depth": depth if depth in DEPTHS else "full",
        }

    @property
    def counts_repetition(self) -> bool:
        """Whether the template reports repetition (and so is given Margin's repetition counts)."""
        return any(s["key"] in REPETITION_SECTIONS for s in self.sections)

    @property
    def includes(self) -> List[str]:
        return _str_list(self.front.get("includes"))

    @property
    def hedge_words(self) -> List[str]:
        return _str_list(self.front.get("hedge_words"))

    @property
    def out_of_scope(self) -> List[str]:
        """Topics other review types cover: left out of the craft checks, named in the prompt, and
        held back when a finding's category is one of them."""
        return _str_list(self.front.get("out_of_scope"))

    @property
    def reads_decisions(self) -> bool:
        """Whether the review is told what the plan's Decisions section settles, so it doesn't argue with it."""
        return self.context.get("decisions") is True

    @property
    def reads_ahead(self) -> bool:
        """Whether the review is told what later chapters are planned to do, so it doesn't ask for it here."""
        return self.context.get("plans_ahead") is True

    @property
    def requires(self) -> List[str]:
        return _str_list(self.front.get("requires"))

    @property
    def cross_chapter(self) -> bool:
        return self.front.get("cross_chapter") is True

    @property
    def context(self) -> Dict[str, Any]:
        v = self.front.get("context")
        return v if isinstance(v, dict) else {}

    @property
    def earlier_scenes(self) -> int:
        """`context.earlier_scenes`: how many scenes from earlier chapters Margin's scene search
        adds to an endpoint review's context (0, the default, adds none)."""
        try:
            return max(0, min(int(str(self.context.get("earlier_scenes") or 0).strip()), MAX_EARLIER_SCENES))
        except ValueError:
            return 0

    @property
    def scene_searches(self) -> int:
        """`context.scene_searches`: how many different scene searches a harness review must run
        before it counts as finished (0, the default, requires none)."""
        try:
            return max(0, min(int(str(self.context.get("scene_searches") or 0).strip()), MAX_SCENE_SEARCHES))
        except ValueError:
            return 0

    @property
    def sections(self) -> List[Dict[str, Any]]:
        raw = self.front.get("sections")
        if not isinstance(raw, list):
            return []
        return [s for s in (_normalize_section(item) for item in raw) if s]

    @property
    def criteria(self) -> List[Dict[str, str]]:
        raw = self.front.get("criteria")
        if not isinstance(raw, list):
            return []
        return [c for c in (_normalize_criterion(item) for item in raw) if c]

    def section_weights(self) -> Dict[str, float]:
        return {s["key"]: s["weight"] for s in self.sections}


def _str_list(value: Any) -> List[str]:
    if isinstance(value, list):
        return [str(v) for v in value if v is not None and str(v).strip()]
    if isinstance(value, str) and value.strip():
        return [value.strip()]
    return []


def section_label(key: str) -> str:
    words = [("AI" if w.lower() == "ai" else w) for w in key.split("_") if w]
    if not words:
        return key
    first = words[0] if words[0] == "AI" else words[0].capitalize()
    return " ".join([first] + words[1:])


def _normalize_section(item: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(item, dict) or not item.get("key"):
        return None
    key = str(item["key"])
    to = str(item.get("to") or "issues")
    kind = str(item.get("kind") or ("span" if to == "issues" else ""))
    weight = item.get("weight", 1)
    return {
        "key": key,
        "label": str(item.get("label") or section_label(key)),
        "to": to if to in SECTION_TARGETS else "issues",
        "kind": kind if kind in ISSUE_KINDS else ("span" if to == "issues" else None),
        "mechanical": item.get("mechanical") is True,
        "weight": float(weight) if isinstance(weight, (int, float)) and not isinstance(weight, bool) else 1.0,
    }


def _normalize_criterion(item: Any) -> Optional[Dict[str, str]]:
    if isinstance(item, str) and item.strip():
        return {"section": "", "text": item.strip()}
    if isinstance(item, dict) and str(item.get("text") or "").strip():
        return {"section": str(item.get("section") or ""), "text": str(item["text"]).strip()}
    return None


def parse_template(text: str, filename: str, source: str) -> Optional[ReviewTemplate]:
    """A template from its file text, or None when it has no front matter."""
    front, body = split_front_matter(text)
    if front is None:
        return None
    data, warnings = parse_front_matter(front)
    stem = Path(filename).stem
    tpl_id = str(data.get("id") or stem)
    if not _ID_RE.match(tpl_id):
        warnings.append(f"invalid id '{tpl_id[:40]}'; using '{stem}'")
        tpl_id = stem
    return ReviewTemplate(
        id=tpl_id,
        name=str(data.get("name") or tpl_id),
        description=str(data.get("description") or ""),
        source=source,
        filename=filename,
        raw=_to_lf(text),
        body=body,
        front=data,
        warnings=warnings,
    )


def app_reviews_dir() -> Path:
    """The app's review templates folder (follows $MARGIN_PROMPTS_DIR)."""
    return prompt_files.prompts_dir() / REVIEWS_SUBDIR


def workspace_reviews_dir(workspace_dir: Path) -> Path:
    return workspace_dir / "prompts" / REVIEWS_SUBDIR


def _read_text(path: Path, limit: int = MAX_FILE_READ_CHARS) -> Optional[str]:
    try:
        with open(path, encoding="utf-8", newline="") as fh:
            return _to_lf(fh.read(limit))
    except (OSError, UnicodeDecodeError) as exc:
        print(f"review_templates: could not read {path.name}: {exc}")
        return None


def _inside(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except (ValueError, OSError):
        return False


def _template_files(folder: Path) -> List[Path]:
    if not folder.is_dir():
        return []
    files = []
    for f in sorted(folder.glob("*.md"), key=lambda p: p.name):
        if f.name.startswith((".", "_")) or f.name in NON_TEMPLATE_FILES:
            continue
        if f.is_file() and _inside(f, folder):
            files.append(f)
    return files


def _load_folder(folder: Path, source: str) -> Dict[str, ReviewTemplate]:
    found: Dict[str, ReviewTemplate] = {}
    for f in _template_files(folder):
        text = _read_text(f)
        tpl = parse_template(text, f.name, source) if text is not None else None
        if tpl is None:
            continue
        if tpl.id in found:
            tpl.warnings.append(f"duplicate id '{tpl.id}' in {source} templates; {f.name} wins")
        found[tpl.id] = tpl
    return found


def load_templates(app_dir: Path, workspace_dir: Path) -> List[ReviewTemplate]:
    """App templates (`app_dir` is the app's prompts/reviews folder) merged with the workspace's
    `prompts/reviews/` templates by id; a workspace template replaces the app one."""
    merged = _load_folder(Path(app_dir), "app")
    for tpl_id, tpl in _load_folder(workspace_reviews_dir(Path(workspace_dir)), "workspace").items():
        if tpl_id in merged:
            tpl.warnings.append(f"overrides the app template '{tpl_id}'")
        merged[tpl_id] = tpl
    return sorted(merged.values(), key=lambda t: (t.order, t.name.lower(), t.id))


def get_template(template_id: str, app_dir: Path, workspace_dir: Path) -> Optional[ReviewTemplate]:
    return next((t for t in load_templates(app_dir, workspace_dir) if t.id == template_id), None)


def template_hash(tpl: ReviewTemplate) -> str:
    digest = hashlib.sha256(f"{tpl.source}\n{tpl.raw}".encode("utf-8")).hexdigest()
    return digest[:16]


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------

def _present(value: Optional[str]) -> bool:
    return bool(value and str(value).strip())


def render_template(tpl: Any, values: Dict[str, str]) -> str:
    """Fill `{{x}}` and `{{#if x}}…{{/if}}`; missing values render empty and their blocks drop.

    Values are substituted in a single pass, so text inside a value (manuscript, profiles)
    is never interpreted as template syntax. A template with includes but no `{{craft}}`
    gets the craft text appended.
    """
    body = tpl.body if isinstance(tpl, ReviewTemplate) else str(tpl or "")
    body = _IF_BLOCK.sub(lambda m: m.group(2) if _present(values.get(m.group(1))) else "", body)
    has_craft = "{{craft}}" in body.replace(" ", "")
    rendered = _VAR.sub(lambda m: str(values.get(m.group(1)) or ""), body)
    if not has_craft and _present(values.get("craft")):
        rendered = f"{rendered.rstrip()}\n\n{values['craft'].strip()}\n"
    rendered = re.sub(r"[ \t]+\n", "\n", rendered)
    return re.sub(r"\n{3,}", "\n\n", rendered).strip() + "\n"


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------

_ALLOWED_PATHS = {f"{f}/" for f in STANDARD_FOLDERS} | {f"{f}/{f.upper()}.md" for f in STANDARD_FOLDERS}
_PATH_TOKEN = re.compile(
    r"(?<![\w{}/.\-:])([A-Za-z_][\w\-]*/(?:[\w\-./]*\.md)?)(?=$|[\s`'\")\],;:*<]|\.(?:\s|$))"
)
_MANIFEST_TOKEN = re.compile(r"(?<![\w/.\-])([A-Z][A-Z0-9_\-]*\.md)\b")


def _literal_paths(text: str) -> List[str]:
    text = _VAR.sub(" ", re.sub(r"\{\{[#/][^}]*\}\}", " ", text))
    found = []
    for m in _PATH_TOKEN.finditer(text):
        token = m.group(1).rstrip(".")
        found.append(token if token.endswith((".md", "/")) else f"{token}/")
    for m in _MANIFEST_TOKEN.finditer(text):
        name = m.group(1)
        folder = name[:-3].lower()
        found.append(name if folder not in STANDARD_FOLDERS else f"{folder}/{name}")
    return found


def _is_allowed_path(token: str) -> bool:
    if token in _ALLOWED_PATHS:
        return True
    parts = token.split("/")
    return len(parts) == 2 and parts[0] in STANDARD_FOLDERS and parts[1].endswith(".md") and \
        parts[1] == f"{parts[0].upper()}.md"


def _context_text(tpl: ReviewTemplate) -> str:
    return " ".join(str(v) for v in tpl.context.values())


def validate_template(tpl: ReviewTemplate, is_app: bool) -> List[str]:
    """Literal workspace paths beyond the standard folders and their manifests (design 4.4).

    Workspace templates get warnings; app templates get the same messages prefixed `error:`.
    Include paths are template-relative (`craft/…`) and are checked separately.
    """
    issues: List[str] = []
    seen: Set[str] = set()
    for token in _literal_paths(tpl.body) + _literal_paths(_context_text(tpl)):
        if _is_allowed_path(token) or token in seen:
            continue
        seen.add(token)
        message = f"`{token}` may not exist in other workspaces; use `reference: relevant`"
        issues.append(f"error: {message}" if is_app else f"warning: {message}")
    for inc in tpl.includes:
        if not _INCLUDE_RE.match(_VAR.sub("x", inc)):
            issues.append(f"{'error' if is_app else 'warning'}: include `{inc[:60]}` is not a plain relative .md path")
    return issues


# ---------------------------------------------------------------------------
# Paths, manifests and folder roles
# ---------------------------------------------------------------------------

def _safe_child(workspace_dir: Path, rel: str) -> Optional[Path]:
    """`rel` resolved strictly inside the workspace, with no dot-prefixed part, else None."""
    rel = (rel or "").strip().replace("\\", "/").lstrip("/")
    if not rel or ":" in rel:
        return None
    root = workspace_dir.resolve()
    try:
        full = (root / rel).resolve()
        rel_parts = full.relative_to(root).parts
    except (ValueError, OSError):
        return None
    if not rel_parts or any(p.startswith(".") for p in rel_parts):
        return None
    return full


def _rel(path: Path, workspace_dir: Path) -> str:
    return path.resolve().relative_to(workspace_dir.resolve()).as_posix()


def folder_blocked(folder: str, ignored: Set[str]) -> bool:
    return bool({f"{folder}/{folder.upper()}.md", f"{folder}/", folder} & ignored)


def file_blocked(rel: str, ignored: Set[str]) -> bool:
    return rel in ignored or folder_blocked(rel.split("/")[0], ignored)


def find_manifest(folder_path: Path) -> Optional[Path]:
    expected = f"{folder_path.name.upper()}.MD"
    return next((f for f in sorted(folder_path.glob("*.md")) if f.name.upper() == expected), None)


def parse_manifest(text: str) -> List[Tuple[str, str]]:
    """Ordered (entry name, description) pairs of a folder manifest."""
    entries = []
    for line in _to_lf(text).split("\n"):
        m = MANIFEST_ENTRY_REGEX.match(line)
        if m:
            entries.append(((m.group(1) or m.group(2) or "").strip(), (m.group(3) or "").strip()))
    return entries


def _manifest_entries(workspace_dir: Path, folder: str) -> Optional[List[Tuple[str, str]]]:
    folder_path = _safe_child(workspace_dir, folder)
    if folder_path is None or not folder_path.is_dir():
        return None
    manifest = find_manifest(folder_path)
    if manifest is None:
        return None
    text = _read_text(manifest)
    return parse_manifest(text) if text is not None else []


def _entry_rel(folder: str, name: str) -> str:
    name = name.strip().strip("`")
    return f"{folder}/{name if name.lower().endswith('.md') else name + '.md'}"


def _folder_files(workspace_dir: Path, folder: str) -> List[str]:
    """Non-manifest markdown files directly in `folder`, as workspace-relative paths."""
    folder_path = _safe_child(workspace_dir, folder)
    if folder_path is None or not folder_path.is_dir():
        return []
    expected = f"{folder.upper()}.MD"
    return [
        f"{folder}/{f.name}" for f in folder_path.glob("*.md")
        if f.is_file() and not f.name.startswith(".") and f.name.upper() != expected
    ]


def reading_order(workspace_dir: Path, folder: str, ignored: Set[str]) -> Tuple[List[str], List[str]]:
    """(ordered files, unlisted files). Manifest entry order wins; files without an entry
    (drafts) are unlisted. Without a manifest, natural filename order is used."""
    files = [f for f in _folder_files(workspace_dir, folder) if not file_blocked(f, ignored)]
    entries = _manifest_entries(workspace_dir, folder)
    if entries is None:
        return sorted(files, key=natural_key), []
    present = set(files)
    ordered: List[str] = []
    for name, _desc in entries:
        rel = _entry_rel(folder, name)
        if rel in present and rel not in ordered:
            ordered.append(rel)
    unlisted = sorted((f for f in files if f not in ordered), key=natural_key)
    return ordered, unlisted


def manifest_descriptions(workspace_dir: Path, folder: str) -> Dict[str, str]:
    entries = _manifest_entries(workspace_dir, folder) or []
    return {_entry_rel(folder, name): desc for name, desc in entries}


def _has_markdown(folder_path: Path, folder: str, ignored: Set[str]) -> bool:
    for f in folder_path.rglob("*.md"):
        rel_parts = f.relative_to(folder_path).parts
        if any(p.startswith(".") for p in rel_parts):
            continue
        if not file_blocked(f"{folder}/{'/'.join(rel_parts)}", ignored):
            return True
    return False


def _folder_role(d: Path, workspace_dir: Path, ignored: Set[str]) -> Tuple[str, Optional[str]]:
    """(role, manifest rel path) for one top-level folder."""
    name = d.name
    if name.startswith(".") or name.lower() in NOT_ESTABLISHED_FOLDERS or not _inside(d, workspace_dir):
        return "excluded", None
    if folder_blocked(name, ignored):
        return "blocked", None
    manifest = find_manifest(d)
    manifest_rel = f"{name}/{manifest.name}" if manifest else None
    if manifest_rel and manifest_rel in ignored:
        manifest_rel = None
    if name in STANDARD_FOLDERS:
        return name, manifest_rel
    if manifest_rel or _has_markdown(d, name, ignored):
        return "reference", manifest_rel
    return "none", None


def classify_workspace_folders(workspace_dir: Path, ignored: Set[str], target_folder: str = "chapters") -> Dict[str, Any]:
    """Folder roles (design 4.4) as data.

    Returns `target` / `characters` / `styles` (each `{"folder", "manifest"}`, target adds
    `order` and `unlisted`), `reference` (`[{"folder", "manifest"}]`), `excluded` and `blocked`
    folder names. Blocked folders (their manifest or `folder/` in ignored_ref_files) are never offered.
    """
    workspace_dir = Path(workspace_dir)
    ignored = set(ignored or ())
    roles: Dict[str, Any] = {
        f: {"folder": f, "manifest": None} for f in STANDARD_FOLDERS
    }
    roles.update({"reference": [], "excluded": [], "blocked": []})
    try:
        folders = sorted((d for d in workspace_dir.iterdir() if d.is_dir()), key=lambda p: p.name.lower())
    except OSError as exc:
        print(f"review_templates: could not scan workspace folders: {exc}")
        folders = []
    for d in folders:
        role, manifest = _folder_role(d, workspace_dir, ignored)
        if role in STANDARD_FOLDERS:
            roles[role] = {"folder": d.name, "manifest": manifest}
        elif role == "reference":
            roles["reference"].append({"folder": d.name, "manifest": manifest})
        elif role in ("excluded", "blocked"):
            roles[role].append(d.name)
    roles["target"] = _target_role(workspace_dir, target_folder, ignored)
    return roles


def _target_role(workspace_dir: Path, folder: str, ignored: Set[str]) -> Dict[str, Any]:
    folder_path = _safe_child(workspace_dir, folder)
    manifest = find_manifest(folder_path) if folder_path is not None and folder_path.is_dir() else None
    order, unlisted = reading_order(workspace_dir, folder, ignored)
    return {
        "folder": folder,
        "manifest": f"{folder}/{manifest.name}" if manifest else None,
        "order": order,
        "unlisted": unlisted,
    }


def folder_roles_summary(roles: Dict[str, Any]) -> str:
    """One line per role, for harness briefings: manifests as pointers, never contents."""
    def describe(entry: Dict[str, Any]) -> str:
        manifest = entry.get("manifest")
        return f"{entry['folder']}/ ({manifest})" if manifest else f"{entry['folder']}/ (unindexed)"
    lines = ["Standard folders: " + ", ".join(describe(roles[f]) for f in STANDARD_FOLDERS)]
    if roles.get("reference"):
        lines.append("Reference folders (read what is relevant): " + ", ".join(describe(r) for r in roles["reference"]))
    if any(name.lower() == PLANS_FOLDER for name in roles.get("excluded", ())):
        lines.append(f"Not evidence: {PLANS_FOLDER}/ holds the author's plans for story not yet written. "
                     "Do not use it unless the author asks.")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Workspace review settings and known tics
# ---------------------------------------------------------------------------

def _settings_values(workspace_dir: Path) -> Tuple[Dict[str, Any], List[str]]:
    path = _safe_child(workspace_dir, f"{WORKSPACE_REVIEWS_REL}/{SETTINGS_FILE}")
    if path is None or not path.is_file():
        return {}, []
    text = _read_text(path)
    if text is None:
        return {}, ["settings.yaml could not be read"]
    return parse_front_matter(text)


def infer_genre(workspace_dir: Path, ignored: Set[str] = frozenset()) -> str:
    """Genre from style file names and the styles manifest descriptions, or ""."""
    haystack = [Path(f).stem.replace("_", " ").replace("-", " ") for f in _folder_files(workspace_dir, "styles")
                if not file_blocked(f, set(ignored))]
    if "styles/STYLES.md" not in ignored:
        haystack += list(manifest_descriptions(workspace_dir, "styles").values())
    text = " ".join(haystack).lower()
    scores = {g: sum(len(re.findall(rf"\b{re.escape(k)}\b", text)) for k in kws) for g, kws in GENRE_KEYWORDS.items()}
    best = max(scores.values(), default=0)
    return next((g for g, s in scores.items() if s == best), "") if best else ""


def _slug(value: str) -> str:
    return re.sub(r"[^a-z0-9\-]+", "-", value.strip().lower()).strip("-")[:40]


def load_review_settings(workspace_dir: Path, ignored: Set[str] = frozenset()) -> Dict[str, Any]:
    """`<workspace>/prompts/reviews/settings.yaml` with defaults; genre inferred when absent."""
    data, warnings = _settings_values(Path(workspace_dir))
    genre = _slug(str(data.get("genre") or ""))
    source = "settings" if genre else ""
    if not genre:
        genre = infer_genre(Path(workspace_dir), ignored)
        source = "inferred" if genre else "default"
    tics_file = str(data.get("known_tics_file") or DEFAULT_KNOWN_TICS_FILE)
    return {
        "genre": genre,
        "genre_source": source,
        "target_words": str(data.get("target_words") or "").strip(),
        "known_tics_file": tics_file,
        "warnings": warnings,
    }


def _tic_from_line(line: str) -> str:
    text = re.sub(r"^\s*(?:[-*+]|\d+[.)])\s+", "", line).strip()
    text = re.split(r"\s+(?:—|–|--)\s+|\s+#\s", text, maxsplit=1)[0]
    return text.strip().strip("\"'“”`*").strip()


def load_known_tics(workspace_dir: Path, review_settings: Optional[Dict[str, Any]] = None) -> List[str]:
    """Phrases from the workspace's known-tics list, one per bullet or line."""
    rs = review_settings or load_review_settings(workspace_dir)
    path = _safe_child(Path(workspace_dir), rs.get("known_tics_file") or DEFAULT_KNOWN_TICS_FILE)
    if path is None or not path.is_file():
        return []
    _front, body = split_front_matter(_read_text(path) or "")
    tics: List[str] = []
    for line in body.split("\n"):
        if not line.strip() or line.lstrip().startswith(("#", "<!--", ">")):
            continue
        tic = _tic_from_line(line)
        if tic and tic.lower() not in (t.lower() for t in tics):
            tics.append(tic)
    return tics[:100]


# ---------------------------------------------------------------------------
# Craft modules
# ---------------------------------------------------------------------------

def _tier_index(tier: Optional[str]) -> int:
    return TIER_ORDER.index(tier) if tier in TIER_ORDER else len(TIER_ORDER) - 1


_BULLET_LABEL = re.compile(r"^\s*[-*]\s+\*\*([^*]+?)[:.]?\*\*")


def _craft_skips(front: Dict[str, Any], tier: Optional[str]) -> Set[str]:
    endpoint = front.get("endpoint") if isinstance(front.get("endpoint"), dict) else {}
    below = str(endpoint.get("skip_below") or "")
    if below not in TIER_ORDER or _tier_index(tier) >= _tier_index(below):
        return set()
    return {_slug(s) for s in _str_list(endpoint.get("skip"))}


def _plain(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(text or "").lower()).strip()


def _names_topic(text: str, topics: Sequence[str]) -> bool:
    """Whether `text` contains one of the topics as whole words."""
    padded = f" {_plain(text)} "
    return any(_plain(t) and f" {_plain(t)} " in padded for t in topics)


def active_out_of_scope(tpl: ReviewTemplate, author_focus: str = "") -> List[str]:
    """The template's out-of-scope topics, minus any the author's focus asks about."""
    return [t for t in tpl.out_of_scope if not _names_topic(author_focus, [t])]


def is_out_of_scope(category: str, tpl: ReviewTemplate, topics: Sequence[str]) -> bool:
    """Whether a finding's category is an out-of-scope topic ("pacing", "pacing-tension"), and not
    one of the template's own sections."""
    cat = _plain(category)
    if not cat or cat in {_plain(s["key"]) for s in tpl.sections}:
        return False
    return any(cat == t or cat.startswith(f"{t} ") for t in map(_plain, topics) if t)


def craft_module_text(text: str, tier: Optional[str] = None, skip_topics: Sequence[str] = ()) -> str:
    """A craft module's body, minus bullets its front matter skips on this tier and bullets whose
    label names one of `skip_topics`."""
    front, body = split_front_matter(text)
    data = parse_front_matter(front)[0] if front else {}
    skips = _craft_skips(data, tier)
    if not skips and not skip_topics:
        return body.strip()
    kept = []
    for line in body.split("\n"):
        m = _BULLET_LABEL.match(line)
        if m and (_slug(m.group(1)) in skips or _names_topic(m.group(1), skip_topics)):
            continue
        kept.append(line)
    return "\n".join(kept).strip()


def _resolve_include(name: str, workspace_dir: Path) -> Optional[Path]:
    if not _INCLUDE_RE.match(name):
        return None
    for root in (workspace_reviews_dir(workspace_dir), app_reviews_dir()):
        candidate = root / name
        if candidate.is_file() and _inside(candidate, root):
            return candidate
    return None


def include_names(tpl: ReviewTemplate, genre: str) -> List[str]:
    """Include file names with `{{genre}}` filled; an empty genre uses the neutral `fiction` module."""
    fill = genre or "fiction"
    return [_VAR.sub(lambda m: fill if m.group(1) == "genre" else "", inc) for inc in tpl.includes]


def load_includes(tpl: ReviewTemplate, workspace_dir: Path, genre: str, tier: Optional[str] = None,
                  author_focus: str = "") -> str:
    """Included craft modules joined, without checks outside the template's scope; missing files are skipped."""
    skip_topics = active_out_of_scope(tpl, author_focus)
    parts = []
    for name in include_names(tpl, genre):
        path = _resolve_include(name, Path(workspace_dir))
        text = _read_text(path) if path else None
        if text:
            parts.append(craft_module_text(text, tier, skip_topics))
    return "\n\n".join(p for p in parts if p)


def craft_bullets(craft_text: str) -> List[str]:
    """Checklist bullets of a craft module, for endpoint triage criteria."""
    return [re.sub(r"^\s*[-*]\s+", "", line).replace("**", "").strip()
            for line in craft_text.split("\n") if re.match(r"^\s*[-*]\s+\S", line)]


def triage_criteria(tpl: ReviewTemplate, focus_sections: Sequence[str] = (), craft_text: str = "") -> List[str]:
    """The template's checklist for endpoint triage, limited to the focused sections."""
    focus = set(focus_sections or ())
    items = [c["text"] for c in tpl.criteria if not focus or not c["section"] or c["section"] in focus]
    if craft_text and (not focus or "craft" in focus):
        items += craft_bullets(craft_text)
    return items


# ---------------------------------------------------------------------------
# Template values
# ---------------------------------------------------------------------------

def _content_words(text: str) -> List[str]:
    return [w.lower().strip("'’") for w in _WORD_RE.findall(text) if len(w) >= 4 and w.lower() not in _STOP_WORDS]


def focus_keywords(text: str, extra: str = "") -> Dict[str, int]:
    """Weighted keywords: capitalized names count 3, author-focus words 2, other words 1."""
    weights: Dict[str, int] = {}
    for m in re.finditer(r"\b[A-Z][a-z'’]{2,}\b", text):
        w = m.group(0).lower().strip("'’")
        if w not in _STOP_WORDS:
            weights[w] = max(weights.get(w, 0), 3)
    for w in _content_words(extra):
        weights[w] = max(weights.get(w, 0), 2)
    counts: Dict[str, int] = {}
    for w in _content_words(text):
        counts[w] = counts.get(w, 0) + 1
    for w, _n in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:MAX_FOCUS_KEYWORDS]:
        weights.setdefault(w, 1)
    return weights


def _score_text(text: str, keywords: Dict[str, int]) -> int:
    words = set(_content_words(text)) | {w.lower() for w in re.findall(r"\b[A-Z][a-z'’]{2,}\b", text)}
    return sum(weight for w, weight in keywords.items() if w in words)


def _title_from(text: str, rel: str) -> str:
    m = _HEADING_RE.search(text or "")
    if m:
        return m.group(1).strip()
    stem = re.sub(r"^[\dxX]+[\s_\-.]*", "", Path(rel).stem) or Path(rel).stem
    return stem.replace("_", " ").replace("-", " ").strip()


def _read_rel(workspace_dir: Path, rel: str) -> str:
    path = _safe_child(workspace_dir, rel)
    if path is None or not path.is_file():
        return ""
    return _read_text(path) or ""


def _character_names(rel: str, desc: str, text: str) -> Set[str]:
    names = {t for t in re.split(r"[\s_\-.]+", Path(rel).stem) if len(t) >= 3 and t.isalpha()}
    lead = re.match(r"^\**([A-Z][\w'’]+(?:\s+[A-Z][\w'’]+)*)", desc or "")
    if lead:
        names |= set(lead.group(1).split())
    heading = _HEADING_RE.search(text or "")
    if heading:
        names |= {t for t in re.findall(r"[A-Z][\w'’]+", heading.group(1))}
    return {n[0].upper() + n[1:] for n in names if n.lower() not in _STOP_WORDS and len(n) >= 3}


def mentioned_characters(workspace_dir: Path, target_text: str, ignored: Set[str]) -> List[Tuple[str, str, str]]:
    """(rel path, manifest description, profile text) for characters named in the target."""
    if folder_blocked("characters", ignored):
        return []
    descs = manifest_descriptions(workspace_dir, "characters")
    found = []
    for rel in sorted(_folder_files(workspace_dir, "characters"), key=natural_key):
        if file_blocked(rel, ignored):
            continue
        profile = _read_rel(workspace_dir, rel)
        names = _character_names(rel, descs.get(rel, ""), profile)
        if any(re.search(rf"\b{re.escape(n)}\b", target_text) for n in names):
            found.append((rel, descs.get(rel, ""), profile))
    return found


def _one_liner(rel: str, desc: str) -> str:
    return f"- {rel}" + (f" — {desc}" if desc else "")


def characters_value(chars: List[Tuple[str, str, str]], budget: Optional[int]) -> str:
    """Manifest lines of the mentioned characters, plus their profiles when they fit."""
    if not chars:
        return ""
    lines = "\n".join(_one_liner(rel, desc) for rel, desc, _ in chars)
    profiles = "\n\n".join(f"### {rel}\n{text.strip()}" for rel, _, text in chars if text.strip())
    full = f"{lines}\n\n{profiles}".strip()
    if budget is None or len(full) <= budget:
        return full
    if len(lines) <= budget:
        return lines
    return ""


@dataclass
class _RefFile:
    rel: str
    desc: str
    text: str
    score: int
    pinned: bool = False


def _reference_files(workspace_dir: Path, roles: Dict[str, Any], ignored: Set[str]) -> List[Tuple[str, str]]:
    out = []
    for ref in roles.get("reference", []):
        folder = ref["folder"]
        descs = manifest_descriptions(workspace_dir, folder) if ref.get("manifest") else {}
        folder_path = _safe_child(workspace_dir, folder)
        if folder_path is None:
            continue
        for f in sorted(folder_path.rglob("*.md"), key=lambda p: natural_key(p.as_posix())):
            rel_parts = f.relative_to(folder_path).parts
            rel = f"{folder}/{'/'.join(rel_parts)}"
            if any(p.startswith(".") for p in rel_parts) or rel == ref.get("manifest") or file_blocked(rel, ignored):
                continue
            if len(rel_parts) == 1 and f.name.upper() == f"{folder.upper()}.MD":
                continue
            out.append((rel, descs.get(rel, "")))
    return out


def rank_reference(
    workspace_dir: Path, roles: Dict[str, Any], ignored: Set[str], keywords: Dict[str, int], pinned: Sequence[str] = ()
) -> List[_RefFile]:
    """Reference files by relevance to the keywords; pinned ones first, irrelevant ones dropped."""
    ranked: List[_RefFile] = []
    for rel, desc in _reference_files(workspace_dir, roles, ignored):
        text = _read_rel(workspace_dir, rel)
        score = _score_text(f"{desc}\n{text}", keywords)
        is_pinned = rel in pinned
        if score > 0 or is_pinned:
            ranked.append(_RefFile(rel, desc, text, score, is_pinned))
    ranked.sort(key=lambda r: (not r.pinned, -r.score, natural_key(r.rel)))
    return ranked[:MAX_REFERENCE_FILES]


def _excerpt(text: str, keywords: Dict[str, int], limit: int) -> str:
    """The paragraphs that best match the keywords, in document order, within `limit` chars."""
    paras = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    if sum(len(p) + 2 for p in paras) <= limit:
        return "\n\n".join(paras)
    scored = sorted(range(len(paras)), key=lambda i: (-_score_text(paras[i], keywords), i))
    keep, used = [], 0
    for i in scored:
        para = paras[i] if len(paras[i]) <= limit else paras[i][: max(0, limit - used - 1)].rsplit(" ", 1)[0] + "…"
        if used + len(para) + 2 > limit:
            continue
        keep.append(i)
        used += len(para) + 2
        paras[i] = para
    return "\n\n".join(paras[i] for i in sorted(keep))


def reference_value(files: List[_RefFile], keywords: Dict[str, int], budget: int) -> str:
    """Excerpts when the budget allows, else manifest one-liners, else nothing."""
    if not files or budget <= 0:
        return ""
    if budget >= EXCERPT_MIN_CHARS:
        per_file = max(PER_FILE_MIN_CHARS, budget // len(files))
        blocks, used = [], 0
        for f in files:
            header = f"### {f.rel}" + (f" — {f.desc}" if f.desc else "")
            room = min(per_file, budget - used) - len(header) - 2
            if room < 120:
                break
            block = f"{header}\n{_excerpt(f.text, keywords, room)}".strip()
            blocks.append(block)
            used += len(block) + 2
        if blocks:
            return "\n\n".join(blocks)
    lines, used = [], 0
    for f in files:
        line = _one_liner(f.rel, f.desc)
        if used + len(line) + 1 > budget:
            break
        lines.append(line)
        used += len(line) + 1
    return "\n".join(lines)


def _split_budget(budget_chars: Optional[int]) -> Tuple[Optional[int], int]:
    """(characters budget, reference budget)."""
    if budget_chars is None:
        return None, REFERENCE_DEFAULT_CHARS
    budget = max(0, int(budget_chars))
    return int(budget * 0.4), int(budget * 0.4)


def _neighbor_summaries(workspace_dir: Path, target_rel: str, ignored: Set[str]) -> Tuple[str, str]:
    folder = target_rel.split("/")[0] if "/" in target_rel else ""
    if not folder:
        return "", ""
    descs = manifest_descriptions(workspace_dir, folder)
    order, _unlisted = reading_order(workspace_dir, folder, ignored)
    previous = ""
    if target_rel in order and order.index(target_rel) > 0:
        previous = descs.get(order[order.index(target_rel) - 1], "")
    return descs.get(target_rel, ""), previous


def _ignored_and_pinned(settings: Optional[Dict[str, Any]]) -> Tuple[Set[str], List[str]]:
    s = settings if settings is not None else storage.get_settings()
    return set(s.get("ignored_ref_files") or []), list(s.get("pinned_ref_files") or [])


def build_template_values(
    tpl: ReviewTemplate,
    target_rel: str,
    author_focus: str,
    workspace_dir: Path,
    budget_chars: Optional[int],
    *,
    settings: Optional[Dict[str, Any]] = None,
    target_text: Optional[str] = None,
    tier: Optional[str] = None,
) -> Dict[str, str]:
    """Every template variable, filled from data Margin has; missing values are "".

    `budget_chars` bounds `characters` and `reference` together (None: full profiles and a
    default reference allowance). `target_text` overrides the file text (selection/scene scope).
    """
    workspace_dir = Path(workspace_dir)
    ignored, pinned = _ignored_and_pinned(settings)
    text = target_text if target_text is not None else _read_rel(workspace_dir, target_rel)
    rs = load_review_settings(workspace_dir, ignored)
    summary, previous = _neighbor_summaries(workspace_dir, target_rel, ignored)
    roles = classify_workspace_folders(workspace_dir, ignored, target_rel.split("/")[0] if "/" in target_rel else "chapters")
    char_budget, ref_budget = _split_budget(budget_chars)
    keywords = focus_keywords(text, author_focus or "")
    refs = rank_reference(workspace_dir, roles, ignored, keywords, pinned)
    tics = load_known_tics(workspace_dir, rs)
    return {
        "target": target_rel,
        "target_title": _title_from(text, target_rel),
        "target_summary": summary,
        "previous_summary": previous,
        "characters": characters_value(mentioned_characters(workspace_dir, text, ignored), char_budget),
        "reference": reference_value(refs, keywords, ref_budget),
        "genre": rs["genre"],
        "target_words": rs["target_words"],
        "author_focus": (author_focus or "").strip(),
        "known_tics": "\n".join(f"- {t}" for t in tics),
        "craft": load_includes(tpl, workspace_dir, rs["genre"], tier, author_focus or ""),
    }
