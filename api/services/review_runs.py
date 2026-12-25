"""Review run persistence under `<workspace>/outputs/reviews/` (design 12).

    outputs/reviews/index.json
    outputs/reviews/<run_id>/run.json | issues.json | summary.md | telemetry/stages.json

Every path is derived from the active workspace (`storage.workspace_dir`) and a validated
run id; nothing here accepts a path from a client. Writes are atomic (temp file + replace)
with LF line endings.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
import threading
import uuid
from glob import escape as glob_escape
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Dict, List, Optional, Tuple

from api.services.atomic_replace import replace_file
from api.services.file_storage import storage

RUN_ID_RE = re.compile(r"^[A-Za-z0-9_\-]{1,80}$")
ISSUE_ID_RE = re.compile(r"^[A-Za-z0-9_\-.:]{1,120}$")
#: A chapter's leading number: "0207" in 0207-after.md, but nothing in 0207b.md.
_CHAPTER_NUMBER = re.compile(r"\d+(?![0-9A-Za-z])")
ISSUE_STATUSES = ("pending", "in_discussion", "applied", "resolved", "dismissed", "stale", "affected")
OPEN_STATUSES = ("pending", "in_discussion", "stale", "affected")
PLACEMENTS = ("queue", "held")
RUN_STATUSES = ("running", "complete", "stopped", "failed")
ISSUE_KINDS = ("span", "passage", "chapter", "cross_file")
RISK_LEVELS = ("low", "medium", "high")
SUGGESTION_ACTIONS = ("replace", "cut", "discuss")  # an issue without one (older runs) is a `replace`
PATCHABLE_FIELDS = (
    "status", "placement", "resolution", "suggested_replacement", "anchors", "history", "history_index", "thread_id",
    "diagnosis", "title", "severity", "parent_issue_id", "affected_by_issue_id", "metric",
    "suggestion_action", "suggestion_reason", "suggestion_error", "cut_context", "risk_override",
)
RUN_META_FIELDS = (
    "run_id", "template_id", "template_name", "template_source", "template_hash", "target", "scope",
    "author_focus", "show", "min_severity", "depth", "tier", "notes", "harness", "harness_session_id",
    "created_at", "status", "prompt_override", "focus_sections",
)
MAX_SUMMARY_CHARS = 200_000

_lock = threading.RLock()


class RunNotFound(FileNotFoundError):
    """No run (or issue) with that id in the active workspace."""


class RunBusy(RuntimeError):
    """The run is still running and cannot be deleted."""

# Issue-thread ai_logs are named `thr_{run_id}__{issue_id}.json` (double underscore after the run id).
# Run ids may themselves contain `_` (even `__`), so `_run_log_files` also excludes logs that belong
# to another, longer run id sharing the prefix.
THREAD_LOG_PREFIX = "thr_"
THREAD_LOG_SEP = "__"


# ---------------------------------------------------------------------------
# Paths and atomic I/O
# ---------------------------------------------------------------------------

def validate_run_id(run_id: str) -> str:
    if not isinstance(run_id, str) or not RUN_ID_RE.match(run_id):
        raise ValueError("Invalid run id")
    return run_id


def reviews_root() -> Path:
    return storage.workspace_dir / "outputs" / "reviews"


def run_dir(run_id: str) -> Path:
    """The run's folder, confined to outputs/reviews/ (ValueError otherwise)."""
    validate_run_id(run_id)
    root = reviews_root().resolve()
    path = (root / run_id).resolve()
    if path.parent != root:
        raise ValueError("Access denied")
    workspace = storage.workspace_dir.resolve()
    if any(part.startswith(".") for part in path.relative_to(workspace).parts):
        raise ValueError("Access denied")
    return path


def _write_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
        replace_file(tmp, path)
    except OSError:
        Path(tmp).unlink(missing_ok=True)
        raise


def _write_json(path: Path, data: Any) -> None:
    _write_atomic(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def _read_json(path: Path, default: Any) -> Any:
    if not path.is_file():
        return default
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError) as exc:
        print(f"review_runs: could not read {path.name}: {exc}")
        return default


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ---------------------------------------------------------------------------
# Renamed chapters
# ---------------------------------------------------------------------------

def _posix(rel: Any) -> str:
    return str(rel or "").replace("\\", "/")


def _chapter_now(rel: Any) -> Any:
    """`rel`, or the file it seems to have become: the only one in its folder with the same number, when
    `rel` itself is gone. For runs saved before a rename was recorded in them, or renamed outside Margin."""
    path = PurePosixPath(_posix(rel))
    numbered = _CHAPTER_NUMBER.match(path.name)
    if not numbered or path.is_absolute() or ".." in path.parts or (storage.workspace_dir / path).is_file():
        return rel
    folder = storage.workspace_dir / path.parent
    if not folder.is_dir():
        return rel
    number = numbered.group()
    same = [f.name for f in folder.glob(f"{number}*.md") if (m := _CHAPTER_NUMBER.match(f.name)) and m.group() == number]
    return (path.parent / same[0]).as_posix() if len(same) == 1 else rel


def _point_issues(issues: Dict[str, List[Dict[str, Any]]], now: Callable[[Any], Any]) -> bool:
    """Replace every file the issues name with `now(file)`; whether anything changed."""
    named = [(issue, "chapter") for key in PLACEMENTS for issue in issues[key]]
    named += [(a, "file") for issue, _ in list(named) for a in issue.get("anchors") or [] if isinstance(a, dict)]
    moves = {rel: now(rel) for rel in {part.get(key) for part, key in named} if isinstance(rel, str) and rel}
    changed = False
    for part, key in named:
        new = moves.get(part.get(key), part.get(key))
        if new != part.get(key):
            part[key] = new
            changed = True
    return changed


def record_rename(old_path: str, new_path: str) -> None:
    """Point saved runs, and what they found, at a renamed chapter."""
    old, new = _posix(old_path), _posix(new_path)

    def now(rel: Any) -> Any:
        return new if _posix(rel) == old else rel

    with _lock:
        runs = _load_index()
        for entry in runs:
            entry["target"] = now(entry.get("target"))
            try:
                folder = run_dir(entry["run_id"])
                meta = _read_json(folder / "run.json", None)
                if isinstance(meta, dict) and now(meta.get("target")) != meta.get("target"):
                    _write_json(folder / "run.json", {**meta, "target": new})
                issues = _saved_issues(entry["run_id"])
                if _point_issues(issues, now):
                    _write_json(folder / "issues.json", issues)
            except (OSError, ValueError) as exc:
                print(f"review_runs: {entry['run_id']} keeps the old chapter name: {type(exc).__name__}")
        if runs:
            _save_index(runs)


# ---------------------------------------------------------------------------
# Issues
# ---------------------------------------------------------------------------

def _legacy_anchor(issue: Dict[str, Any]) -> List[Dict[str, Any]]:
    if not issue.get("exact_quote"):
        return []
    return [{
        "file": issue.get("chapter") or "", "prefix": issue.get("prefix") or "",
        "exact_quote": issue.get("exact_quote") or "", "suffix": issue.get("suffix") or "", "role": "primary",
    }]


def _mirror_legacy(issue: Dict[str, Any]) -> None:
    anchors = issue.get("anchors") or []
    if anchors and isinstance(anchors[0], dict):
        first = anchors[0]
        issue["chapter"] = first.get("file") or issue.get("chapter") or ""
        for key in ("prefix", "exact_quote", "suffix"):
            issue[key] = first.get(key) or ""


def normalize_issue(issue: Dict[str, Any], run_id: str, placement: Optional[str] = None) -> Dict[str, Any]:
    """An Issue (contract shape) with defaults filled and anchors migrated from legacy fields."""
    out = dict(issue)
    if not isinstance(out.get("id"), str) or not ISSUE_ID_RE.match(out["id"]):
        out["id"] = f"iss_{uuid.uuid4().hex[:8]}"
    out["run_id"] = run_id
    if not isinstance(out.get("anchors"), list) or not out["anchors"]:
        out["anchors"] = _legacy_anchor(out)
    out["kind"] = out.get("kind") if out.get("kind") in ISSUE_KINDS else "span"
    out["status"] = out.get("status") if out.get("status") in ISSUE_STATUSES else "pending"
    out["placement"] = placement or (out.get("placement") if out.get("placement") in PLACEMENTS else "queue")
    out.setdefault("origin", "review")
    out.setdefault("new_from_thread", None)
    out.setdefault("title", out.get("category") or "Issue")
    out.setdefault("category", "general")
    out.setdefault("diagnosis", "")
    _mirror_legacy(out)
    # The original finding's quote, stable when the anchor is later rewritten or re-located
    if not out.get("source_quote") and out["anchors"] and isinstance(out["anchors"][0], dict):
        out["source_quote"] = out["anchors"][0].get("exact_quote") or ""
    return out


def _saved_issues(run_id: str) -> Dict[str, List[Dict[str, Any]]]:
    data = _read_json(run_dir(run_id) / "issues.json", {})
    queue = data.get("queue") if isinstance(data, dict) else None
    held = data.get("held") if isinstance(data, dict) else None
    return {"queue": list(queue or []), "held": list(held or [])}


def _load_issues(run_id: str) -> Dict[str, List[Dict[str, Any]]]:
    issues = _saved_issues(run_id)
    _point_issues(issues, _chapter_now)
    return issues


def _counts(issues: Dict[str, List[Dict[str, Any]]]) -> Dict[str, int]:
    return {
        "presented": len(issues["queue"]),
        "held": len(issues["held"]),
        "open": sum(1 for i in issues["queue"] if i.get("status") in OPEN_STATUSES),
    }


def _store_issues(run_id: str, issues: Dict[str, List[Dict[str, Any]]]) -> None:
    _write_json(run_dir(run_id) / "issues.json", issues)
    _update_index_entry(run_id, {"counts": _counts(issues)})


# ---------------------------------------------------------------------------
# Index
# ---------------------------------------------------------------------------

def _index_path() -> Path:
    return reviews_root() / "index.json"


def _read_index_file() -> Optional[List[Dict[str, Any]]]:
    """The index entries, or None when index.json is missing or unreadable."""
    path = _index_path()
    if not path.is_file():
        return None
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    runs = data.get("runs") if isinstance(data, dict) else None
    if not isinstance(runs, list):
        return None
    return [r for r in runs if isinstance(r, dict) and isinstance(r.get("run_id"), str)]


def _rebuild_index() -> List[Dict[str, Any]]:
    """Index entries rebuilt from each run folder's run.json (never drops runs that exist on disk)."""
    root = reviews_root()
    entries: List[Dict[str, Any]] = []
    if not root.is_dir():
        return entries
    for folder in sorted(root.iterdir()):
        if not folder.is_dir() or not RUN_ID_RE.match(folder.name):
            continue
        meta = _read_json(folder / "run.json", None)
        if not isinstance(meta, dict):
            continue
        meta["run_id"] = folder.name
        issues = _load_issues(folder.name)
        entries.append(_index_entry(meta, _counts(issues)))
    return entries


def _load_index() -> List[Dict[str, Any]]:
    runs = _read_index_file()
    if runs is not None:
        return runs
    rebuilt = _rebuild_index()
    path = _index_path()
    if path.exists():
        try:
            shutil.copy2(path, path.with_name(path.name + ".bak"))
        except OSError as exc:
            print(f"review_runs: could not back up the corrupt index: {type(exc).__name__}")
    if rebuilt or path.exists():
        _save_index(rebuilt)
    return rebuilt


def _save_index(runs: List[Dict[str, Any]]) -> None:
    runs = sorted(runs, key=lambda r: (str(r.get("created_at") or ""), r["run_id"]), reverse=True)
    _write_json(_index_path(), {"runs": runs})


def _index_entry(meta: Dict[str, Any], counts: Dict[str, int]) -> Dict[str, Any]:
    return {
        "run_id": meta["run_id"], "template_id": meta.get("template_id"),
        "template_name": meta.get("template_name"), "target": meta.get("target"),
        "created_at": meta.get("created_at"), "tier": meta.get("tier"), "counts": counts,
    }


def _update_index_entry(run_id: str, patch: Dict[str, Any]) -> None:
    runs = _load_index()
    for entry in runs:
        if entry["run_id"] == run_id:
            entry.update(patch)
            break
    _save_index(runs)


# ---------------------------------------------------------------------------
# Runs
# ---------------------------------------------------------------------------

def _new_meta(meta: Dict[str, Any]) -> Dict[str, Any]:
    out = {k: None for k in RUN_META_FIELDS}
    out.update({"scope": {"kind": "chapter"}, "notes": [], "author_focus": ""})
    out.update(meta or {})
    out["run_id"] = validate_run_id(out.get("run_id") or f"rev_{uuid.uuid4().hex[:12]}")
    out["created_at"] = out.get("created_at") or _now()
    out["status"] = out.get("status") if out.get("status") in RUN_STATUSES else "running"
    return out


def create_run(meta: Dict[str, Any]) -> Dict[str, Any]:
    """Create `outputs/reviews/<run_id>/` with run.json and an empty issues.json; returns RunMeta."""
    with _lock:
        out = _new_meta(meta)
        folder = run_dir(out["run_id"])
        if (folder / "run.json").exists():
            raise ValueError("Run already exists")
        _write_json(folder / "run.json", out)
        empty = {"queue": [], "held": []}
        _write_json(folder / "issues.json", empty)
        runs = [r for r in _load_index() if r["run_id"] != out["run_id"]]
        runs.append(_index_entry(out, _counts(empty)))
        _save_index(runs)
        return out


def _load_meta(run_id: str) -> Dict[str, Any]:
    path = run_dir(run_id) / "run.json"
    meta = _read_json(path, None)
    if not isinstance(meta, dict):
        raise RunNotFound(run_id)
    if meta.get("target"):
        meta["target"] = _chapter_now(meta["target"])
    return meta


def update_run(run_id: str, patch: Dict[str, Any]) -> Dict[str, Any]:
    """Merge fields into run.json (status, notes, funnel, harness_session_id, log_ids…)."""
    with _lock:
        meta = _load_meta(run_id)
        patch = {k: v for k, v in (patch or {}).items() if k not in ("run_id", "created_at")}
        if "status" in patch and patch["status"] not in RUN_STATUSES:
            raise ValueError("Invalid run status")
        meta.update(patch)
        _write_json(run_dir(run_id) / "run.json", meta)
        index_fields = {k: meta.get(k) for k in ("template_id", "template_name", "target", "tier")}
        _update_index_entry(run_id, index_fields)
        return meta


def save_issues(run_id: str, issues: List[Dict[str, Any]], held: List[Dict[str, Any]]) -> None:
    """Replace the run's queue and held lists."""
    with _lock:
        _load_meta(run_id)
        data = {
            "queue": [normalize_issue(i, run_id, "queue") for i in issues or []],
            "held": [normalize_issue(i, run_id, "held") for i in held or []],
        }
        _store_issues(run_id, data)


def append_issues(run_id: str, issues: List[Dict[str, Any]], placement: str) -> List[Dict[str, Any]]:
    """Append to the queue or held list; an issue whose id already exists replaces it."""
    if placement not in PLACEMENTS:
        raise ValueError("Invalid placement")
    with _lock:
        _load_meta(run_id)
        data = _load_issues(run_id)
        added = [normalize_issue(i, run_id, placement) for i in issues or []]
        ids = {i["id"] for i in added}
        for key in PLACEMENTS:
            data[key] = [i for i in data[key] if i.get("id") not in ids]
        data[placement].extend(added)
        _store_issues(run_id, data)
        return added


def save_summary(run_id: str, markdown: str) -> None:
    with _lock:
        _load_meta(run_id)
        _write_atomic(run_dir(run_id) / "summary.md", (markdown or "")[:MAX_SUMMARY_CHARS])


def _find_issue(data: Dict[str, List[Dict[str, Any]]], issue_id: str) -> Tuple[str, int]:
    for key in PLACEMENTS:
        for idx, issue in enumerate(data[key]):
            if issue.get("id") == issue_id:
                return key, idx
    raise RunNotFound(issue_id)


def _validate_patch(patch: Dict[str, Any]) -> Dict[str, Any]:
    clean = {k: v for k, v in (patch or {}).items() if k in PATCHABLE_FIELDS}
    if "status" in clean and clean["status"] not in ISSUE_STATUSES:
        raise ValueError("Invalid status")
    if "placement" in clean and clean["placement"] not in PLACEMENTS:
        raise ValueError("Invalid placement")
    if "anchors" in clean and not (isinstance(clean["anchors"], list) and all(isinstance(a, dict) for a in clean["anchors"])):
        raise ValueError("Invalid anchors")
    if "history_index" in clean and clean["history_index"] is not None and not isinstance(clean["history_index"], int):
        raise ValueError("Invalid history_index")
    if "thread_id" in clean and clean["thread_id"] is not None and not (
        isinstance(clean["thread_id"], str) and len(clean["thread_id"]) <= 240
    ):
        raise ValueError("Invalid thread_id")
    if "resolution" in clean and clean["resolution"] is not None and not isinstance(clean["resolution"], dict):
        raise ValueError("Invalid resolution")
    if "metric" in clean and not isinstance(clean["metric"], dict):
        raise ValueError("Invalid metric")
    if clean.get("suggestion_action") is not None and clean["suggestion_action"] not in SUGGESTION_ACTIONS:
        raise ValueError("Invalid suggestion_action")
    if clean.get("risk_override") is not None and clean["risk_override"] not in RISK_LEVELS:
        raise ValueError("Invalid risk_override")
    if clean.get("cut_context") is not None and not isinstance(clean["cut_context"], dict):
        raise ValueError("Invalid cut_context")
    if "severity" in clean and clean["severity"] not in ("minor", "major", "critical"):
        raise ValueError("Invalid severity")
    for str_field in ("diagnosis", "title"):
        if str_field in clean and not isinstance(clean[str_field], str):
            raise ValueError(f"Invalid {str_field}")
    for opt_str in ("parent_issue_id", "affected_by_issue_id", "suggestion_reason", "suggestion_error"):
        if clean.get(opt_str) is not None and not isinstance(clean[opt_str], str):
            raise ValueError(f"Invalid {opt_str}")
    return clean


def update_issue(run_id: str, issue_id: str, patch: Dict[str, Any],
                 finish: Optional[Callable[[Dict[str, Any], Dict[str, Any]], Dict[str, Any]]] = None) -> Dict[str, Any]:
    """Apply an allowed patch to one issue; a placement change moves it between the lists.
    `finish(before, after)` gives the issue to store, so what follows from a change is saved with it."""
    clean = _validate_patch(patch)
    with _lock:
        _load_meta(run_id)
        data = _load_issues(run_id)
        where, idx = _find_issue(data, issue_id)
        before = data[where][idx]
        issue = dict(before)
        issue.update(clean)
        if str(clean.get("suggested_replacement") or "").strip() and "suggestion_action" not in clean \
                and issue.get("suggestion_action"):
            issue["suggestion_action"] = "replace"  # new wording takes the place of a cut or a `discuss`
        if "anchors" in clean:
            _mirror_legacy(issue)
        target = issue.get("placement") if issue.get("placement") in PLACEMENTS else where
        issue["placement"] = target
        if finish is not None:
            issue = finish(before, issue)
        del data[where][idx]
        if target == where:
            data[where].insert(idx, issue)
        else:
            data[target].append(issue)
        _store_issues(run_id, data)
        return issue


def change_issue(run_id: str, issue_id: str,
                 change: Callable[[Dict[str, Any]], Optional[Dict[str, Any]]]) -> Optional[Dict[str, Any]]:
    """Store `change(issue as saved now)` in its place; nothing is written when it returns None.

    Read and write happen under one lock, so concurrent writers (suggestions being written, the
    author's own edits) keep each other's changes.
    """
    with _lock:
        data = _load_issues(run_id)
        where, idx = _find_issue(data, issue_id)
        changed = change(dict(data[where][idx]))
        if changed is None:
            return None
        _mirror_legacy(changed)
        data[where][idx] = changed
        _store_issues(run_id, data)
        return changed


def get_run(run_id: str) -> Dict[str, Any]:
    """`{"run", "summary_markdown", "issues", "held"}`; RunNotFound when absent."""
    with _lock:
        meta = _load_meta(run_id)
        data = _load_issues(run_id)
        summary_path = run_dir(run_id) / "summary.md"
        summary = None
        if summary_path.is_file():
            with open(summary_path, encoding="utf-8", newline="") as fh:
                summary = fh.read()
        return {"run": meta, "summary_markdown": summary, "issues": data["queue"], "held": data["held"]}


def list_runs() -> List[Dict[str, Any]]:
    """Index entries, newest first."""
    with _lock:
        runs = _load_index()
        now = {rel: _chapter_now(rel) for rel in {r.get("target") for r in runs} if rel}
        runs = [{**r, "target": now.get(r.get("target"), r.get("target"))} for r in runs]
        return sorted(runs, key=lambda r: (str(r.get("created_at") or ""), r["run_id"]), reverse=True)


def _other_run_ids(run_id: str) -> List[str]:
    ids = {r["run_id"] for r in _load_index()}
    root = reviews_root()
    if root.is_dir():
        ids.update(p.name for p in root.iterdir() if p.is_dir())
    ids.discard(run_id)
    return sorted(ids)


def _run_log_files(run_id: str) -> List[Path]:
    """This run's session log plus its own issue-thread logs (`thr_{run_id}__<issue>.json`)."""
    logs = storage.workspace_dir / "outputs" / "ai_logs"
    if not logs.is_dir():
        return []
    prefix = f"{THREAD_LOG_PREFIX}{run_id}{THREAD_LOG_SEP}"
    longer = [f"{THREAD_LOG_PREFIX}{o}{THREAD_LOG_SEP}" for o in _other_run_ids(run_id) if o.startswith(run_id)]
    found = [logs / f"{run_id}.json"]
    for path in logs.glob(f"{glob_escape(prefix)}*.json"):
        if not any(path.name.startswith(other) for other in longer):
            found.append(path)
    return [p for p in found if p.is_file()]


def delete_run(run_id: str) -> None:
    """Remove the run folder (with its telemetry), its ai_logs session files and its index entry."""
    with _lock:
        folder = run_dir(run_id)
        known = any(r["run_id"] == run_id for r in _load_index())
        if not folder.exists() and not known:
            raise RunNotFound(run_id)
        meta = _read_json(folder / "run.json", None)
        if isinstance(meta, dict) and meta.get("status") == "running":
            raise RunBusy(run_id)
        if folder.exists():
            shutil.rmtree(folder)
        for log_file in _run_log_files(run_id):
            log_file.unlink(missing_ok=True)
        _save_index([r for r in _load_index() if r["run_id"] != run_id])


# ---------------------------------------------------------------------------
# Telemetry
# ---------------------------------------------------------------------------

def _stages_path(run_id: str) -> Path:
    return run_dir(run_id) / "telemetry" / "stages.json"


def _load_stages(run_id: str) -> Dict[str, Any]:
    data = _read_json(_stages_path(run_id), {})
    if not isinstance(data, dict):
        data = {}
    return {"stages": list(data.get("stages") or []), "log_ids": list(data.get("log_ids") or [])}


def _merge_stage(existing: Dict[str, Any], entry: Dict[str, Any]) -> None:
    existing["calls"] = int(existing.get("calls") or 0) + int(entry.get("calls", 1) or 0)
    for key in ("prompt_tokens", "completion_tokens"):
        existing[key] = int(existing.get(key) or 0) + int(entry.get(key) or 0)
    existing["duration_s"] = round(float(existing.get("duration_s") or 0) + float(entry.get("duration_s") or 0), 3)
    existing.setdefault("guard_trips", []).extend(entry.get("guard_trips") or [])


def record_stage(run_id: str, stage_entry: Dict[str, Any]) -> Dict[str, Any]:
    """Add one call (or a pre-aggregated entry) to telemetry/stages.json, aggregated per stage.

    `stage_entry`: `{stage, calls?=1, prompt_tokens, completion_tokens, duration_s, guard_trips: [...],
    log_id?}`. Returns the stage's aggregate.
    """
    stage = str((stage_entry or {}).get("stage") or "").strip()
    if not stage:
        raise ValueError("Stage name required")
    with _lock:
        _load_meta(run_id)
        data = _load_stages(run_id)
        current = next((s for s in data["stages"] if s.get("stage") == stage), None)
        if current is None:
            current = {"stage": stage, "calls": 0, "prompt_tokens": 0, "completion_tokens": 0,
                       "duration_s": 0.0, "guard_trips": []}
            data["stages"].append(current)
        _merge_stage(current, stage_entry)
        log_id = stage_entry.get("log_id")
        if isinstance(log_id, str) and log_id and log_id not in data["log_ids"]:
            data["log_ids"].append(log_id)
        _write_json(_stages_path(run_id), data)
        return current


def get_telemetry(run_id: str) -> Dict[str, Any]:
    """Run view data: tier, template, notes, funnel, stages and log ids."""
    with _lock:
        meta = _load_meta(run_id)
        data = _load_stages(run_id)
        log_ids = list(dict.fromkeys(list(meta.get("log_ids") or []) + data["log_ids"]))
        return {
            "tier": meta.get("tier"),
            "template": {"id": meta.get("template_id"), "source": meta.get("template_source"),
                         "hash": meta.get("template_hash")},
            "notes": meta.get("notes") or [],
            "funnel": meta.get("funnel"),
            "stages": data["stages"],
            "log_ids": log_ids,
        }
