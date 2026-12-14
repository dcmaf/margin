"""Scene-level keyword search over workspace documents (SQLite FTS5 + BM25).

Pure, stdlib-only module so both the FastAPI app and the standalone MCP bridge
(`margin_mcp_server.py`) can import it. Nothing here touches the network or
an LLM; sanitizing results for a harness is the caller's job.

Documents are split into scenes (headings and scene-break lines such as
`***` or `* * *`), long scenes are windowed at paragraph boundaries, and each
chunk is indexed with porter stemming so "argued" also matches "argue".

The index is refreshed incrementally on every search: files whose mtime/size
changed are re-hashed, and only files whose content hash changed are
re-chunked. Deleted files drop out. There is no save hook to keep in sync.
"""

from __future__ import annotations

import hashlib
import re
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Sequence, Tuple

from api.services.folder_rules import NON_STORY_FOLDERS, is_plan_path

INDEX_SCHEMA_VERSION = 1
MAX_CHUNK_CHARS = 3000
MAX_RESULTS = 25
_SQLITE_TIMEOUT_S = 10.0

_HEADING_RE = re.compile(r"^#{1,6}\s+(.+?)\s*#*\s*$")
# A line that is only a scene-break marker: ***, * * *, ---, ___, ~~~, #, ⁂, §
_BREAK_RE = re.compile(r"^\s*(?:(?:[*\-_~]\s*){3,}|#|⁂|§)\s*$")
_QUERY_TOKEN_RE = re.compile(r"\w+", re.UNICODE)
_NATURAL_SPLIT_RE = re.compile(r"(\d+)")


@dataclass(frozen=True)
class Scene:
    """One searchable chunk of a document. Lines are 1-based and inclusive."""
    ordinal: int
    heading: str
    start_line: int
    end_line: int
    text: str


@dataclass(frozen=True)
class SearchHit:
    path: str
    ordinal: int
    heading: str
    start_line: int
    end_line: int
    score: float
    snippet: str

    def to_dict(self) -> Dict[str, object]:
        return {
            "path": self.path,
            "scene": self.ordinal,
            "heading": self.heading,
            "lines": f"{self.start_line}-{self.end_line}",
            "score": round(self.score, 3),
            "snippet": self.snippet,
        }


# ---------------------------------------------------------------------------
# Chunking (pure)
# ---------------------------------------------------------------------------

def _flush_lines(lines: List[Tuple[int, str]], heading: str) -> List[Tuple[str, int, int, str]]:
    """Turn buffered (line_no, text) pairs into (heading, start, end, text) windows."""
    while lines and not lines[0][1].strip():
        lines = lines[1:]
    while lines and not lines[-1][1].strip():
        lines = lines[:-1]
    if not lines:
        return []
    windows: List[Tuple[str, int, int, str]] = []
    buf: List[Tuple[int, str]] = []
    size = 0
    for line_no, text in lines:
        at_paragraph_break = not text.strip()
        if at_paragraph_break and size >= MAX_CHUNK_CHARS and buf:
            windows.append(_window(heading, buf))
            buf, size = [], 0
            continue
        if not buf and at_paragraph_break:
            continue
        buf.append((line_no, text))
        size += len(text) + 1
    if buf:
        windows.append(_window(heading, buf))
    return windows


def _window(heading: str, buf: List[Tuple[int, str]]) -> Tuple[str, int, int, str]:
    return heading, buf[0][0], buf[-1][0], "\n".join(t for _, t in buf).strip()


def split_scenes(text: str) -> List[Scene]:
    """Split Markdown prose into scenes at headings and scene-break lines.

    A heading starts a new scene and labels it; a break line ends the current
    scene and the next one inherits the last heading. Scenes longer than
    MAX_CHUNK_CHARS are windowed at blank lines (a single giant paragraph
    stays whole rather than being cut mid-sentence).
    """
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    raw: List[Tuple[str, int, int, str]] = []
    heading = ""
    buf: List[Tuple[int, str]] = []
    for line_no, line in enumerate(text.split("\n"), start=1):
        heading_match = _HEADING_RE.match(line)
        if heading_match or _BREAK_RE.match(line):
            raw.extend(_flush_lines(buf, heading))
            buf = []
            if heading_match:
                heading = heading_match.group(1).strip()
            continue
        buf.append((line_no, line))
    raw.extend(_flush_lines(buf, heading))
    return [
        Scene(ordinal=i, heading=h, start_line=s, end_line=e, text=t)
        for i, (h, s, e, t) in enumerate(raw, start=1)
    ]


def build_match_query(query: str) -> str:
    """Turn free text into a safe FTS5 MATCH expression.

    Every word is double-quoted, so FTS5 operators typed by the caller
    (NEAR, AND, *, :, parentheses, stray quotes) are treated as plain words.
    Terms are OR-ed: BM25 already rewards scenes that match more of them.
    Returns "" when the query has no searchable words.
    """
    tokens = _QUERY_TOKEN_RE.findall(query or "")
    seen: Dict[str, None] = {}
    for tok in tokens:
        seen.setdefault(tok.lower(), None)
    return " OR ".join(f'"{tok}"' for tok in seen)


def natural_key(rel_path: str) -> Tuple[object, ...]:
    """Sort key where 'ch2' < 'ch10'. Case-sensitive by design (Linux parity)."""
    return tuple(int(p) if p.isdigit() else p for p in _NATURAL_SPLIT_RE.split(rel_path))


def is_manifest_rel_path(rel_path: str) -> bool:
    p = Path(rel_path)
    if p.suffix.lower() != ".md":
        return False
    if p.name.upper() == "MANIFEST.MD":
        return True
    return bool(p.parent.name) and p.stem.upper() == p.parent.name.upper()


def collect_documents(
    workspace: Path,
    is_blocked: Optional[Callable[[str], bool]] = None,
) -> Dict[str, Path]:
    """Map workspace-relative POSIX paths to files that should be searchable.

    Skips dot-prefixed paths, manifests (served separately), files at the
    workspace root, the outputs/assets/prompts folders, and anything the
    caller's `is_blocked` rejects (e.g. ignored_ref_files).
    """
    docs: Dict[str, Path] = {}
    for f in workspace.rglob("*.md"):
        rel_parts = f.relative_to(workspace).parts
        if len(rel_parts) < 2 or rel_parts[0].lower() in NON_STORY_FOLDERS:
            continue
        if any(part.startswith(".") for part in rel_parts):
            continue
        rel = "/".join(rel_parts)
        if is_manifest_rel_path(rel):
            continue
        if is_blocked is not None and is_blocked(rel):
            continue
        docs[rel] = f
    return docs


# ---------------------------------------------------------------------------
# Index (SQLite FTS5)
# ---------------------------------------------------------------------------

@dataclass
class RefreshStats:
    indexed_files: int = 0
    reindexed: int = 0
    removed: int = 0


class SceneIndex:
    """Persistent BM25 scene index stored in a single SQLite file."""

    def __init__(self, db_path: Path):
        self.db_path = Path(db_path)

    def _connect(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.db_path), timeout=_SQLITE_TIMEOUT_S)
        self._ensure_schema(conn)
        return conn

    @staticmethod
    def _ensure_schema(conn: sqlite3.Connection) -> None:
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        if version == INDEX_SCHEMA_VERSION:
            return
        try:
            with conn:
                conn.execute("DROP TABLE IF EXISTS files")
                conn.execute("DROP TABLE IF EXISTS scenes")
                conn.execute(
                    "CREATE TABLE files (path TEXT PRIMARY KEY, mtime_ns INTEGER, "
                    "size INTEGER, sha256 TEXT)"
                )
                conn.execute(
                    "CREATE VIRTUAL TABLE scenes USING fts5("
                    "path UNINDEXED, ordinal UNINDEXED, start_line UNINDEXED, "
                    "end_line UNINDEXED, heading, body, "
                    "tokenize='porter unicode61 remove_diacritics 2')"
                )
                conn.execute(f"PRAGMA user_version = {INDEX_SCHEMA_VERSION}")
        except sqlite3.OperationalError as e:
            raise RuntimeError(f"Scene search needs SQLite FTS5, which this Python build lacks: {e}") from e

    def refresh(self, docs: Dict[str, Path]) -> RefreshStats:
        """Bring the index in line with `docs` (rel path -> file)."""
        stats = RefreshStats(indexed_files=len(docs))
        with closing(self._connect()) as conn, conn:
            known = {
                row[0]: (row[1], row[2], row[3])
                for row in conn.execute("SELECT path, mtime_ns, size, sha256 FROM files")
            }
            for rel in set(known) - set(docs):
                self._drop_file(conn, rel)
                stats.removed += 1
            for rel, path in docs.items():
                if self._refresh_file(conn, rel, path, known.get(rel)):
                    stats.reindexed += 1
        return stats

    def _refresh_file(
        self,
        conn: sqlite3.Connection,
        rel: str,
        path: Path,
        known: Optional[Tuple[int, int, str]],
    ) -> bool:
        try:
            st = path.stat()
        except FileNotFoundError:
            return False
        if known and known[0] == st.st_mtime_ns and known[1] == st.st_size:
            return False
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return False
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        if known and known[2] == digest:
            conn.execute(
                "UPDATE files SET mtime_ns = ?, size = ? WHERE path = ?",
                (st.st_mtime_ns, st.st_size, rel),
            )
            return False
        self._drop_file(conn, rel)
        conn.executemany(
            "INSERT INTO scenes (path, ordinal, start_line, end_line, heading, body) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            [(rel, s.ordinal, s.start_line, s.end_line, s.heading, s.text) for s in split_scenes(text)],
        )
        conn.execute(
            "INSERT INTO files (path, mtime_ns, size, sha256) VALUES (?, ?, ?, ?)",
            (rel, st.st_mtime_ns, st.st_size, digest),
        )
        return True

    @staticmethod
    def _drop_file(conn: sqlite3.Connection, rel: str) -> None:
        conn.execute("DELETE FROM scenes WHERE path = ?", (rel,))
        conn.execute("DELETE FROM files WHERE path = ?", (rel,))

    def search(
        self,
        query: str,
        limit: int = 8,
        folders: Optional[Sequence[str]] = None,
        up_to: Optional[str] = None,
    ) -> List[SearchHit]:
        """Rank scenes by BM25 (headings weighted 2x over body text).

        `folders` limits hits to those top-level folders. `up_to` names a
        document (e.g. "chapters/ch12.md"): scenes from *later* documents in
        the same folder are dropped, so continuity lookups don't surface
        events the story hasn't reached yet. Other folders are unaffected.
        Plans describe story not yet written, so they need `folders=["plans"]`.
        """
        match = build_match_query(query)
        if not match:
            return []
        limit = max(1, min(int(limit), MAX_RESULTS))
        with closing(self._connect()) as conn:
            rows = conn.execute(
                "SELECT path, ordinal, start_line, end_line, heading, "
                "bm25(scenes, 0, 0, 0, 0, 2.0, 1.0) AS rank, "
                "snippet(scenes, 5, '**', '**', ' … ', 40) "
                "FROM scenes WHERE scenes MATCH ? ORDER BY rank",
                (match,),
            ).fetchall()
        hits = (
            SearchHit(path=r[0], ordinal=int(r[1]), start_line=int(r[2]), end_line=int(r[3]),
                      heading=r[4], score=-float(r[5]), snippet=r[6])
            for r in rows
        )
        return list(_take(_filter_hits(hits, folders, up_to), limit))


def _filter_hits(
    hits: Iterable[SearchHit],
    folders: Optional[Sequence[str]],
    up_to: Optional[str],
) -> Iterable[SearchHit]:
    folder_set = {f.strip("/").replace("\\", "/") for f in folders or [] if f.strip("/")}
    cutoff_folder, cutoff_key = _cutoff(up_to)
    for hit in hits:
        top = hit.path.split("/", 1)[0]
        if folder_set and top not in folder_set:
            continue
        if not folder_set and is_plan_path(hit.path):
            continue
        if cutoff_folder is not None and top == cutoff_folder and natural_key(hit.path) > cutoff_key:
            continue
        yield hit


def _cutoff(up_to: Optional[str]) -> Tuple[Optional[str], Tuple[object, ...]]:
    clean = (up_to or "").replace("\\", "/").strip().strip("/")
    if "/" not in clean:
        return None, ()
    return clean.split("/", 1)[0], natural_key(clean)


def _take(items: Iterable[SearchHit], n: int) -> Iterable[SearchHit]:
    for i, item in enumerate(items):
        if i >= n:
            return
        yield item
