"""Variant groups: which generated images replaced each other in one spot.

The manuscript only stores an image's current path, and the image history
is capped (and records no link for Re-imagine), so the lineage lives in its
own file beside the assets: ``assets/generated/variants.json``. It is never
trimmed. A group is found by any member's path, so nothing extra is written
into the Markdown and copy/paste/undo keep working.

    {"version": 1,
     "groups": {"g_<hex>": {"variants": [
         {"path": "assets/generated/a.png", "kind": "generate", "prompt": "…",
          "style": null, "provider": "local_comfyui", "model": null,
          "parent": null, "created": "…"}, …]}},
     "detached": ["assets/generated/b.png"]}

Order is creation order — what the editor's stepper walks. `parent` keeps
the image each variant came from for any future branching view.

Files go missing (deleted by hand, removed by another tool, a pruned
history). Every operation that is given an `exists` check heals the file:
variants whose image is gone are dropped from their group, and a group
left with fewer than two members is dissolved. The image the caller is
looking at is always kept, so a document that still points at a missing
file can find a surviving variant to switch to. When no member of a group
exists at all, the group is left untouched — that is far more likely an
unreachable assets folder than every file deleted.

`detached` lists images the user took out of a group. The image history
still links them, so without the list the next lookup would rebuild the
group from history and bring them back.
"""
from __future__ import annotations

import json
import os
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional

FILE_NAME = "variants.json"

#: Kinds of variant: first text-to-image run, an edit of another image
#: (Imagine again), a fresh generation that replaced one (Re-imagine), or
#: an image whose origin is unknown (uploaded, or history pruned).
KINDS = ("generate", "edit", "reimagine", "original")

_META_KEYS = ("prompt", "style", "provider", "model", "seed")

# One lock per process is enough: the API is the only writer.
_LOCK = threading.Lock()


#: File types a variant can be. Anything else (variants.json itself, temp
#: files) is never recorded as a variant and never deleted as one.
IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".gif")

#: The only folder whose files a variant removal may delete.
GENERATED_PREFIX = "assets/generated/"


def normalize_path(path: Optional[str]) -> str:
    return (path or "").replace("\\", "/").strip()


def is_image_path(path: Optional[str]) -> bool:
    """True for a workspace-relative `assets/...` path with an image
    extension and no traversal or hidden parts. Says nothing about whether
    the file exists."""
    p = normalize_path(path)
    if not p.startswith("assets/") or not p.lower().endswith(IMAGE_EXTENSIONS):
        return False
    return not any(part in ("", "..") or part.startswith(".") for part in p.split("/"))


#: Says whether a variant's image file is still on disk.
ExistsCheck = Callable[[str], bool]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class VariantStore:
    def __init__(self, file_path: Path):
        self.file_path = Path(file_path)

    # ── persistence ────────────────────────────────────────────────────

    @staticmethod
    def _checked(data: Any) -> Dict[str, Any]:
        """`data` when it has the documented shape; ValueError otherwise."""
        groups = data.get("groups") if isinstance(data, dict) else None
        if not isinstance(groups, dict):
            raise ValueError("unexpected content")
        for group in groups.values():
            variants = group.get("variants") if isinstance(group, dict) else None
            if not isinstance(variants, list) or not all(isinstance(v, dict) for v in variants):
                raise ValueError("unexpected group content")
        if not isinstance(data.get("detached", []), list):
            raise ValueError("unexpected detached list")
        return data

    def _load(self) -> Dict[str, Any]:
        """The stored groups. A read error (a locked file) is raised, not
        treated as damage: the file itself may be fine."""
        try:
            with open(self.file_path, "r", encoding="utf-8") as f:
                return self._checked(json.load(f))
        except FileNotFoundError:
            pass
        except ValueError as e:  # JSONDecodeError and UnicodeDecodeError are ValueErrors
            self._set_aside(e)
        return {"version": 1, "groups": {}}

    def _set_aside(self, reason: ValueError) -> None:
        """Keep a damaged file beside the new one, so the lineage can be
        recovered by hand and is never silently overwritten."""
        backup = self.file_path.with_suffix(f".corrupt-{uuid.uuid4().hex[:8]}.json")
        try:
            os.replace(self.file_path, backup)
        except OSError as move_err:
            # Can't set it aside: refuse to continue rather than let the
            # next save overwrite the only copy.
            raise RuntimeError("variants.json is unreadable and could not be backed up") from move_err
        print(f"variants.json was unreadable ({reason}); moved to {backup.name}")

    def _save(self, data: Dict[str, Any]) -> None:
        self.file_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.file_path.with_name(f".{self.file_path.name}.{uuid.uuid4().hex[:8]}.tmp")
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
            os.replace(tmp, self.file_path)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise

    @staticmethod
    def _find(data: Dict[str, Any], path: str) -> Optional[str]:
        for gid, group in data["groups"].items():
            for v in group.get("variants") or []:
                if v.get("path") == path:
                    return gid
        return None

    @staticmethod
    def _prune_missing(data: Dict[str, Any], gid: str, keep: Iterable[str],
                       exists: Optional[ExistsCheck]) -> bool:
        """Drop variants of group `gid` whose file is gone (never the paths
        in `keep`); dissolve the group when fewer than two remain. Returns
        True when `data` changed. A group with no surviving file at all is
        left alone (see the module docstring)."""
        group = data["groups"].get(gid)
        if exists is None or group is None:
            return False
        keep = set(keep)
        variants = group.get("variants") or []
        on_disk = [exists(v.get("path") or "") for v in variants]
        if all(on_disk) or not any(on_disk):
            return False
        present = [v for v, ok in zip(variants, on_disk) if ok or v.get("path") in keep]
        if len(present) == len(variants):
            return False
        if len(present) < 2:
            del data["groups"][gid]
        else:
            group["variants"] = present
        return True

    # ── backfill from the image history ────────────────────────────────

    @staticmethod
    def _variant_from_log(entry: Dict[str, Any], kind: Optional[str] = None) -> Dict[str, Any]:
        ref = normalize_path(entry.get("reference_path")) or None
        v = {
            "path": normalize_path(entry.get("path")),
            "kind": kind or ("edit" if ref else "generate"),
            "parent": ref,
            "created": entry.get("timestamp") or _now(),
        }
        for k in _META_KEYS:
            if entry.get(k) is not None:
                v[k] = entry.get(k)
        return v

    def _backfill(self, data: Dict[str, Any], path: str, logs: Iterable[Dict[str, Any]],
                  exists: Optional[ExistsCheck] = None) -> Optional[str]:
        """Build a group from surviving history: every logged run linked to
        `path` through "edited from" references. Re-imagine replacements
        made before groups existed recorded no link and can't be found.
        Images the user detached are never grouped again this way."""
        detached = set(data.get("detached") or [])
        if path in detached:
            return None
        by_path: Dict[str, Dict[str, Any]] = {}
        neighbours: Dict[str, set] = {}
        for e in logs:
            if not isinstance(e, dict):
                continue
            p = normalize_path(e.get("path"))
            if not p:
                continue
            by_path[p] = e
            ref = normalize_path(e.get("reference_path"))
            if ref:
                neighbours.setdefault(p, set()).add(ref)
                neighbours.setdefault(ref, set()).add(p)
        if path not in neighbours:
            return None
        seen, stack = set(), [path]
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            stack.extend(neighbours.get(cur, ()))
        # Members already grouped elsewhere stay where they are, and files
        # the history remembers but the disk no longer has are left out.
        members = [p for p in seen if self._find(data, p) is None and p not in detached
                   and (p == path or exists is None or exists(p))]
        if len(members) < 2:
            return None
        variants = []
        for p in members:
            if p in by_path:
                variants.append(self._variant_from_log(by_path[p]))
            else:
                variants.append({"path": p, "kind": "original", "parent": None, "created": ""})
        variants.sort(key=lambda v: v.get("created") or "")
        gid = f"g_{uuid.uuid4().hex}"
        data["groups"][gid] = {"variants": variants}
        return gid

    # ── public API ─────────────────────────────────────────────────────

    def group_for(self, path: str, logs: Iterable[Dict[str, Any]] = (),
                  exists: Optional[ExistsCheck] = None) -> Optional[Dict[str, Any]]:
        """The group containing `path` (rebuilt from history on first
        lookup), as {"id", "variants", "index"}; None when it has none.
        With `exists`, variants whose file is gone (other than `path`)
        are dropped from the group first."""
        path = normalize_path(path)
        if not path:
            return None
        with _LOCK:
            data = self._load()
            gid = self._find(data, path)
            changed = False
            if gid is not None and self._prune_missing(data, gid, [path], exists):
                changed = True
                gid = self._find(data, path)
            if gid is None:
                gid = self._backfill(data, path, logs, exists)
                changed = changed or gid is not None
            if changed:
                self._save(data)
            return self._view(data, gid, path) if gid is not None else None

    def record(self, replaces: str, new_path: str, *, reference_path: Optional[str],
               meta: Dict[str, Any], logs: Iterable[Dict[str, Any]] = (),
               exists: Optional[ExistsCheck] = None) -> Dict[str, Any]:
        """Add `new_path` to the group of the image it replaces, starting a
        group (old image first) when there is none. With `exists`, the
        group sheds variants whose file is gone before the new one joins."""
        replaces = normalize_path(replaces)
        new_path = normalize_path(new_path)
        if not is_image_path(replaces) or not is_image_path(new_path):
            raise ValueError("Variants must be image files under assets/")
        ref = normalize_path(reference_path) or None
        with _LOCK:
            data = self._load()
            gid = self._find(data, replaces)
            if gid is not None and self._prune_missing(data, gid, [replaces, new_path], exists):
                gid = self._find(data, replaces)
            if gid is None:
                gid = self._backfill(data, replaces, logs, exists)
            if gid is None:
                first = None
                for e in logs:
                    if isinstance(e, dict) and normalize_path(e.get("path")) == replaces:
                        first = self._variant_from_log(e)
                if first is None:
                    first = {"path": replaces, "kind": "original", "parent": None, "created": _now()}
                gid = f"g_{uuid.uuid4().hex}"
                data["groups"][gid] = {"variants": [first]}
            variant = {
                "path": new_path,
                "kind": "edit" if ref else "reimagine",
                "parent": ref or replaces,
                "created": _now(),
            }
            for k in _META_KEYS:
                if meta.get(k) is not None:
                    variant[k] = meta[k]
            group = data["groups"][gid]
            group["variants"] = [v for v in group["variants"] if v.get("path") != new_path] + [variant]
            self._save(data)
            return self._view(data, gid, new_path)

    def remove(self, paths: Iterable[str]) -> List[str]:
        """Take paths out of their groups (groups left with one member are
        dissolved), and keep history from putting them back. Returns the
        paths actually removed."""
        wanted = {normalize_path(p) for p in paths if normalize_path(p)}
        removed: List[str] = []
        with _LOCK:
            data = self._load()
            for gid in list(data["groups"].keys()):
                group = data["groups"][gid]
                kept = []
                for v in group.get("variants") or []:
                    if v.get("path") in wanted:
                        removed.append(v["path"])
                    else:
                        kept.append(v)
                if len(kept) < 2:
                    del data["groups"][gid]
                else:
                    group["variants"] = kept
            if removed:
                data["detached"] = sorted({*(data.get("detached") or []), *removed})
                self._save(data)
        return removed

    def members(self, path: str) -> List[str]:
        path = normalize_path(path)
        with _LOCK:
            data = self._load()
            gid = self._find(data, path)
            if gid is None:
                return []
            return [v["path"] for v in data["groups"][gid]["variants"]]

    def _view(self, data: Dict[str, Any], gid: str, current: str) -> Dict[str, Any]:
        variants = [dict(v) for v in data["groups"][gid]["variants"]]
        index = next((i for i, v in enumerate(variants) if v.get("path") == current), -1)
        return {"id": gid, "variants": variants, "index": index}
