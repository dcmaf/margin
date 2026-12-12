"""Export pipeline: load the chosen documents and the images they reference.

Everything here goes through the storage service's hardened resolvers
(`read_input_file` → `_safe_resolve`, `media_resolve`), so an export can only
ever read workspace documents and workspace/assets/ files. Remote image URLs
are left as links and never fetched (air-gapped by design).
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Protocol
from urllib.parse import unquote

from api.services.image_markdown import image_srcs

MAX_FILES = 500
MAX_TITLE = 200
DEFAULT_LANGUAGE = "en"
# BCP 47-shaped tag (en, en-US, pt-BR, zh-Hant-TW); anything else falls back.
_LANGUAGE_RE = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$")
# XML 1.0 forbids most C0 controls, lone surrogates and two noncharacters;
# strip them so EPUB/XHTML stays well-formed.
_CONTROL_RE = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_REMOTE_RE = re.compile(r"^(https?:|data:)", re.I)


class ExportError(ValueError):
    """Invalid export request (maps to HTTP 400)."""


class ExportStorage(Protocol):
    def list_input_files(self) -> List[Dict[str, Any]]: ...
    def read_input_file(self, path: str) -> str: ...
    def media_resolve(self, rel_path: str) -> Path: ...


@dataclass(frozen=True)
class Source:
    path: str
    text: str
    description: str = ""


@dataclass(frozen=True)
class Asset:
    """A referenced workspace image: `ref` is the normalized `assets/...` path."""
    ref: str
    path: Path

    @property
    def size(self) -> int:
        return self.path.stat().st_size


@dataclass
class AssetSet:
    assets: Dict[str, Asset] = field(default_factory=dict)
    warnings: List[str] = field(default_factory=list)


def normalize_text(text: str) -> str:
    """LF line endings and no XML-illegal control characters."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return _CONTROL_RE.sub("", text)


def clean_title(title: str) -> str:
    return _CONTROL_RE.sub("", " ".join((title or "").split()))[:MAX_TITLE]


def clean_language(tag: str) -> str:
    """A safe `lang` / `dc:language` value; invalid tags fall back to English."""
    tag = (tag or "").strip()
    return tag if _LANGUAGE_RE.match(tag) else DEFAULT_LANGUAGE


def normalize_asset_ref(src: str) -> Optional[str]:
    """`./assets/a.png`, `/assets/a.png` → `assets/a.png`; None if not local."""
    if not src or _REMOTE_RE.match(src):
        return None
    cleaned = unquote(src).replace("\\", "/")
    cleaned = re.sub(r"^\./", "", cleaned).lstrip("/")
    return cleaned if cleaned.startswith("assets/") else None


# ---------------------------------------------------------------------------
# Documents
# ---------------------------------------------------------------------------

def _listed_files(storage: ExportStorage) -> Dict[str, Dict[str, Any]]:
    return {f["path"]: f for f in storage.list_input_files() if f.get("path")}


def _validate_paths(paths: List[str], listed: Dict[str, Dict[str, Any]]) -> None:
    if not paths:
        raise ExportError("Select at least one file to export")
    if len(paths) > MAX_FILES:
        raise ExportError(f"Too many files (max {MAX_FILES})")
    if len(set(paths)) != len(paths):
        raise ExportError("A file is selected more than once")
    for p in paths:
        entry = listed.get(p)
        if entry is None or not p.lower().endswith(".md"):
            raise FileNotFoundError(f"File not found: {p}")
        if entry.get("deleted"):
            # read_input_file would quietly serve the baseline copy instead.
            raise ExportError(f"Cannot export a deleted file: {p}")


def load_sources(storage: ExportStorage, paths: List[str]) -> List[Source]:
    """Read the selected documents in order (LF-normalized)."""
    listed = _listed_files(storage)
    _validate_paths(paths, listed)
    return [Source(p, normalize_text(storage.read_input_file(p)),
                   listed[p].get("description") or "") for p in paths]


# ---------------------------------------------------------------------------
# Chapters and appendices
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class AppendixGroup:
    """One appendix: the selected files of a single workspace folder."""
    label: str           # "Appendix A"
    title: str           # "Characters"
    sources: List[Source]


@dataclass
class ExportPlan:
    chapters: List[Source]
    appendices: List[AppendixGroup] = field(default_factory=list)

    @property
    def all_sources(self) -> List[Source]:
        return self.chapters + [s for g in self.appendices for s in g.sources]

    def map(self, fn: Callable[[Source], Source]) -> "ExportPlan":
        """The same plan with every source transformed by `fn`."""
        return ExportPlan([fn(s) for s in self.chapters],
                          [AppendixGroup(g.label, g.title, [fn(s) for s in g.sources])
                           for g in self.appendices])


def appendix_letter(index: int) -> str:
    """0 → A … 25 → Z, 26 → AA (spreadsheet-style)."""
    letters = ""
    index += 1
    while index:
        index, rem = divmod(index - 1, 26)
        letters = chr(65 + rem) + letters
    return letters


def title_from_name(name: str) -> str:
    """A display title from a file or folder name.

    A name without whitespace ("the-storm", "act_one") uses hyphens and
    underscores as word separators, so they become spaces. A name that
    already has spaces ("Jean-Luc returns") keeps them as written. Only the
    first letter is capitalized; the rest keeps its case.
    """
    words = name.strip()
    if not re.search(r"\s", words):
        words = re.sub(r"[-_]+", " ", words).strip()
    return words[:1].upper() + words[1:]


def folder_title(folder: str) -> str:
    return title_from_name(folder.rstrip("/").split("/")[-1]) or "Other files"


def group_appendices(sources: List[Source]) -> List[AppendixGroup]:
    """Group by folder, in the order each folder first appears."""
    groups: Dict[str, List[Source]] = {}
    for s in sources:
        folder = s.path.rsplit("/", 1)[0] if "/" in s.path else ""
        groups.setdefault(folder, []).append(s)
    return [AppendixGroup(f"Appendix {appendix_letter(i)}", folder_title(folder), items)
            for i, (folder, items) in enumerate(groups.items())]


def load_plan(storage: ExportStorage, chapters: List[str], appendix: List[str]) -> ExportPlan:
    """Chapters, then appendix files grouped by folder. With no chapters the
    appendix files are simply the content (no divider pages)."""
    sources = load_sources(storage, list(chapters) + list(appendix))
    main, extra = sources[:len(chapters)], sources[len(chapters):]
    if not main:
        return ExportPlan(extra)
    return ExportPlan(main, group_appendices(extra))


# ---------------------------------------------------------------------------
# Assets
# ---------------------------------------------------------------------------

def _resolve_asset(storage: ExportStorage, ref: str) -> Optional[Path]:
    try:
        full = storage.media_resolve(ref)
    except ValueError:
        return None
    return full if full.is_file() else None


def collect_assets(storage: ExportStorage, sources: List[Source]) -> AssetSet:
    """The unique local images the sources reference; missing ones warn."""
    out = AssetSet()
    seen: set[str] = set()
    for source in sources:
        # markdown-it's own image list, so every image the renderers draw is
        # collected (or warned about), whatever Markdown form it uses.
        for src in image_srcs(source.text):
            ref = normalize_asset_ref(src)
            if ref is None or ref in seen:
                continue
            seen.add(ref)
            full = _resolve_asset(storage, ref)
            if full is None:
                out.warnings.append(f"Missing image: {ref}")
                continue
            out.assets[ref] = Asset(ref, full)
    return out


def estimate_bytes(sources: List[Source], assets: AssetSet, fmt: str) -> int:
    """Rough output size: text plus images (base64-inflated for HTML)."""
    text = sum(len(s.text.encode("utf-8")) for s in sources)
    images = sum(a.size for a in assets.assets.values())
    if fmt in ("html", "pdf"):
        images = images * 4 // 3
    return text + images
