"""Keeping plans in step when a plan or a chapter is renamed.

What can only mean the renamed file follows by itself: its name in other plans, and the plan's own title
and Chapters line. A chapter number in running text may be history or something else, so those lines are
returned for the author to choose from.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, NamedTuple, Optional, Sequence, Set, Tuple

from api.services.folder_rules import PLANS_FOLDER, PLANS_MANIFEST
from api.services.plan_docs import ARC_FILE, chapter_path, parse_plan, rename_chapter_in_plan
from api.services.review_changesets import list_pending_changeset_files

CHAPTERS_FOLDER = "chapters"
CHAPTER_INDEX = "CHAPTERS.md"
#: Shorter bare numbers ("12") are too common in prose to look for without the word chapter
MIN_BARE_DIGITS = 3

_LABEL = re.compile(r"^([A-Za-z]+[-_ ]?)?(\d+[a-z]?)(?=$|[-_ .])")
_DATED = re.compile(r"^\s*(?:[-*+]\s+)?\d{4}-\d{2}-\d{2}\b")

Replace = Callable[[str], str]


class _Label(NamedTuple):
    """How a chapter is referred to: "chapter-12-the-river" is chapter 12, "0208-plan" is 0208."""
    word: str
    number: str


def _stem(rel: str) -> str:
    stem = Path(rel).stem
    return stem[: -len("-plan")] if rel.startswith(f"{PLANS_FOLDER}/") and stem.endswith("-plan") else stem


def _label(rel: str) -> Optional[_Label]:
    match = _LABEL.match(_stem(rel))
    return _Label((match.group(1) or "").rstrip("-_ ").lower(), match.group(2)) if match else None


def _part_of_something_else(before: str, after: str, number: str) -> bool:
    """Whether a number is inside a date, a longer number or a file name such as "0208-notes".

    A neighbour of the same length makes it a list ("0207,0208") or a rising range ("0207-0208") instead.
    """
    digits = re.sub(r"\D", "", number)
    joined = re.search(r"([,.-])$", before)
    if joined:
        other = re.search(r"(?<![\w-])(\d+)[a-z]?[,-]$", before)
        listed = other is not None and len(other.group(1)) == len(digits)
        if joined.group(1) == "-" and not (listed and int(other.group(1)) < int(digits)):
            return True
        if joined.group(1) != "-" and re.search(r"\d[a-z]?.$", before) and not listed:
            return True
    if re.match(r"-\w", after):
        upto = re.match(r"-(\d+)[a-z]?(?![\w-])", after)
        return not (upto and len(upto.group(1)) == len(digits) and int(upto.group(1)) > int(digits))
    return False


def _number_replacer(old: _Label, new: _Label) -> Replace:
    #: Not "0208b", though text run together after a number ("0208Tom") is fine
    number = rf"{re.escape(old.number)}(?!\d|[a-z](?![A-Za-z]))"
    word = old.word or ("" if len(old.number) >= MIN_BARE_DIGITS else "chapter")
    if word:
        gap, other = r"[\s_\\-]*", r"\d+[a-z]?"
        listed = rf"(?:{other}\s*(?:,\s*and\b|[,&/–—-]|(?:and|or|to|through)\b)\s*)*"
        lead = rf"(?<![\w-])({re.escape(word)}(?:s{gap}{listed}|s?{gap}(?:{other}[-–—])?))"
        named = re.compile(rf"{lead}{number}(?!-(?!\d+[a-z]?(?![\w-]))\w)", re.IGNORECASE)
        return lambda text: named.sub(lambda m: m.group(1) + new.number, text)
    bare = re.compile(rf"(?<!\d){number}")

    def swap(m: "re.Match[str]") -> str:
        apart = not _part_of_something_else(m.string[:m.start()], m.string[m.end():], old.number)
        return new.number if apart else m.group(0)

    return lambda text: bare.sub(swap, text)


def _mention_replacer(old_rel: str, new_rel: str, names: Sequence[Tuple[str, str]] = ()) -> Optional[Replace]:
    """Points a chapter's number, and any longer names it had, at the new ones; None when nothing would change."""
    old, new = _label(old_rel), _label(new_rel)
    steps: List[Replace] = [_name_replacer(*pair) for pair in names]
    if old and new and old.number != new.number and old.word == new.word:
        steps.append(_number_replacer(old, new))
    if not steps:
        return None

    def replace(text: str) -> str:
        for step in steps:
            text = step(text)
        return text

    return replace


def _name_replacer(old: str, new: str) -> Replace:
    """A chapter's whole name in running text, such as "0208-the-boat"."""
    # The editor may save "the_river" as "the\_river"
    pattern = re.compile(rf"(?<![\w-]){re.escape(old).replace('_', chr(92) * 2 + '?_')}(?![\w-])")
    return lambda text: pattern.sub(lambda _m: new, text)


def _file_name_replacer(old_rel: str, new_rel: str) -> Replace:
    """Points a plan's file name at its new one: "0208-plan" on its own too, but "letter" only as "letter.md"."""
    old, new = Path(old_rel).stem, Path(new_rel).stem
    # Not a longer name, nor a file of the same name in another folder. Text run together before a number is fine.
    start = rf"(?:(?<!\d)(?<![/-])|(?<=plans/))" if old[0].isdigit() else r"(?:(?<![\w/-])|(?<=plans/))"
    end = r"(?=\.md|(?![\w-]))" if old.endswith("-plan") else r"(?=\.md\b)"
    # The editor may save "the_river" as "the\_river"
    body = re.escape(old).replace("_", r"\\?_")
    pattern = re.compile(start + body + end)
    return lambda text: pattern.sub(lambda _m: new, text)


def _plan_files(workspace: Path) -> List[Path]:
    index = Path(PLANS_MANIFEST).name.lower()
    return [f for f in sorted((workspace / PLANS_FOLDER).glob("*.md"))
            if not f.name.startswith(".") and f.name.lower() != index]


def _read(path: Path) -> str:
    with open(path, "r", encoding="utf-8", newline="") as f:
        return f.read()


def _write(path: Path, text: str) -> None:
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def _with_title(text: str, replace: Replace) -> str:
    lines = text.split("\n")
    for i, line in enumerate(lines):
        if line.startswith("## "):
            break
        if line.startswith("# "):
            lines[i] = replace(line)
            break
    return "\n".join(lines)


def _chapters_of(rel: str, text: str) -> List[str]:
    return [chapter_path(c) for c in parse_plan(rel, text).chapters]


def _plan_chapters(workspace: Path) -> List[str]:
    """Every chapter named on a plan's Chapters line."""
    found: List[str] = []
    for path in _plan_files(workspace):
        try:
            found += _chapters_of(f"{PLANS_FOLDER}/{path.name}", _read(path))
        except (OSError, UnicodeError):
            continue  # Reported by the steps that need this plan
    return found


def _folder(rel: str) -> str:
    return Path(rel).parent.as_posix()


def _is_chapter(workspace: Path, rel: str) -> bool:
    """The chapter folder's name is the author's choice, so its index or the plans say which it is."""
    folder = _folder(rel)
    return (rel.split("/")[0] == CHAPTERS_FOLDER or (workspace / folder / CHAPTER_INDEX).is_file()
            or any(_folder(c) == folder for c in _plan_chapters(workspace)))


def _longer_names(workspace: Path, old_rel: str, new_rel: str) -> List[Tuple[str, str]]:
    """(old, new) names of the renamed chapters that are more than a number. Read after the rename."""
    old, new = _label(old_rel), _label(new_rel)
    if not old:
        return []
    if not old_rel.startswith(f"{PLANS_FOLDER}/"):
        pairs = [(Path(old_rel).stem, Path(new_rel).stem)]
    elif new and (workspace / new_rel).is_file():
        stems = [Path(c).stem for c in _chapters_of(new_rel, _read(workspace / new_rel)) if _label(c) == new]
        pairs = [(stem.replace(new.number, old.number, 1), stem) for stem in stems]
    else:
        pairs = []
    return [(a, b) for a, b in pairs if a != b and _LABEL.match(a).end() < len(a)]


def _update_index(storage: Any, rel: str, old_title: str, new_title: str) -> None:
    """The index line, when it still is the plan's title as Margin wrote it."""
    info = storage.get_manifest_info_for_file(rel)
    if old_title != new_title and info["manifest_exists"] and info["current_summary"].strip() == old_title:
        storage.update_manifest_summary(rel, new_title)


def _moved_chapters(text: str, old_rel: str, new_rel: str) -> Dict[str, str]:
    """The plan's chapters that go by the plan's old name, with the names that match its new one."""
    old, new = _label(old_rel), _label(new_rel)
    renumbered = _mention_replacer(old_rel, new_rel) is not None
    moved: Dict[str, str] = {}
    for chapter in map(chapter_path, parse_plan(old_rel, text).chapters):
        path = Path(chapter)
        if renumbered and old and new and _label(chapter) == old:
            moved[chapter] = path.with_name(path.name.replace(old.number, new.number, 1)).as_posix()
        elif not old and not new and path.stem == _stem(old_rel) and Path(new_rel).stem.endswith("-plan"):
            moved[chapter] = path.with_name(f"{_stem(new_rel)}.md").as_posix()
    return moved


def _update_own_lines(storage: Any, path: Path, old_rel: str, new_rel: str, moved: Dict[str, str]) -> bool:
    """The renamed plan's title and Chapters line."""
    text = changed = _read(path)
    for old_chapter, new_chapter in moved.items():
        changed = rename_chapter_in_plan(changed, old_chapter, new_chapter)
    replace = _mention_replacer(old_rel, new_rel)
    changed = _with_title(changed, replace) if replace else changed
    if changed == text:
        return False
    _write(path, changed)
    _update_index(storage, new_rel, parse_plan(new_rel, text).title, parse_plan(new_rel, changed).title)
    return True


def _mentions(path: Path, replace: Replace) -> List[Dict[str, Any]]:
    found: List[Dict[str, Any]] = []
    for n, line in enumerate(_read(path).split("\n"), 1):
        text = line.rstrip("\r")
        after = replace(text)
        if after != text:
            found.append({"path": f"{PLANS_FOLDER}/{path.name}", "line": n, "text": text, "after": after,
                          # A dated line records what was true then
                          "suggested": not _DATED.match(text)})
    return found


def _written_chapter(workspace: Path, old_rel: str, text: str, moved: Dict[str, str]) -> Optional[str]:
    """A chapter of the plan that already exists under the plan's old name."""
    if parse_plan(old_rel, text).chapters or not Path(old_rel).stem.endswith("-plan"):
        return next((c for c in moved if (workspace / c).is_file()), None)
    # The plan names no chapter, so its own name says which one it is for
    label, stem = _label(old_rel), _stem(old_rel)
    for folder in sorted({CHAPTERS_FOLDER, *map(_folder, _plan_chapters(workspace))}):
        for path in sorted((workspace / folder).glob("*.md")):
            if path.stem == stem or (label and _label(path.name) == label):
                return path.relative_to(workspace).as_posix()
    return None


def _follow_file_name(path: Path, replace: Replace) -> bool:
    text = _read(path)
    changed = replace(text)
    if changed != text:
        _write(path, changed)
    return changed != text


def _follow_plan(storage: Any, workspace: Path, old_rel: str, new_rel: str) -> Tuple[bool, str, bool]:
    """The renamed plan's own lines: (changed, note for the author, whether the chapter's number moved with it)."""
    if old_rel == f"{PLANS_FOLDER}/{ARC_FILE}":
        return False, f"Margin finds the story arc by its file name, so it won't be used as the arc until it is called {ARC_FILE} again.", False
    text = _read(workspace / new_rel)
    moved = _moved_chapters(text, old_rel, new_rel)
    written = _written_chapter(workspace, old_rel, text, moved)
    if written:
        return False, f"{written} already exists, so the plan is still for that chapter. If the chapter should move too, rename it as well.", False
    if not moved and not Path(old_rel).stem.endswith("-plan"):
        return False, "", False  # Not a chapter's plan, so its number needn't be a chapter's
    return _update_own_lines(storage, workspace / new_rel, old_rel, new_rel, moved), "", True


class _Failures:
    """Plans that could not be read or saved. The rest still follow: the rename itself has already succeeded."""

    def __init__(self) -> None:
        self.names: List[str] = []

    def attempt(self, path: Path, step: Callable[[], Any], default: Any) -> Any:
        try:
            return step()
        except (OSError, UnicodeError, ValueError) as e:
            print(f"Could not update a plan after a rename: {type(e).__name__}")
            if path.name not in self.names:
                self.names.append(path.name)
            return default

    @property
    def note(self) -> str:
        if not self.names:
            return ""
        return f"Margin couldn't read or update {', '.join(self.names)}. Check there for the old name."


def follow_rename(storage: Any, old_rel: str, new_rel: str) -> Dict[str, Any]:
    """Updates the plans for a renamed plan or chapter, and finds the lines that may need it too."""
    workspace = Path(storage.workspace_dir).resolve()
    result: Dict[str, Any] = {"updated_plans": [], "note": "", "mentions": []}
    is_plan = old_rel.startswith(f"{PLANS_FOLDER}/")
    if not (workspace / PLANS_FOLDER).is_dir() or not (is_plan or _is_chapter(workspace, new_rel)):
        return result
    files, failures = _plan_files(workspace), _Failures()
    updated: Set[str] = set()
    moved, note = True, ""
    if is_plan:
        replace_name = _file_name_replacer(old_rel, new_rel)
        updated = {f"{PLANS_FOLDER}/{p.name}" for p in files
                   if failures.attempt(p, lambda: _follow_file_name(p, replace_name), False)}
        own = workspace / new_rel
        changed, note, moved = failures.attempt(
            own, lambda: _follow_plan(storage, workspace, old_rel, new_rel), (False, "", False))
        updated |= {new_rel} if changed else set()
    if moved:
        replace = _mention_replacer(old_rel, new_rel, _longer_names(workspace, old_rel, new_rel))
        for path in files if replace else []:
            result["mentions"] += failures.attempt(path, lambda: _mentions(path, replace), [])
    result["updated_plans"] = sorted(updated)
    result["note"] = " ".join(filter(None, [note, failures.note]))
    return result


def _undecided_plans() -> Set[str]:
    return {f["path"] for f in list_pending_changeset_files() if f["path"].startswith(f"{PLANS_FOLDER}/")}


def _refuse(plans: Iterable[str]) -> None:
    names = ", ".join(sorted(Path(p).name for p in plans))
    if names:
        raise ValueError(f"The AI's changes to {names} are still waiting for you. Accept or reject them first.")


def refuse_while_undecided(storage: Any, old_rel: str, new_name: str) -> None:
    """Raises when a rename would rewrite a plan with undecided AI changes, which could then not be rejected."""
    name = (new_name or "").strip()
    name = name if name.lower().endswith(".md") else f"{name}.md"
    undecided = _undecided_plans()
    if not undecided or name == ".md" or "/" in name or "\\" in name or name == Path(old_rel).name:
        return
    workspace = Path(storage.workspace_dir).resolve()
    new_rel = Path(old_rel).with_name(name).as_posix()
    is_plan = old_rel.startswith(f"{PLANS_FOLDER}/")
    steps: List[Replace] = [lambda text: rename_chapter_in_plan(text, old_rel, new_rel)]
    if is_plan:
        steps.append(_file_name_replacer(old_rel, new_rel))
    names = _longer_names(workspace, old_rel, new_rel)
    replace = _mention_replacer(old_rel, new_rel, names) if is_plan or _is_chapter(workspace, old_rel) else None
    if replace:
        steps.append(replace)

    def rewritten(plan: str) -> bool:
        text = _read(workspace / plan)
        own = plan == old_rel and bool(_moved_chapters(text, old_rel, new_rel))
        return own or any(step(text) != text for step in steps)

    touched = []
    for plan in undecided:
        try:
            touched += [plan] if rewritten(plan) else []
        except (OSError, UnicodeError):
            continue  # A plan that can't be read isn't rewritten
    _refuse(touched)


def apply_mentions(storage: Any, old_rel: str, new_rel: str, chosen: Sequence[Tuple[str, int, str]]) -> Dict[str, Any]:
    """Updates the chosen (plan, line number, line as shown). A line that has changed since is skipped."""
    workspace = Path(storage.workspace_dir).resolve()
    replace = _mention_replacer(old_rel, new_rel, _longer_names(workspace, old_rel, new_rel))
    if replace is None:
        raise ValueError("These names don't have different chapter numbers.")
    _refuse(_undecided_plans() & {plan for plan, _line, _text in chosen})
    updated: List[str] = []
    done = 0
    failures = _Failures()
    for path in _plan_files(workspace):
        rel = f"{PLANS_FOLDER}/{path.name}"
        wanted = {line: text for plan, line, text in chosen if plan == rel}
        hits = failures.attempt(path, lambda: _update_lines(storage, path, rel, wanted, replace), 0) if wanted else 0
        updated += [rel] if hits else []
        done += hits
    return {"updated_plans": updated, "skipped": len(chosen) - done}


def _update_lines(storage: Any, path: Path, rel: str, wanted: Dict[int, str], replace: Replace) -> int:
    text = _read(path)
    lines = text.split("\n")
    hits = [n for n, shown in wanted.items() if 0 < n <= len(lines) and lines[n - 1].rstrip("\r") == shown]
    for n in hits:
        lines[n - 1] = replace(lines[n - 1])
    if hits:
        changed = "\n".join(lines)
        _write(path, changed)
        _update_index(storage, rel, parse_plan(rel, text).title, parse_plan(rel, changed).title)
    return len(hits)
