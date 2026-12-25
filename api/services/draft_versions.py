"""Copies of a chapter's earlier versions, kept in `outputs/drafts/`.

A new version is written over the chapter, and a revised plan can name the version it was made from. The
copies stay outside the story folders, so nothing that gathers established story ever reads them.
"""
from __future__ import annotations

import re
from datetime import datetime
from pathlib import Path
from typing import List, Tuple

from api.services.file_storage import storage

DRAFTS_ROOT = "outputs/drafts"
MAX_NAMED = 4
_NAMED = re.compile(r"outputs/drafts/[^\s`'\"<>()\[\]*,;]+?\.md\b")
_MARKDOWN_ESCAPE = re.compile(r"\\([\W_])")
_SCENE_BREAK = re.compile(r"^\s*(?:(?:\\?\*\s*){3,}|(?:-\s*){3,}|(?:\\?_\s*){3,}|(?:~\s*){3,}|\\?#)\s*$")


def _copy_stem(chapter: str) -> str:
    """`chapters/The end.md` is kept as `chapters/The-end-<time>.md`: no spaces, so a plan can name it."""
    return re.sub(r"[^\w./-]+", "-", chapter[:-3] if chapter.lower().endswith(".md") else chapter)


def save_version(chapter: str, text: str) -> str:
    """Keep `text` as an earlier version of `chapter`; returns its path. The same text is kept only once."""
    text = text.replace("\r\n", "\n")
    stem = Path(_copy_stem(chapter))
    folder = storage.workspace_dir / DRAFTS_ROOT / stem.parent
    folder.mkdir(parents=True, exist_ok=True)
    mine = re.compile(re.escape(stem.name) + r"-\d{8}-\d{6}(?:-\d+)?\.md")
    for kept in sorted(folder.iterdir()):
        if mine.fullmatch(kept.name) and kept.read_text(encoding="utf-8") == text:
            return _rel(stem, kept.name)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    name, n = f"{stem.name}-{stamp}.md", 2
    while (folder / name).exists():
        name, n = f"{stem.name}-{stamp}-{n}.md", n + 1
    with open(folder / name, "x", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    return _rel(stem, name)


def _rel(stem: Path, name: str) -> str:
    return (Path(DRAFTS_ROOT) / stem.parent / name).as_posix()


def named_versions(plan_text: str) -> List[str]:
    """The kept versions a plan names, that still exist."""
    root = (storage.workspace_dir / DRAFTS_ROOT).resolve()
    found: List[str] = []
    for rel in _NAMED.findall(_MARKDOWN_ESCAPE.sub(r"\1", plan_text)):
        path = (storage.workspace_dir / rel).resolve()
        if rel not in found and path.is_relative_to(root) and path.is_file():
            found.append(rel)
    return found[:MAX_NAMED]


def read_version(rel: str) -> str:
    """The text of a kept version from `named_versions`."""
    return (storage.workspace_dir / rel).read_text(encoding="utf-8")


def scenes(text: str) -> List[Tuple[int, str]]:
    """(words, first line) of each scene, in order. Headings aren't counted."""
    found: List[Tuple[int, str]] = []
    words, first = 0, ""
    for line in [*text.splitlines(), "***"]:
        if _SCENE_BREAK.match(line):
            if words:
                found.append((words, first))
            words, first = 0, ""
        elif line.strip() and not line.lstrip().startswith("#"):
            words += len(line.split())
            first = first or line.strip()
    return found
