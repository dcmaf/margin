"""Planning documents: plain Markdown files in `plans/`, indexed by `plans/PLANS.md`.

The file is the plan. Status and chapter links are ordinary lines in it, so they
are versioned, visible in the editor, and readable by any AI helper.
"""
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

from api.services.folder_rules import PLANS_FOLDER, PLANS_MANIFEST

PLAN_TYPES = ("arc", "chapter", "topic")
STATUSES = ("Exploring", "Agreed", "Drafted", "Done", "Dropped")
ARC_FILE = "story-arc.md"

MAX_TITLE_CHARS = 150
MAX_STEM_CHARS = 80
#: Suggested lengths in words; longer plans crowd out the story in small context windows.
ARC_WORDS = 1500
PLAN_WORDS = 600

_SECTIONS = {
    "arc": ("Where the story is going", "The ending", "Chapters ahead", "Threads to pay off",
            "Open questions", "Decisions", "Ruled out"),
    "chapter": ("Purpose", "Outline", "Must stay true", "Open questions", "Decisions", "Ruled out"),
    "topic": ("Question", "Options", "Open questions", "Decisions", "Ruled out"),
}

_FIELD = re.compile(r"^\s*(?:[-*+]\s+)?\**(Status|Chapters|Affects):\**\s*(.*?)\s*$", re.IGNORECASE)
_MARKDOWN_ESCAPE = re.compile(r"\\([\W_])")


@dataclass(frozen=True)
class Plan:
    path: str
    title: str
    status: str
    chapters: Tuple[str, ...]
    affects: Tuple[str, ...]
    words: int

    @property
    def word_limit(self) -> int:
        return ARC_WORDS if self.path == f"{PLANS_FOLDER}/{ARC_FILE}" else PLAN_WORDS

    @property
    def too_long(self) -> bool:
        return self.words > self.word_limit


# ---------------------------------------------------------------------------
# Creating
# ---------------------------------------------------------------------------

def _one_line(text: str, limit: int) -> str:
    return re.sub(r"\s+", " ", text or "").strip()[:limit].strip()


def _slug(text: str) -> str:
    return re.sub(r"[\W_]+", "-", text.lower()).strip("-")[:MAX_STEM_CHARS].strip("-")


def chapter_path(name: str) -> str:
    """Workspace path for a chapter named in a plan: "chapter-12" is chapters/chapter-12.md."""
    clean = (name or "").replace("\\", "/").strip().strip("`").strip("/")
    if not clean:
        return ""
    if not clean.lower().endswith(".md"):
        clean += ".md"
    return clean if "/" in clean else f"chapters/{clean}"


def render_plan(title: str, plan_type: str, chapter: str = "") -> str:
    fields = ["- **Status:** Exploring"]
    if plan_type == "chapter":
        fields.append(f"- **Chapters:** {chapter}".rstrip())
    if plan_type != "arc":
        fields.append("- **Affects:**")
    sections = "\n\n".join(f"## {name}" for name in _SECTIONS[plan_type])
    return f"# {title}\n\n" + "\n".join(fields) + f"\n\n{sections}\n"


def _file_name(title: str, plan_type: str, chapter: str) -> str:
    if plan_type == "arc":
        return ARC_FILE
    # Chapter plans never share a name with their chapter, so a lookup by file
    # name alone cannot mistake one for the other.
    stem = _slug(Path(chapter).stem if chapter else title)
    if not stem:
        raise ValueError("The title needs at least one letter or number.")
    return f"{stem}-plan.md" if plan_type == "chapter" or stem == PLANS_FOLDER else f"{stem}.md"


def create_plan(storage, title: str, plan_type: str, chapter: str = "") -> Dict[str, str]:
    """Create a plan from its template and list it in the index (made with the first plan)."""
    if plan_type not in PLAN_TYPES:
        raise ValueError(f"Plan type must be one of: {', '.join(PLAN_TYPES)}.")
    title = _one_line(title, MAX_TITLE_CHARS)
    if not title:
        raise ValueError("A title is required.")
    chapter = _one_line(chapter, MAX_TITLE_CHARS) if plan_type == "chapter" else ""
    name = _file_name(title, plan_type, chapter)
    created = storage.create_input_file(PLANS_FOLDER, name, render_plan(title, plan_type, chapter))
    if not storage.get_manifest_info_for_file(created["path"])["manifest_exists"]:
        storage.create_input_file(PLANS_FOLDER, Path(PLANS_MANIFEST).name, "")
    storage.update_manifest_summary(created["path"], title)
    return created


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------

def _names(value: str) -> Tuple[str, ...]:
    return tuple(p for p in (chapter_path(v) for v in value.split(",")) if p)


def parse_plan(rel_path: str, text: str) -> Plan:
    """Read the title and the field lines above the first section."""
    title = ""
    fields: Dict[str, str] = {}
    for line in text.splitlines():
        if line.startswith("## "):
            break
        if line.startswith("# ") and not title:
            title = _one_line(line[2:], MAX_TITLE_CHARS)
        match = _FIELD.match(line)
        if match:
            # The editor may save "chapter_12.md" as "chapter\_12.md".
            fields.setdefault(match.group(1).lower(), _MARKDOWN_ESCAPE.sub(r"\1", match.group(2)))
    return Plan(
        path=rel_path,
        title=title or Path(rel_path).stem,
        status=_one_line(fields.get("status", ""), 40),
        chapters=_names(fields.get("chapters", "")),
        affects=_names(fields.get("affects", "")),
        words=len(text.split()),
    )


def load_plans(workspace: Path, is_blocked: Callable[[str], bool]) -> List[Plan]:
    """Every readable, unblocked plan directly inside `plans/`, sorted by path."""
    plans: List[Plan] = []
    for f in sorted((Path(workspace) / PLANS_FOLDER).glob("*.md")):
        rel = f"{PLANS_FOLDER}/{f.name}"
        if f.name.startswith(".") or f.name.lower() == Path(PLANS_MANIFEST).name.lower() or is_blocked(rel):
            continue
        try:
            plans.append(parse_plan(rel, f.read_text(encoding="utf-8")))
        except (OSError, UnicodeDecodeError) as e:
            print(f"Skipping unreadable plan {rel}: {type(e).__name__}")
    return plans


def plans_for_chapter(plans: List[Plan], chapter: str) -> List[Plan]:
    """Plans whose Chapters line names this chapter, leaving out dropped ones."""
    target = (chapter or "").replace("\\", "/").strip("/")
    return [p for p in plans if target and target in p.chapters and p.status.lower() != "dropped"]


# ---------------------------------------------------------------------------
# Prompt text for agent harnesses
# ---------------------------------------------------------------------------

_RULES = (
    "These are the author's intentions, not events. Never cite them as something the story has established; "
    "where a plan and a chapter disagree, the chapter is what happened.\n"
    "Before drafting new story, read the plan for that chapter and the story arc.\n"
    "When the author asks you to record a planning decision, update the plan file rather than your own memory: "
    "rewrite the affected section in place so it states only what is current, and add one dated line with the "
    "reason under Decisions."
)


def _describe(plan: Plan) -> str:
    return f"{plan.path} (status: {plan.status})" if plan.status else plan.path


def plans_prompt_block(workspace: Path, is_blocked: Callable[[str], bool],
                       active_path: Optional[str] = None) -> str:
    """Pointers to the plans plus the rules for using them; "" when there are none."""
    plans = load_plans(workspace, is_blocked)
    if not plans:
        return ""
    has_index = (Path(workspace) / PLANS_MANIFEST).is_file()
    listed = PLANS_MANIFEST if has_index else ", ".join(_describe(p) for p in plans)
    lines = [f"FUTURE PLANS (not yet written): {listed}", _RULES]
    matching = plans_for_chapter(plans, active_path or "")
    if matching:
        lines.append(f"Plan for {active_path}: " + ", ".join(_describe(p) for p in matching))
    too_long = [f"{p.path} ({p.words:,} words; aim for {p.word_limit:,})" for p in plans if p.too_long]
    if too_long:
        lines.append("Longer than suggested, so trim or split when you next update: " + ", ".join(too_long))
    return "\n".join(lines)
