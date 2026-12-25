"""Review thread changesets and workspace write lease (design 6.4, 7.1, 7.2, 12).

Storage layout per changeset (inside the git-ignored folder of its review run or planning thread,
see `thread_homes`; `run_id` below is that home's id):
    outputs/reviews/<run_id>/changesets/<changeset_id>/
        manifest.json
        before/<rel_path>
        after/<rel_path>

Write lease:
    Strictly one writing turn (`propose` or `apply`) runs against the workspace at a time.
    A second writing turn queues behind it and reports the active holder's label so the UI
    can show "Waiting for <issue> to finish". `discuss` turns bypass the lease completely.
"""
from __future__ import annotations

import asyncio
import copy
import difflib
import hashlib
import json
import os
import re
import shutil
import subprocess
import threading
import uuid
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, ContextManager, Dict, Iterator, List, Optional, Sequence, Tuple

from api.services import save_journal
from api.services.atomic_replace import replace_file
from api.services.file_storage import storage
from api.services.thread_homes import all_home_dirs, home_dir

CHANGESET_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$")
MAX_SNAPSHOT_BYTES = 1_500_000  # 1.5 MB per text file for in-memory pre-image caching
TEXT_EXTENSIONS = {
    ".md", ".markdown", ".txt", ".yaml", ".yml", ".json", ".toml", ".csv",
    ".html", ".css", ".js", ".ts", ".py",
}
SKIP_DIRS = {"outputs", ".git", ".margin-shadow", "node_modules", "__pycache__", ".venv", ".idea"}
LEASE_POLL_SECONDS = 0.05

_lock = threading.Lock()


class ChangesetNotFound(FileNotFoundError):
    """Raised when a changeset id does not exist in the current workspace."""


def validate_changeset_id(cs_id: str) -> str:
    if not cs_id or not CHANGESET_ID_RE.match(cs_id):
        raise ValueError("Invalid changeset id.")
    return cs_id


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _to_lf(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _sha1_bytes(data: bytes) -> str:
    return hashlib.sha1(data).hexdigest()


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(_to_lf(text))
        replace_file(tmp, path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


def _atomic_write_json(path: Path, payload: Any) -> None:
    _atomic_write_text(path, json.dumps(payload, indent=2, ensure_ascii=False) + "\n")


def _read_json(path: Path) -> Optional[Dict[str, Any]]:
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else None
    except (OSError, json.JSONDecodeError):
        return None


def _rel_safe(rel_path: str) -> str:
    clean = (rel_path or "").replace("\\", "/").lstrip("/")
    if not clean or ".." in Path(clean).parts or ":" in clean:
        raise ValueError(f"Unsafe relative path: {rel_path!r}")
    return clean


def _changesets_root(run_id: str) -> Path:
    return home_dir(run_id) / "changesets"


def _changeset_dir(run_id: str, cs_id: str) -> Path:
    validate_changeset_id(cs_id)
    root = _changesets_root(run_id).resolve()
    target = (root / cs_id).resolve()
    if target.parent != root:
        raise ValueError("Invalid changeset id.")
    return target


def find_changeset_dir(cs_id: str, run_id: Optional[str] = None) -> Tuple[str, Path]:
    """Locate a changeset directory by id (optionally scoped to run_id)."""
    validate_changeset_id(cs_id)
    if run_id:
        folder = _changeset_dir(run_id, cs_id)
        if (folder / "manifest.json").is_file():
            return run_id, folder
        raise ChangesetNotFound(cs_id)
    for home in reversed(all_home_dirs()):
        cand = home / "changesets" / cs_id
        if (cand / "manifest.json").is_file():
            return home.name, cand
    raise ChangesetNotFound(cs_id)


# ---------------------------------------------------------------------------
# Workspace write lease (design 6.4)
# ---------------------------------------------------------------------------

@dataclass
class LeaseTicket:
    thread_id: str
    label: str
    released: bool = False


class WorkspaceWriteLease:
    """FIFO single-writer lease for `propose` and `apply` review thread turns."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._queue: deque[LeaseTicket] = deque()
        self._grants = 0  # times a ticket has reached the head of the queue

    def take(self, thread_id: str, label: str) -> LeaseTicket:
        ticket = LeaseTicket(thread_id=thread_id, label=label or "another thread")
        with self._lock:
            self._queue.append(ticket)
            if len(self._queue) == 1:
                self._grants += 1
        return ticket

    def grants(self) -> int:
        """Monotonic count of leases granted so far."""
        with self._lock:
            return self._grants

    def is_held(self) -> bool:
        with self._lock:
            return bool(self._queue)

    def try_acquire(self, ticket: LeaseTicket) -> bool:
        with self._lock:
            if ticket.released:
                return False
            return bool(self._queue) and self._queue[0] is ticket

    def holder_label(self) -> Optional[str]:
        with self._lock:
            return self._queue[0].label if self._queue else None

    def position(self, ticket: LeaseTicket) -> int:
        with self._lock:
            for idx, item in enumerate(self._queue):
                if item is ticket:
                    return idx
            return 0

    def release(self, ticket: LeaseTicket) -> None:
        with self._lock:
            if ticket.released:
                return
            ticket.released = True
            was_head = bool(self._queue) and self._queue[0] is ticket
            try:
                self._queue.remove(ticket)
            except ValueError:
                return
            if was_head and self._queue:
                self._grants += 1

    def clear(self) -> None:
        with self._lock:
            for t in self._queue:
                t.released = True
            self._queue.clear()


workspace_write_lease = WorkspaceWriteLease()


async def wait_for_write_lease(
    ticket: LeaseTicket,
    stop_event: threading.Event,
    is_disconnected=None,
):
    """Async generator yielding `waiting_lease` status events until the ticket is at head."""
    last_holder: Optional[str] = None
    while not workspace_write_lease.try_acquire(ticket):
        if stop_event.is_set() or (is_disconnected and await is_disconnected()):
            stop_event.set()
            return
        holder = workspace_write_lease.holder_label() or "another thread"
        if holder != last_holder:
            last_holder = holder
            yield {
                "status": "waiting_lease",
                "holder": holder,
                "position": workspace_write_lease.position(ticket),
                "message": f"Waiting for {holder} to finish...",
            }
        await asyncio.sleep(LEASE_POLL_SECONDS)


class WorkspaceBusy(RuntimeError):
    """Another turn is changing files."""


@contextmanager
def exclusive_write(label: str) -> Iterator[None]:
    """The write lease for a short change, without waiting in line: WorkspaceBusy when it is taken."""
    ticket = workspace_write_lease.take(label, label)
    try:
        if not workspace_write_lease.try_acquire(ticket):
            raise WorkspaceBusy("A conversation is changing files. Try again when it has finished.")
        yield
    finally:
        workspace_write_lease.release(ticket)


# ---------------------------------------------------------------------------
# Paragraph diffing & three-way merge (design 7.2)
# ---------------------------------------------------------------------------

def split_paras(text: str) -> List[str]:
    """Split LF-normalized text into paragraph blocks (normalizing trailing newline)."""
    norm = _to_lf(text or "").rstrip("\n")
    if not norm:
        return []
    return norm.split("\n\n")


def compute_hunks(before: str, after: str, initial_status: str = "pending") -> Tuple[List[Dict[str, Any]], str]:
    """Compute paragraph-aligned diff hunks and a compact human summary."""
    b_paras = split_paras(before)
    a_paras = split_paras(after)
    sm = difflib.SequenceMatcher(None, b_paras, a_paras, autojunk=False)
    hunks: List[Dict[str, Any]] = []
    summary_parts: List[str] = []
    idx = 0
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            continue
        idx += 1
        hunk_id = f"h{idx}"
        before_text = "\n\n".join(b_paras[i1:i2])
        after_text = "\n\n".join(a_paras[j1:j2])
        hunks.append({
            "id": hunk_id,
            "op": tag,  # "replace" | "insert" | "delete"
            "before_start": i1,
            "before_end": i2,
            "after_start": j1,
            "after_end": j2,
            "before_text": before_text,
            "after_text": after_text,
            "status": initial_status,
        })
        if tag == "replace":
            span = f"¶{i1 + 1}" if i2 - i1 == 1 else f"¶{i1 + 1}–¶{i2}"
            summary_parts.append(f"{span} replaced")
        elif tag == "insert":
            count = j2 - j1
            summary_parts.append(f"{count} ¶ added" if count > 1 else f"¶{j1 + 1} added")
        elif tag == "delete":
            span = f"¶{i1 + 1}" if i2 - i1 == 1 else f"¶{i1 + 1}–¶{i2}"
            summary_parts.append(f"{span} deleted")
    summary = ", ".join(summary_parts[:4]) + ("…" if len(summary_parts) > 4 else "")
    if not summary:
        summary = "no text changes"
    return hunks, summary


def reconstruct_from_hunks(before: str, after: str, accepted_hunk_ids: set[str]) -> str:
    """Reconstruct file content applying only the hunks whose id is in `accepted_hunk_ids`."""
    b_paras = split_paras(before)
    a_paras = split_paras(after)
    sm = difflib.SequenceMatcher(None, b_paras, a_paras, autojunk=False)
    out: List[str] = []
    idx = 0
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            out.extend(b_paras[i1:i2])
            continue
        idx += 1
        hunk_id = f"h{idx}"
        if hunk_id in accepted_hunk_ids:
            out.extend(a_paras[j1:j2])
        else:
            out.extend(b_paras[i1:i2])
    return "\n\n".join(out)


def three_way_merge(base: str, ours: str, theirs: str) -> str:
    """Paragraph-level three-way merge preserving non-overlapping edits from both sides.

    When rejecting a changeset: pass `base=after`, `ours=current_disk`, `theirs=before`
    so later edits made by the author or another thread survive the revert.
    """
    base_n, ours_n, theirs_n = _to_lf(base), _to_lf(ours), _to_lf(theirs)
    if ours_n == base_n:
        return theirs_n
    if theirs_n == base_n:
        return ours_n
    if ours_n == theirs_n:
        return ours_n

    b = split_paras(base_n)
    o = split_paras(ours_n)
    t = split_paras(theirs_n)

    # Map base indices to edits from ours and theirs
    sm_o = difflib.SequenceMatcher(None, b, o, autojunk=False)
    sm_t = difflib.SequenceMatcher(None, b, t, autojunk=False)
    o_ops = [op for op in sm_o.get_opcodes() if op[0] != "equal"]
    t_ops = [op for op in sm_t.get_opcodes() if op[0] != "equal"]

    # Index changes by base span; merge non-overlapping spans, prefer `theirs` on direct overlap
    events: List[Tuple[int, int, str, List[str]]] = []
    for tag, i1, i2, j1, j2 in t_ops:
        events.append((i1, i2, "theirs", t[j1:j2]))
    for tag, i1, i2, j1, j2 in o_ops:
        overlaps = any(
            not (i2 <= ti1 or i1 >= ti2) or (i1 == i2 == ti1 == ti2)
            for ti1, ti2, _, _ in events
        )
        if not overlaps:
            events.append((i1, i2, "ours", o[j1:j2]))

    events.sort(key=lambda e: (e[0], e[1]))
    merged: List[str] = []
    cursor = 0
    for i1, i2, _src, repl in events:
        if i1 > cursor:
            merged.extend(b[cursor:i1])
        merged.extend(repl)
        cursor = max(cursor, i2)
    if cursor < len(b):
        merged.extend(b[cursor:])
    return "\n\n".join(merged)


# ---------------------------------------------------------------------------
# 4-step changeset capture (design 7.1)
# ---------------------------------------------------------------------------

def _is_text_file(path: Path) -> bool:
    return path.suffix.lower() in TEXT_EXTENSIONS


def _walk_workspace_files(workspace: Path) -> Dict[str, Tuple[int, int, str]]:
    """Snapshot `{rel_posix: (mtime_ns, size, sha1)}` excluding outputs/ and dotfiles."""
    snap: Dict[str, Tuple[int, int, str]] = {}
    root = workspace.resolve()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [
            d for d in dirnames
            if d not in SKIP_DIRS and not d.startswith(".")
        ]
        for fname in filenames:
            if fname.startswith("."):
                continue
            full = Path(dirpath) / fname
            if not _is_text_file(full):
                continue
            try:
                st = full.stat()
                if st.st_size > MAX_SNAPSHOT_BYTES:
                    continue
                data = full.read_bytes()
                rel = full.relative_to(root).as_posix()
                snap[rel] = (st.st_mtime_ns, st.st_size, _sha1_bytes(data))
            except OSError:
                continue
    return snap


def _fallback_preimage(workspace: Path, rel_path: str) -> str:
    """Fallback pre-image lookup via git index/HEAD or non-git .margin-shadow (design 7.1)."""
    git = shutil.which("git")
    for rev in (f":{rel_path}", f"HEAD:{rel_path}") if git else ():
        try:
            proc = subprocess.run(
                [git, "show", rev],
                cwd=str(workspace),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=3,
            )
            if proc.returncode == 0:
                return _to_lf(proc.stdout)
        except (OSError, subprocess.TimeoutExpired, ValueError) as e:
            print(f"[Changesets] git pre-image lookup failed: {type(e).__name__}")
    shadow = workspace / ".margin-shadow" / rel_path
    if shadow.is_file():
        try:
            return _to_lf(shadow.read_text(encoding="utf-8", errors="replace"))
        except OSError:
            pass
    return ""


@dataclass
class ChangesetCapture:
    workspace: Path
    before_snap: Dict[str, Tuple[int, int, str]] = field(default_factory=dict)
    preimages: Dict[str, str] = field(default_factory=dict)
    journal_mark: int = 0
    lease_grants_before: int = 0
    lease_held_before: bool = False

    def snapshot_before(self) -> None:
        """Step 1: record mtime/size/sha1 and cache small text pre-images for exact diff capture."""
        self.journal_mark = save_journal.mark()
        self.lease_grants_before = workspace_write_lease.grants()
        self.lease_held_before = workspace_write_lease.is_held()
        self.before_snap = _walk_workspace_files(self.workspace)
        root = self.workspace.resolve()
        for rel in self.before_snap:
            try:
                self.preimages[rel] = _to_lf((root / rel).read_text(encoding="utf-8", errors="replace"))
            except OSError:
                pass

    def _rel_of(self, raw_path: Optional[str]) -> Optional[str]:
        """Workspace-relative POSIX path for an absolute or relative path, or None if outside."""
        if not raw_path:
            return None
        candidate = str(raw_path).replace("\\", "/")
        try:
            p = Path(candidate)
            if p.is_absolute():
                return p.resolve().relative_to(self.workspace.resolve()).as_posix()
            return _rel_safe(candidate)
        except (ValueError, OSError):
            return None

    def on_write_tool(self, raw_path: Optional[str]) -> None:
        """Step 2: ensure pre-image is cached the first time a write tool touches a path."""
        rel = self._rel_of(raw_path)
        if rel is None:
            return
        if rel in self.preimages or rel not in self.before_snap:
            return
        full = self.workspace.resolve() / rel
        if full.is_file():
            try:
                data = full.read_bytes()
                if _sha1_bytes(data) == self.before_snap[rel][2]:
                    self.preimages[rel] = _to_lf(data.decode("utf-8", errors="replace"))
            except OSError:
                pass

    def lease_overlapped(self) -> bool:
        """True when another thread held the write lease at any point since the snapshot."""
        return (
            self.lease_held_before
            or workspace_write_lease.is_held()
            or workspace_write_lease.grants() != self.lease_grants_before
        )

    def _discount_own_saves(self, edits: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Drop or trim edits whose text Margin itself saved since the snapshot (author autosaves)."""
        root = self.workspace.resolve()
        kept: List[Dict[str, Any]] = []
        for edit in edits:
            if edit["kind"] not in ("modified", "created"):
                kept.append(edit)
                continue
            saved = save_journal.last_since(root / edit["path"], self.journal_mark)
            if saved is None:
                kept.append(edit)
            elif saved != save_journal.normalise(edit["after"]):
                kept.append({**edit, "kind": "modified", "before": saved})
        return kept

    def _only_reported(self, edits: List[Dict[str, Any]], written_paths: Sequence[str]) -> List[Dict[str, Any]]:
        """Keep only edits on paths the agent reported writing (used when a writing turn overlapped)."""
        reported = {os.path.normcase(r) for r in (self._rel_of(p) for p in written_paths) if r}
        return [
            e for e in edits
            if os.path.normcase(e["path"]) in reported
            or (e.get("from_path") and os.path.normcase(e["from_path"]) in reported)
        ]

    def capture_after(
        self,
        run_id: str,
        issue_id: str,
        turn: int,
        mode: str,
        auto_accept: bool = False,
        *,
        exclude_own_saves: bool = False,
        written_paths: Sequence[str] = (),
    ) -> Optional[Dict[str, Any]]:
        """Step 3 & 4: rescan workspace, detect changes/renames, persist changeset.

        `exclude_own_saves` (Discuss turns, which hold no lease) drops text Margin itself saved since
        the snapshot, so only the agent's part is recorded. If a writing turn overlapped, only
        `written_paths` (the files the agent reported writing) are recorded.
        """
        after_snap = _walk_workspace_files(self.workspace)
        root = self.workspace.resolve()

        before_keys = set(self.before_snap.keys())
        after_keys = set(after_snap.keys())
        created = sorted(after_keys - before_keys)
        deleted = sorted(before_keys - after_keys)
        modified = sorted(
            k for k in (before_keys & after_keys)
            if self.before_snap[k][2] != after_snap[k][2]
        )

        # Detect renames by matching sha1 between deleted and created files
        renames: List[Tuple[str, str]] = []
        del_by_hash: Dict[str, List[str]] = {}
        for d in deleted:
            del_by_hash.setdefault(self.before_snap[d][2], []).append(d)
        matched_created: set[str] = set()
        matched_deleted: set[str] = set()
        for c in created:
            h = after_snap[c][2]
            cands = del_by_hash.get(h)
            if cands:
                old = cands.pop(0)
                renames.append((old, c))
                matched_created.add(c)
                matched_deleted.add(old)
        created = [c for c in created if c not in matched_created]
        deleted = [d for d in deleted if d not in matched_deleted]

        if not (modified or created or deleted or renames):
            return None

        edits: List[Dict[str, Any]] = []
        for rel in modified:
            before_text = self.preimages.get(rel)
            if before_text is None:
                before_text = _fallback_preimage(root, rel)
            after_text = _to_lf((root / rel).read_text(encoding="utf-8", errors="replace"))
            if before_text == after_text:
                continue
            edits.append({"path": rel, "kind": "modified", "before": before_text, "after": after_text})
        for rel in created:
            after_text = _to_lf((root / rel).read_text(encoding="utf-8", errors="replace"))
            edits.append({"path": rel, "kind": "created", "before": "", "after": after_text})
        for rel in deleted:
            before_text = self.preimages.get(rel)
            if before_text is None:
                before_text = _fallback_preimage(root, rel)
            edits.append({"path": rel, "kind": "deleted", "before": before_text, "after": ""})
        for old_rel, new_rel in renames:
            text = _to_lf((root / new_rel).read_text(encoding="utf-8", errors="replace"))
            edits.append({
                "path": new_rel,
                "from_path": old_rel,
                "kind": "renamed",
                "before": text,
                "after": text,
            })

        if exclude_own_saves:
            edits = self._discount_own_saves(edits)
            if self.lease_overlapped():
                edits = self._only_reported(edits, written_paths)
        if not edits:
            return None
        return persist_changeset(run_id, issue_id, turn, mode, edits, auto_accept=auto_accept)


def persist_changeset(
    run_id: str,
    issue_id: str,
    turn: int,
    mode: str,
    edits: Sequence[Dict[str, Any]],
    auto_accept: bool = False,
    extra: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Write `manifest.json`, `before/...`, and `after/...` under `outputs/reviews/<run_id>/changesets/<id>/`."""
    cs_id = f"cs_{uuid.uuid4().hex[:10]}"
    initial_status = "accepted" if (mode == "apply" and auto_accept) else "pending"
    folder = _changeset_dir(run_id, cs_id)
    before_root = folder / "before"
    after_root = folder / "after"

    file_entries: List[Dict[str, Any]] = []
    for item in edits:
        rel = _rel_safe(item["path"])
        kind = item.get("kind", "modified")
        before_text = _to_lf(item.get("before") or "")
        after_text = _to_lf(item.get("after") or "")
        if kind != "created":
            _atomic_write_text(before_root / rel, before_text)
        if kind != "deleted":
            _atomic_write_text(after_root / rel, after_text)
            save_journal.record(storage.workspace_dir / rel, after_text)
        hunks, summary = compute_hunks(before_text, after_text, initial_status=initial_status)
        if kind == "renamed":
            summary = f"renamed from {item.get('from_path', '')}"
        elif kind == "created":
            summary = f"created ({len(split_paras(after_text))} ¶)"
        elif kind == "deleted":
            summary = "deleted"
        entry: Dict[str, Any] = {
            "path": rel,
            "kind": kind,
            "status": initial_status,
            "summary": summary,
            "hunks": hunks,
        }
        if item.get("from_path"):
            entry["from_path"] = _rel_safe(item["from_path"])
        file_entries.append(entry)

    manifest = {
        "id": cs_id,
        "run_id": run_id,
        "issue_id": issue_id,
        "turn": turn,
        "mode": mode,
        "created_at": _now_iso(),
        "status": initial_status,
        "files": file_entries,
        **(extra or {}),
    }
    with _lock:
        _atomic_write_json(folder / "manifest.json", manifest)
    return manifest


def create_from_edits(
    run_id: str,
    issue_id: str,
    turn: int,
    mode: str,
    file_edits: Dict[str, Tuple[str, str]],
    auto_accept: bool = False,
) -> Dict[str, Any]:
    """Write edited files to workspace and persist a changeset (used by endpoint splice)."""
    edits: List[Dict[str, Any]] = []
    for rel, (before_text, after_text) in file_edits.items():
        clean = _rel_safe(rel)
        storage.update_input_file(clean, _to_lf(after_text))
        edits.append({"path": clean, "kind": "modified", "before": before_text, "after": after_text})
    return persist_changeset(run_id, issue_id, turn, mode, edits, auto_accept=auto_accept)


# ---------------------------------------------------------------------------
# Reading, listing & resolving changesets (design 7.2, 13)
# ---------------------------------------------------------------------------

def _read_image(folder: Path, side: str, rel: str) -> str:
    p = folder / side / rel
    if not p.is_file():
        return ""
    try:
        return _to_lf(p.read_text(encoding="utf-8", errors="replace"))
    except OSError:
        return ""


def get_changeset(cs_id: str, run_id: Optional[str] = None) -> Dict[str, Any]:
    """Return `{manifest, files: [{path, before, after, current, ...}]}` for ChangesetDiffModal."""
    resolved_run_id, folder = find_changeset_dir(cs_id, run_id)
    manifest = _read_json(folder / "manifest.json")
    if not manifest:
        raise ChangesetNotFound(cs_id)
    manifest = effective_manifest(folder, manifest)
    ws = storage.workspace_dir.resolve()
    files_detail: List[Dict[str, Any]] = []
    for f in manifest.get("files") or []:
        rel = f["path"]
        before = _read_image(folder, "before", rel)
        after = _read_image(folder, "after", rel)
        disk_path = ws / rel
        current = _to_lf(disk_path.read_text(encoding="utf-8", errors="replace")) if disk_path.is_file() else ""
        files_detail.append({
            **f,
            "before": before,
            "after": after,
            "current": current,
        })
    return {
        "run_id": resolved_run_id,
        "manifest": manifest,
        "files": files_detail,
    }


def list_changesets(run_id: str) -> List[Dict[str, Any]]:
    root = _changesets_root(run_id)
    if not root.is_dir():
        return []
    out: List[Dict[str, Any]] = []
    for sub in sorted(root.iterdir()):
        if not sub.is_dir():
            continue
        m = _read_json(sub / "manifest.json")
        if m:
            out.append(effective_manifest(sub, m))
    out.sort(key=lambda x: x.get("created_at") or "")
    return out


def list_pending_changeset_files() -> List[Dict[str, Any]]:
    """Pending changeset file paths across all review runs and planning threads (for CommitDialog)."""
    pending: List[Dict[str, Any]] = []
    for run_folder in all_home_dirs():
        cs_root = run_folder / "changesets"
        if not cs_root.is_dir():
            continue
        for sub in sorted(cs_root.iterdir()):
            m = _read_json(sub / "manifest.json")
            if not m or m.get("status") not in ("pending", "partial"):
                continue
            m = effective_manifest(sub, m)
            if m.get("status") not in ("pending", "partial"):
                continue
            for f in m.get("files") or []:
                if f.get("status") in ("pending", "partial"):
                    pending.append({
                        "path": f["path"],
                        "changeset_id": m["id"],
                        "run_id": m.get("run_id") or run_folder.name,
                        "issue_id": m.get("issue_id") or "",
                    })
    return pending


def _aggregate_status(statuses: Sequence[str]) -> str:
    unique = set(statuses)
    if not unique:
        return "accepted"
    if unique == {"accepted"}:
        return "accepted"
    if unique == {"rejected"}:
        return "rejected"
    if unique == {"pending"}:
        return "pending"
    return "partial"


# ---------------------------------------------------------------------------
# Superseded changes: an undecided change whose text was rewritten since it was proposed
# ---------------------------------------------------------------------------

SUPERSEDED = "superseded"


def _contains_run(paras: Sequence[str], run: Sequence[str]) -> bool:
    n = len(run)
    return any(list(paras[i:i + n]) == list(run) for i in range(len(paras) - n + 1))


def _disk_text(rel: str) -> Optional[str]:
    try:
        path = storage._safe_resolve(rel)
    except (ValueError, PermissionError):
        return None
    if not path.is_file():
        return None
    return _to_lf(path.read_text(encoding="utf-8", errors="replace"))


def read_text(path: str) -> Optional[str]:
    """A workspace file's text now, with LF line ends; None when there is no such file."""
    return _disk_text(_rel_safe(path))


def _file_superseded(f: Dict[str, Any], current: Optional[str], after: str) -> bool:
    """A created file rewritten since, or a deleted file that is back, has moved on."""
    kind = f.get("kind", "modified")
    if kind == "created":
        return current is not None and current.rstrip("\n") != after.rstrip("\n")
    if kind == "deleted":
        return current is not None
    return False


def _superseded_units(folder: Path, f: Dict[str, Any]) -> Tuple[bool, set]:
    """(whole file superseded, ids of superseded hunks) among the file's undecided changes.

    A pending hunk is superseded once the paragraphs it wrote are no longer in the file: a later
    turn or the author rewrote them. Accepting or rejecting it would then overwrite the newer text.
    """
    rel = f["path"]
    kind = f.get("kind", "modified")
    hunks = f.get("hunks") or []
    if kind == "renamed" or not (f.get("status") in ("pending", "partial") or any(h.get("status") == "pending" for h in hunks)):
        return False, set()
    current = _disk_text(rel)
    if kind in ("created", "deleted"):
        whole = f.get("status") == "pending" and _file_superseded(f, current, _read_image(folder, "after", rel))
        return whole, ({h["id"] for h in hunks if h.get("status") == "pending"} if whole else set())
    paras = split_paras(current or "")
    gone = {
        h["id"] for h in hunks
        if h.get("status") == "pending" and h.get("after_text")
        and not _contains_run(paras, split_paras(h["after_text"]))
    }
    return False, gone


def _aggregate_effective(statuses: Sequence[str]) -> str:
    rest = [s for s in statuses if s != SUPERSEDED]
    if statuses and not rest:
        return SUPERSEDED
    return _aggregate_status(rest)


def effective_manifest(folder: Path, manifest: Dict[str, Any]) -> Dict[str, Any]:
    """The manifest as the author should see it, with superseded changes marked as such.

    Computed from the file on disk each time and never stored, so a change whose text comes back
    (the later turn was rejected) is undecided again.
    """
    view = copy.deepcopy(manifest)
    for f in view.get("files") or []:
        whole, hunk_ids = _superseded_units(folder, f)
        hunks = f.get("hunks") or []
        for h in hunks:
            if h["id"] in hunk_ids:
                h["status"] = SUPERSEDED
        if whole:
            f["status"] = SUPERSEDED
        elif hunks:
            f["status"] = _aggregate_effective([h["status"] for h in hunks])
    view["status"] = _aggregate_effective([f["status"] for f in (view.get("files") or [])])
    return view


def _write_workspace_file(rel: str, content: str) -> None:
    """Write or recreate a workspace file safely inside workspace_dir with LF endings."""
    target = storage._safe_resolve(rel)
    target.parent.mkdir(parents=True, exist_ok=True)
    text = _to_lf(content or "")
    if text and not text.endswith("\n"):
        text += "\n"
    _atomic_write_text(target, text)
    save_journal.record(target, text)


def resolve_changeset(
    cs_id: str,
    accept: bool,
    files: Optional[Sequence[str]] = None,
    hunks: Optional[Sequence[str]] = None,
    run_id: Optional[str] = None,
    keep_rejected: bool = False,
) -> Dict[str, Any]:
    """Accept or reject an entire changeset, selected files, or selected hunks (design 7.2, 13).

    `keep_rejected` ("Accept remaining"): accepting leaves hunks and files the author already
    rejected as they are, instead of accepting them again.

    Uses a delta three-way merge from the previous applied state to the newly desired state against
    current disk text, so both reject->accept toggles and later author edits survive cleanly.
    """
    with _lock:
        resolved_run_id, folder = find_changeset_dir(cs_id, run_id)
        manifest = _read_json(folder / "manifest.json")
        if not manifest:
            raise ChangesetNotFound(cs_id)
        _refuse_batch_fix(manifest)

        target_files = {_rel_safe(f) for f in files} if files is not None else None
        target_hunks = set(hunks) if hunks is not None else None
        new_status = "accepted" if accept else "rejected"
        updated_files: List[Dict[str, str]] = []

        for f in manifest.get("files") or []:
            rel = f["path"]
            if target_files is not None and rel not in target_files:
                continue
            if keep_rejected and accept and f.get("status") == "rejected":
                continue
            # Superseded changes stay undecided on file and untouched on disk (see effective_manifest)
            whole_superseded, superseded_ids = _superseded_units(folder, f)
            if whole_superseded:
                continue
            kind = f.get("kind", "modified")
            before = _read_image(folder, "before", rel)
            after = _read_image(folder, "after", rel)
            file_hunks = f.get("hunks") or []

            # Compute previous desired state BEFORE mutating hunk/file statuses
            prev_status = f.get("status", "pending")
            prev_kept_ids = {h["id"] for h in file_hunks if h.get("status") != "rejected"}
            prev_desired = (
                reconstruct_from_hunks(before, after, prev_kept_ids)
                if file_hunks
                else (before if prev_status == "rejected" else after)
            )

            # Update hunk/file statuses
            if file_hunks:
                for h in file_hunks:
                    if h["id"] in superseded_ids:
                        continue
                    if keep_rejected and accept and h.get("status") == "rejected":
                        continue
                    if target_hunks is None or h["id"] in target_hunks:
                        h["status"] = new_status
                f["status"] = _aggregate_status([h["status"] for h in file_hunks])
            else:
                if target_hunks is None or len(target_hunks) > 0:
                    f["status"] = new_status

            # Sync workspace disk content for this file via confined _safe_resolve
            disk_path = storage._safe_resolve(rel)
            current = _to_lf(disk_path.read_text(encoding="utf-8", errors="replace")) if disk_path.is_file() else ""

            if kind == "created":
                if f["status"] == "rejected":
                    if disk_path.is_file():
                        disk_path.unlink()
                    updated_files.append({"path": rel, "before": current, "after": ""})
                elif f["status"] == "accepted" and not disk_path.is_file():
                    _write_workspace_file(rel, after)
                    updated_files.append({"path": rel, "before": "", "after": after})
            elif kind == "deleted":
                if f["status"] == "rejected":
                    _write_workspace_file(rel, before)
                    updated_files.append({"path": rel, "before": "", "after": before})
                elif f["status"] == "accepted" and disk_path.is_file():
                    disk_path.unlink()
                    updated_files.append({"path": rel, "before": current, "after": ""})
            elif kind == "renamed":
                from_rel = f.get("from_path")
                if from_rel:
                    from_path = storage._safe_resolve(from_rel)
                    if f["status"] == "rejected" and disk_path.is_file() and not from_path.exists():
                        from_path.parent.mkdir(parents=True, exist_ok=True)
                        replace_file(disk_path, from_path)
                        updated_files.append({"path": from_rel, "before": "", "after": current})
                    elif f["status"] == "accepted" and from_path.is_file() and not disk_path.exists():
                        disk_path.parent.mkdir(parents=True, exist_ok=True)
                        replace_file(from_path, disk_path)
                        updated_files.append({"path": rel, "before": "", "after": current})
            else:
                next_kept_ids = {h["id"] for h in file_hunks if h.get("status") != "rejected"}
                next_desired = (
                    reconstruct_from_hunks(before, after, next_kept_ids)
                    if file_hunks
                    else (before if f["status"] == "rejected" else after)
                )
                # Delta three-way merge: base = prev_desired, ours = current disk, theirs = next_desired
                merged = three_way_merge(prev_desired, current, next_desired)
                if merged.rstrip("\n") != current.rstrip("\n"):
                    _write_workspace_file(rel, merged)
                    updated_files.append({"path": rel, "before": current, "after": merged})

        manifest["status"] = _aggregate_status([f["status"] for f in (manifest.get("files") or [])])
        _atomic_write_json(folder / "manifest.json", manifest)
        return {
            "run_id": resolved_run_id,
            "manifest": effective_manifest(folder, manifest),
            "updated_files": updated_files,
        }


MAX_HUNK_EDIT_CHARS = 200_000


def _replace_after_paragraphs(after: str, start: int, end: int, text: str) -> str:
    """The after-image with paragraphs [start, end) replaced by `text` (its own paragraphs)."""
    paras = split_paras(after)
    paras[start:end] = split_paras(text)
    return "\n\n".join(paras)


def _carry_statuses(old_hunks: Sequence[Dict[str, Any]], new_hunks: List[Dict[str, Any]],
                    edited: Dict[str, Any]) -> None:
    """Give recomputed hunks the decisions of the hunks they replace (matched by their place in
    the before text). The edited hunk is wanted again, so a rejected one becomes pending."""
    by_place = {(h["before_start"], h["before_end"]): h.get("status", "pending") for h in old_hunks}
    edited_place = (edited["before_start"], edited["before_end"])
    for h in new_hunks:
        place = (h["before_start"], h["before_end"])
        status = by_place.get(place, "pending")
        if place == edited_place and status == "rejected":
            status = "pending"
        h["status"] = status


def edit_hunk(cs_id: str, rel_path: str, hunk_id: str, text: str, run_id: Optional[str] = None) -> Dict[str, Any]:
    """Replace one hunk's proposed text with the author's own wording (design 7.2).

    The changeset's after-image takes the new text, the hunks are recomputed (other hunks keep their
    accept/reject decisions), and the workspace file follows by the same three-way merge as resolving,
    so the author's other edits to the file survive. Returns the same shape as `resolve_changeset`.
    """
    text = _to_lf(text or "").strip("\n")
    if len(text) > MAX_HUNK_EDIT_CHARS:
        raise ValueError("The edited text is too long.")
    with _lock:
        resolved_run_id, folder = find_changeset_dir(cs_id, run_id)
        manifest = _read_json(folder / "manifest.json")
        if not manifest:
            raise ChangesetNotFound(cs_id)
        _refuse_batch_fix(manifest)
        rel = _rel_safe(rel_path)
        entry = next((f for f in manifest.get("files") or [] if f.get("path") == rel), None)
        if entry is None:
            raise ValueError("That file is not part of this changeset.")
        if entry.get("kind", "modified") != "modified":
            raise ValueError("Only changes to an existing file can be edited.")
        old_hunks = entry.get("hunks") or []
        hunk = next((h for h in old_hunks if h.get("id") == hunk_id), None)
        if hunk is None:
            raise ValueError("That change is not part of this file.")

        before = _read_image(folder, "before", rel)
        after = _read_image(folder, "after", rel)
        new_after = _replace_after_paragraphs(after, hunk["after_start"], hunk["after_end"], text)
        new_hunks, summary = compute_hunks(before, new_after)
        _carry_statuses(old_hunks, new_hunks, hunk)

        prev_desired = reconstruct_from_hunks(before, after, {h["id"] for h in old_hunks if h.get("status") != "rejected"})
        next_desired = reconstruct_from_hunks(before, new_after, {h["id"] for h in new_hunks if h.get("status") != "rejected"})
        disk_path = storage._safe_resolve(rel)
        current = _to_lf(disk_path.read_text(encoding="utf-8", errors="replace")) if disk_path.is_file() else ""
        merged = three_way_merge(prev_desired, current, next_desired)
        updated_files: List[Dict[str, str]] = []
        if merged.rstrip("\n") != current.rstrip("\n"):
            _write_workspace_file(rel, merged)
            updated_files.append({"path": rel, "before": current, "after": merged})

        _atomic_write_text(folder / "after" / rel, new_after + "\n" if new_after else "")
        entry.update({"hunks": new_hunks, "summary": summary,
                      "status": _aggregate_status([h["status"] for h in new_hunks])})
        manifest["status"] = _aggregate_status([f["status"] for f in manifest.get("files") or []])
        _atomic_write_json(folder / "manifest.json", manifest)
        return {"run_id": resolved_run_id, "manifest": manifest, "updated_files": updated_files}


# ---------------------------------------------------------------------------
# Fixes applied in a batch (docs/design/review-automation.md, section 2)
# ---------------------------------------------------------------------------

def _refuse_batch_fix(manifest: Dict[str, Any]) -> None:
    if manifest.get("batch_id"):
        raise ValueError("This fix was applied with others. Undo it from the list of applied fixes.")


def apply_fix(run_id: str, issue_id: str, path: str, before: str, after: str, extra: Dict[str, Any]) -> Dict[str, Any]:
    """Write one fix and record it as an accepted changeset. Nothing is changed when recording it fails."""
    rel = _rel_safe(path)
    _write_workspace_file(rel, after)
    try:
        return persist_changeset(run_id, issue_id, 0, "apply", [{"path": rel, "kind": "modified", "before": before, "after": after}],
                                 auto_accept=True, extra=extra)
    except OSError:
        _write_workspace_file(rel, before)
        raise


@dataclass
class UndoResult:
    manifest: Dict[str, Any]
    updated_files: List[Dict[str, str]] = field(default_factory=list)
    #: The paragraph as it is now and as it was before the fix, when it was edited since
    conflict: Optional[Dict[str, str]] = None


@dataclass(frozen=True)
class _Place:
    """Paragraphs [start, end) of the current text, where a fix was made."""
    start: int
    end: int
    edited: bool


def _paragraph_ops(old: List[str], new: List[str]) -> List[Tuple[str, int, int, int, int]]:
    """The edits from `old` to `new`; neighbouring paragraphs that were each edited count one by one."""
    out: List[Tuple[str, int, int, int, int]] = []
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, old, new, autojunk=False).get_opcodes():
        if tag == "replace" and i2 - i1 == j2 - j1:
            out.extend((tag, i1 + k, i1 + k + 1, j1 + k, j1 + k + 1) for k in range(i2 - i1))
        else:
            out.append((tag, i1, i2, j1, j2))
    return out


def _place_now(fixed: List[str], current: List[str], start: int, end: int) -> _Place:
    """Where paragraphs [start, end) of `fixed` are in `current`, and whether they were edited. When a
    fix removed whole paragraphs, start == end is the point between their neighbours."""
    ops = _paragraph_ops(fixed, current)
    for tag, i1, i2, j1, _j2 in ops:
        if tag == "equal" and i1 <= start and end <= i2 and (start < end or i1 < start < i2):
            return _Place(j1 + start - i1, j1 + end - i1, False)
    if start == end:
        touching = [op for op in ops if op[0] != "equal" and op[1] <= start <= op[2]]
        if not any(op[1] < start < op[2] or op[1] == op[2] for op in touching):
            at = next((j2 for _tag, _i1, i2, _j1, j2 in ops if i2 == start), 0)
            return _Place(at, at, False)
    else:
        touching = [op for op in ops if op[0] != "equal" and op[1] < end and op[2] > start]
    lo, hi = min(start, *(op[1] for op in touching)), max(end, *(op[2] for op in touching))
    return _Place(_index_now(ops, lo, first=True), _index_now(ops, hi, first=False), True)


def _index_now(ops: Sequence[Tuple[str, int, int, int, int]], at: int, first: bool) -> int:
    """The current index of a boundary between paragraphs, before (`first`) or after what was added there."""
    found = [j1 + at - i1 if tag == "equal" else (j1 if at == i1 else j2)
             for tag, i1, i2, j1, j2 in ops if i1 <= at <= i2 and (tag == "equal" or at in (i1, i2))]
    found += [j2 for tag, i1, i2, _j1, j2 in ops if tag == "insert" and i1 == at]
    return (min if first else max)(found, default=0)


def _changed_part(before: List[str], after: List[str]) -> Tuple[int, int, int]:
    """The one run of paragraphs a fix changed: its start in both, its end in `before` and its end in `after`."""
    limit = min(len(before), len(after))
    start = next((i for i in range(limit) if before[i] != after[i]), limit)
    same = next((i for i in range(limit - start) if before[-1 - i] != after[-1 - i]), limit - start)
    return start, len(before) - same, len(after) - same


def undo_fix(run_id: str, cs_id: str, around: Callable[[Dict[str, Any]], ContextManager[None]]) -> UndoResult:
    """Put back what one fix of a batch replaced. Text edited since is never overwritten: the result
    then has both versions and nothing is written. Everything is written inside `around(manifest)`."""
    with _lock:
        _, folder = find_changeset_dir(cs_id, run_id)
        manifest = _read_json(folder / "manifest.json")
        if not manifest or not manifest.get("batch_id"):
            raise ChangesetNotFound(cs_id)
        if manifest.get("status") == "rejected":
            return UndoResult(manifest)
        entry = manifest["files"][0]
        rel = entry["path"]
        text = _disk_text(rel)
        if text is None:
            raise FileNotFoundError(rel)
        original, fixed = split_paras(_read_image(folder, "before", rel)), split_paras(_read_image(folder, "after", rel))
        # Not the stored hunks: a paragraph like its neighbour makes two of one change
        start, old_end, new_end = _changed_part(original, fixed)
        current = split_paras(text)
        place = _place_now(fixed, current, start, new_end)
        old, now = original[start:old_end], current[place.start:place.end]
        if place.edited and now != old:
            return UndoResult(manifest, conflict={"now": "\n\n".join(now), "before": "\n\n".join(old)})
        current[place.start:place.end] = old
        restored = "\n\n".join(current)
        with around(manifest):
            updated = _write_undone(folder, manifest, rel, text, restored)
        return UndoResult(manifest, updated)


def _write_undone(folder: Path, manifest: Dict[str, Any], rel: str, text: str, restored: str) -> List[Dict[str, str]]:
    """Write the chapter and the record; the chapter is put back when the record can't be written."""
    changed = restored != "\n\n".join(split_paras(text))
    if changed:
        _write_workspace_file(rel, restored)
    entry = manifest["files"][0]
    for part in (entry, *(entry.get("hunks") or []), manifest):
        part["status"] = "rejected"
    try:
        _atomic_write_json(folder / "manifest.json", manifest)
    except OSError:
        if changed:
            _write_workspace_file(rel, text)
        raise
    return [{"path": rel, "before": text, "after": restored + "\n"}] if changed else []


def record_rename_in_changesets(old_path: str, new_path: str) -> None:
    """Update pending/partial changesets (and their before/after image paths) on document rename (design 7.2)."""
    old_rel = _rel_safe(old_path)
    new_rel = _rel_safe(new_path)
    with _lock:
        for run_folder in all_home_dirs():
            cs_root = run_folder / "changesets"
            if not cs_root.is_dir():
                continue
            for sub in cs_root.iterdir():
                m_path = sub / "manifest.json"
                manifest = _read_json(m_path)
                # An applied fix of a batch can still be undone, so it follows the file too
                if not manifest or not (manifest.get("status") in ("pending", "partial") or manifest.get("batch_id")):
                    continue
                changed = False
                for f in manifest.get("files") or []:
                    if f.get("path") == old_rel:
                        for side in ("before", "after"):
                            old_img = sub / side / old_rel
                            new_img = sub / side / new_rel
                            if old_img.is_file():
                                new_img.parent.mkdir(parents=True, exist_ok=True)
                                replace_file(old_img, new_img)
                        f["from_path"] = f.get("from_path") or old_rel
                        f["path"] = new_rel
                        changed = True
                if changed:
                    _atomic_write_json(m_path, manifest)
