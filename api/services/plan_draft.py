"""Drafting a chapter from its plan: which chapter, the plan's beats, and the prompt for each.

An agent harness reads the plan itself and writes the chapter in one turn. An endpoint has no file
tools and may have a small context window, so Margin gives it one beat of the Outline at a time.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from api.routers import assist
from api.services import draft_versions
from api.services.assist_helpers import load_simple_prompt
from api.services.file_storage import storage
from api.services.folder_rules import NOT_ESTABLISHED_FOLDERS, top_folder
from api.services.plan_docs import Plan, plans_for_chapter
from api.services.review_service import CHARS_PER_TOKEN
from api.services.writing_preferences import with_preferences

MAX_BEATS = 40
MIN_CONTEXT_CHARS = 2000
STORY_SHARE = 0.35                   # of the free room, always kept for the text so far
OUTLINE_LINE_CHARS = 160
#: Plan sections an endpoint gets with every beat, most important first.
NOTE_SECTIONS = ("Facts", "Knowledge", "Must stay true", "Background", "Purpose", "Ruled out")
REFERENCE_FOLDERS = ("styles", "characters")

_ITEM = re.compile(r"^(\s*)(?:\d+[.)]|[-*+])\s+(.*)$")


class DraftError(ValueError):
    """The chapter can't be drafted; the message says why and what to do."""


# ---------------------------------------------------------------------------
# The chapter and its plan
# ---------------------------------------------------------------------------

def has_story_text(text: str) -> bool:
    """True when a chapter holds more than headings."""
    return any(line.strip() and not line.lstrip().startswith("#") for line in text.splitlines())


def read_file(rel: str) -> Optional[str]:
    """A workspace file as it is on disk, or None when it doesn't exist."""
    try:
        return storage.read_input_file(rel).replace("\r\n", "\n")
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        raise DraftError(f"{rel} could not be read.")


def restore(rel: str, text: str) -> None:
    """Put back a draft that a later step deleted or broke."""
    if read_file(rel) is None:
        path = Path(rel)
        storage.create_input_file("" if path.parent.as_posix() == "." else path.parent.as_posix(), path.name, text)
    else:
        storage.update_input_file(rel, text)


def draft_plan(docs: Sequence[str], plans: Sequence[Plan], chapter: str) -> Plan:
    """The conversation's plan for `chapter`, checked as a file a draft may write (DraftError otherwise)."""
    matching = plans_for_chapter([p for p in plans if p.path in docs], chapter)
    if not matching:
        raise DraftError("None of this conversation's plans is for that chapter. Check the plan's Chapters line.")
    try:
        storage._safe_resolve(chapter)
    except ValueError:
        raise DraftError("That chapter is outside this workspace.")
    if top_folder(chapter) in NOT_ESTABLISHED_FOLDERS:
        raise DraftError("A draft has to go in a story folder, such as chapters/.")
    return matching[0]


def check_empty(chapter: str, unsaved: Optional[str] = None) -> None:
    """DraftError when the chapter already has story text, on disk or in the open editor."""
    if has_story_text(read_file(chapter) or "") or has_story_text(unsaved or ""):
        raise DraftError(f"{chapter} already has text. Use New version to draft it again, or Edit mode to revise it.")


def current_text(chapter: str, unsaved: Optional[str] = None) -> str:
    """The text a new version replaces, with the author's unsaved edits (DraftError when there is none)."""
    text = (unsaved if unsaved is not None else read_file(chapter) or "").replace("\r\n", "\n")
    if not has_story_text(text):
        raise DraftError(f"{chapter} has no text yet. Use Draft to write it.")
    return text


def chapters_to_draft(plan: Plan) -> Tuple[List[str], List[str]]:
    """The plan's chapters in a story folder: those without text (Draft), and those with it (New version)."""
    empty: List[str] = []
    written: List[str] = []
    for chapter in plan.chapters:
        try:
            draft_plan([plan.path], [plan], chapter)
            (written if has_story_text(read_file(chapter) or "") else empty).append(chapter)
        except DraftError:
            continue
    return empty, written


def sections(text: str) -> Dict[str, str]:
    """A plan's `## ` sections by name, without empty ones."""
    found: Dict[str, List[str]] = {}
    current: Optional[List[str]] = None
    for line in text.splitlines():
        if line.startswith("## "):
            current = found.setdefault(line[3:].strip(), [])
        elif current is not None:
            current.append(line)
    bodies = {name: "\n".join(lines).strip() for name, lines in found.items()}
    return {name: body for name, body in bodies.items() if body}


def outline_beats(outline: str) -> List[str]:
    """The Outline's top-level list items, with anything nested under them; paragraphs when it has no list."""
    beats: List[str] = []
    indent: Optional[int] = None
    for line in outline.splitlines():
        match = _ITEM.match(line)
        depth = len(match.group(1)) if match else 0
        if match and (indent is None or depth <= indent + 1):
            indent = depth if indent is None else indent
            beats.append(match.group(2))
        elif beats and line.strip():
            beats[-1] += "\n" + line.strip()
    if not beats:
        beats = [p.strip() for p in re.split(r"\n\s*\n", outline) if p.strip() and not p.lstrip().startswith("#")]
    return beats


def _is_label(paragraph: str) -> bool:
    """A line that only introduces what follows it: a sub-heading, "**Mara**" or "What Mara knows:"."""
    return bool(re.fullmatch(r"#{1,6}\s.*|\*\*[^*]+\*\*:?|.*:\**", paragraph))


def section_items(body: str) -> List[str]:
    """Everything a section says, one item per list entry or paragraph. A label goes in front of what it introduces."""
    items: List[str] = []
    paragraph: List[str] = []
    label, indent, in_item = "", 0, False
    alone = False       # nothing has followed the label yet, so it may be a rule in bold

    def keep_label() -> None:
        nonlocal alone
        if alone and not label.startswith("#"):
            items.append(label)
        alone = False

    def end_paragraph() -> None:
        nonlocal label, alone
        if paragraph:
            text = " ".join(paragraph)
            paragraph.clear()
            keep_label()
            label = text if _is_label(text) else ""
            alone = bool(label)
            if not label:
                items.append(text)

    after_blank = True
    for line in body.splitlines():
        text, match = line.strip(), _ITEM.match(line)
        if not text:
            end_paragraph()
        elif match and not (in_item and len(match.group(1)) > indent + 1):
            end_paragraph()
            indent, in_item, alone = len(match.group(1)), True, False
            items.append(f"{label} {match.group(2)}".strip())
        elif text.startswith("#"):
            end_paragraph()
            paragraph.append(text)
            end_paragraph()
            in_item = False
        elif in_item and (match or line[0].isspace() or not after_blank):
            items[-1] += "\n" + text
        else:
            in_item = False
            paragraph.append(text)
        after_blank = not text
    end_paragraph()
    keep_label()
    return items


def words_of(text: str) -> List[str]:
    """The text's words without headings, punctuation or case, so that scene breaks and dashes don't count."""
    story = " ".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
    story = re.sub(r"[—–…]|-{2,}|\.{2,}", " ", story)
    return [w for w in (re.sub(r"[\W_]+", "", raw).lower() for raw in story.split()) if w]


def beat_length(plan: Plan, beats: int, written: Sequence[str]) -> int:
    """Words to aim for in the next beat: an even share of what is left of the plan's Length, or 0 without one.

    Beats that ran long or short are evened out over the rest, within limits, so the last ones still get room.
    """
    if not plan.length:
        return 0
    even = plan.length / beats
    left = plan.length - sum(len(text.split()) for text in written)
    share = left / max(1, beats - len(written))
    return max(10, round(min(max(share, even * 0.6), even * 1.5) / 10) * 10)


# ---------------------------------------------------------------------------
# Agent harness
# ---------------------------------------------------------------------------

def _earlier_block(earlier: Sequence[str], filtered: bool) -> str:
    """How to use the versions this draft can draw on (prompts/draft-again.md)."""
    if not earlier:
        return ""
    named = "EARLIER VERSION: " + ", ".join(f"`{rel}`" for rel in earlier)
    if len(earlier) > 1:
        named += " (the first is the latest)"
    if filtered:
        named += (". Read it with `margin_get_sanitized_document`. A passage you see only as a placeholder can't be "
                  "carried over: write that beat new, and name it in your report")
    return f"{load_simple_prompt('draft-again.md').strip()}\n\n{named}."


def harness_instructions(chapter: str, plan: Plan, filtered: bool, replaced: str = "") -> str:
    """What a Draft turn adds to the conversation's prompt. `filtered`: the bridge hides explicit text.
    `replaced`: the kept copy of the text a new version is written over."""
    writing = with_preferences(load_simple_prompt("harness-draft.md").strip(), storage.workspace_dir,
                               storage.get_settings())
    task = (f"MODE: Draft. Write the whole chapter from `{plan.path}` into `{chapter}`, not into your reply. For this "
            "message only, this replaces the rules about writing no story text and writing only in plans/. Write to "
            "no other file, and leave the plan and its status as they are. Keep a heading the chapter already has; "
            f"otherwise start it with `# {plan.title}`.")
    if plan.length:
        task += (f" LENGTH: aim for about {plan.length:,} words. This is a soft limit: up to about "
                 f"{plan.length_max:,} is fine when the scene needs it. Follow any note on the plan's Length line.")
    if replaced:
        task += (" The chapter still holds the earlier version. Write the new one over all of it, so that nothing of "
                 "the old text is left except what you chose to carry over.")
    if filtered:
        task += " If you delegate a scene with `margin_draft_scene`, create the chapter with its heading first."
    named = draft_versions.named_versions(read_file(plan.path) or "")
    earlier = _earlier_block(list(dict.fromkeys(rel for rel in [replaced, *named] if rel)), filtered)
    bridge = assist._bridge_directive("the AUTHOR message").strip() if filtered else ""
    return "\n\n".join(p for p in (bridge, task, writing, earlier, assist._workspace_index_line()) if p)


def with_word_count(record: Dict[str, Any], chapter: str, plan: Plan, replaced: Optional[str] = None) -> Dict[str, Any]:
    """A finished harness Draft turn with the chapter's real length added to its reply.
    `replaced`: the text a new version was to replace."""
    try:
        text = read_file(chapter) or ""
    except DraftError:
        return record
    if not has_story_text(text) or text == replaced:
        return record
    words = len(words_of(text))
    target = f"; the plan's Length is about {plan.length:,}" if plan.length else ""
    was = f"; the version before had {len(words_of(replaced)):,}" if replaced else ""
    count = f"**Counted by Margin:** {words:,} words{target}{was}."
    return {**record, "reply": f"{record.get('reply') or ''}\n\n{count}".strip()}


# ---------------------------------------------------------------------------
# Endpoint, one beat at a time
# ---------------------------------------------------------------------------

@dataclass
class BeatPrompt:
    system: str
    user: str
    max_tokens: int
    #: Plan sections and files that did not fit
    left_out: List[str] = field(default_factory=list)


def _named_in(stem: str, plan_text: str) -> bool:
    """True when the plan mentions a file by its full name or its first word (such as a first name)."""
    words = [w for w in re.split(r"[\W_]+", stem.lower()) if w]
    if not words:
        return False
    names = {" ".join(words)} | ({words[0]} if len(words[0]) > 2 else set())
    return any(re.search(rf"\b{re.escape(n)}\b", plan_text.lower()) for n in names)


def _reference_paths(plan_text: str, pinned: Sequence[str]) -> List[str]:
    chosen = [p for p in pinned if isinstance(p, str) and top_folder(p) not in NOT_ESTABLISHED_FOLDERS]
    for folder in REFERENCE_FOLDERS:
        files = [f for f in sorted((Path(storage.workspace_dir) / folder).glob("*.md"))
                 if f.stem.lower() != folder and not f.name.startswith(".")]
        only_style = folder == "styles" and len(files) == 1
        chosen += [f"{folder}/{f.name}" for f in files if only_style or _named_in(f.stem, plan_text)]
    return list(dict.fromkeys(chosen))


def reference_files(plan_text: str, ignored: Set[str], pinned: Sequence[str]) -> List[Tuple[str, str]]:
    """(path, text) of pinned files, then the styles and characters the plan names. A lone style always counts."""
    found = []
    for rel in _reference_paths(plan_text, pinned):
        if assist.is_blocked(rel, ignored):
            continue
        try:
            found.append((rel, storage.read_input_file(rel).replace("\r\n", "\n").strip()))
        except (OSError, ValueError) as e:
            print(f"[Draft] skipped {rel}: {type(e).__name__}")
    return found


def _outline_map(beats: Sequence[str], index: int) -> str:
    lines = []
    for i, beat in enumerate(beats):
        first = beat.split("\n", 1)[0]
        short = first if len(first) <= OUTLINE_LINE_CHARS else first[:OUTLINE_LINE_CHARS].rsplit(" ", 1)[0] + "…"
        lines.append(f"{'>>' if i == index else '  '} {i + 1}. {short}")
    return "\n".join(lines)


def _tail(text: str, limit: int) -> str:
    """The end of `text` within `limit` characters, starting at a paragraph where possible."""
    if len(text) <= limit:
        return text
    cut = text[-limit:]
    start = cut.find("\n\n")
    return cut[start + 2:] if 0 <= start < limit // 2 else cut


def fit(offers: Sequence[Tuple[str, str, str]], room: int) -> Tuple[List[str], List[str]]:
    """(blocks that fit in `room`, names of those that don't), in the order offered."""
    blocks: List[str] = []
    left_out: List[str] = []
    for label, name, text in offers:
        block = f"{label}: {name}\n{text}"
        if len(block) > room:
            left_out.append(name)
            continue
        blocks.append(block)
        room -= len(block) + 2
    return blocks, left_out


def beat_prompt(plan_text: str, beats: Sequence[str], index: int, story: str, author_note: str,
                references: Sequence[Tuple[str, str]], window: int, words: int = 0) -> BeatPrompt:
    """The prompt for one beat, filled in order of importance until the context window is used. `words`: the length to aim for."""
    system = with_preferences(load_simple_prompt("draft-beat.md").strip(), storage.workspace_dir,
                              storage.get_settings())
    max_tokens = min(max(1500, words * 2), window // 4)
    last = " (the last one: end the chapter here)" if index == len(beats) - 1 else ""
    closing = f"THIS BEAT ({index + 1} of {len(beats)}){last}:\n{beats[index]}"
    if words:
        most = int(max_tokens / 1.5)     # what the reply has room for
        closing = f"LENGTH: about {min(words, most):,} words\n\n{closing}"
    if author_note:
        closing = f"AUTHOR'S NOTE:\n{author_note}\n\n{closing}"
    outline = f"OUTLINE:\n{_outline_map(beats, index)}"
    room = int((window * 0.9 - max_tokens) * CHARS_PER_TOKEN) - len(system) - len(closing) - len(outline) - 100
    if room < MIN_CONTEXT_CHARS:
        raise DraftError("The plan's outline is too long for this endpoint's context window. Shorten it, or use a "
                         "larger window or an agent helper.")
    plan_notes = sections(plan_text)
    offers = [("PLAN NOTES", name, plan_notes[name]) for name in NOTE_SECTIONS if name in plan_notes]
    offers += [("REFERENCE", rel, text) for rel, text in references]
    blocks, left_out = fit(offers, int(room * (1 - STORY_SHARE)))
    free = room - sum(len(b) + 2 for b in blocks)
    so_far = _tail(story, free) if story else "(nothing yet: this beat opens the chapter)"
    user = "\n\n".join([*blocks, outline, f"STORY SO FAR:\n{so_far}", closing])
    return BeatPrompt(system, user, max_tokens, left_out)


def clean_beat(text: str) -> str:
    """Story text only: no code fence around it, and no headings."""
    lines = text.strip().splitlines()
    if lines and lines[0].startswith("```"):
        lines = lines[1:-1] if lines[-1].strip() == "```" else lines[1:]
    return "\n".join(line for line in lines if not re.match(r"#{1,6}\s", line)).strip()


def to_last_sentence(text: str) -> str:
    """Text that was cut off, shortened to its last complete sentence."""
    ends = list(re.finditer(r"[.!?…][\"'”’*_]*(?=\s|$)", text))
    return text[:ends[-1].end()] if ends else text


def chapter_text(existing: Optional[str], plan: Plan, written: Sequence[str]) -> str:
    """The drafted chapter, under the heading it already had or the plan's title."""
    heading = (existing or "").strip() or f"# {plan.title}"
    return f"{heading}\n\n" + "\n\n".join(written) + "\n"


def endpoint_settings() -> Dict[str, Any]:
    """The active endpoint's window and the reference files a draft may read."""
    settings = storage.get_settings()
    return {"window": assist.get_active_context_window(settings),
            "ignored": set(settings.get("ignored_ref_files") or []),
            "pinned": settings.get("pinned_ref_files") or []}
