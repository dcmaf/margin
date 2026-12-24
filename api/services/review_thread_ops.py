"""Phase 3d mid-thread issue operations: promotion, folding, caps, split, and known-tics.

Shared by:
- MCP tools (`margin_add_issue`, `margin_update_issue`, `margin_resolve_issue`)
- Endpoint reply block parser (```margin-issue``` and ```margin-resolve``` on Whole/Windowed)
- HTTP routes (`POST .../split`, `POST .../promote-tic`)
"""
from __future__ import annotations

import json
import os
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from api.services import review_runs, review_templates, review_threads as threads
from api.services.atomic_replace import replace_file
from api.services.file_storage import storage

THREAD_ADDITION_CAP = 10  # design 9.4, 9.5

_ISSUE_FENCE_RE = re.compile(r"```margin-issue\s*\n(.*?)```", re.DOTALL | re.IGNORECASE)
_RESOLVE_FENCE_RE = re.compile(r"```margin-resolve\s*\n(.*?)```", re.DOTALL | re.IGNORECASE)

_tic_lock = threading.Lock()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _norm_quote(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip()).lower()


def _count_thread_additions(run: Dict[str, Any]) -> int:
    all_issues = list(run.get("issues") or []) + list(run.get("held") or [])
    return sum(
        1 for i in all_issues
        if i.get("origin") == "thread" or bool(i.get("new_from_thread"))
    )


def _find_in_run(run: Dict[str, Any], issue_id: str) -> Optional[Dict[str, Any]]:
    for lst in (run.get("issues") or [], run.get("held") or []):
        for item in lst:
            if item.get("id") == issue_id:
                return item
    return None


def _covers_same_text(parent: Dict[str, Any], incoming: Dict[str, Any]) -> bool:
    """True when a new thread issue targets the same quote/text as its parent (design 9.4 folding)."""
    p_quote = _norm_quote(parent.get("exact_quote") or "")
    n_quote = _norm_quote(incoming.get("exact_quote") or "")
    if not p_quote or not n_quote:
        return False
    p_file = (parent.get("chapter") or "").replace("\\", "/")
    n_file = (incoming.get("chapter") or incoming.get("file") or "").replace("\\", "/")
    if p_file and n_file and p_file != n_file:
        return False
    return p_quote == n_quote or p_quote in n_quote or n_quote in p_quote


def add_thread_issue(
    run_id: str,
    issue_data: Dict[str, Any],
    from_thread_id: str,
    parent_issue_id: Optional[str] = None,
    cap: int = THREAD_ADDITION_CAP,
) -> Dict[str, Any]:
    """Add an issue discovered mid-thread to the run's Held list (design 7.4, 9.4, 9.5).

    - Enforces the per-run addition cap (default 10), returning `{"status": "cap_reached", "recorded": n}`.
    - Folds into `parent_issue_id` if the new issue covers the same text as its parent.
    """
    with review_runs._lock:
        run = review_runs.get_run(run_id)
        recorded = _count_thread_additions(run)
        if recorded >= cap:
            return {
                "status": "cap_reached",
                "recorded": recorded,
                "cap": cap,
                "message": f"Per-run thread issue limit ({cap}) reached. Mention any further problems in the thread instead.",
            }

        # Fold into parent if covering the same text (design 9.4)
        if parent_issue_id:
            parent = _find_in_run(run, parent_issue_id)
            if parent and _covers_same_text(parent, issue_data):
                extra = (issue_data.get("diagnosis") or issue_data.get("title") or "").strip()
                merged_diag = f"{parent.get('diagnosis', '').rstrip()} {extra}".strip() if extra else parent.get("diagnosis", "")
                updated = review_runs.update_issue(run_id, parent_issue_id, {"diagnosis": merged_diag})
                return {"status": "folded", "issue": updated, "recorded": recorded}

        target_file = issue_data.get("chapter") or issue_data.get("file") or (run.get("run") or {}).get("target") or ""
        quote = str(issue_data.get("exact_quote") or "").strip()
        anchors = issue_data.get("anchors") or ([{
            "file": target_file,
            "prefix": str(issue_data.get("prefix") or ""),
            "exact_quote": quote,
            "suffix": str(issue_data.get("suffix") or ""),
            "role": "primary",
        }] if quote else [])

        new_id = f"thr_{uuid.uuid4().hex[:10]}"
        entry: Dict[str, Any] = {
            "id": new_id,
            "run_id": run_id,
            "kind": issue_data.get("kind") or ("span" if quote else "passage"),
            "title": str(issue_data.get("title") or issue_data.get("category") or "New finding")[:120],
            "category": str(issue_data.get("category") or "style"),
            "severity": str(issue_data.get("severity") or "minor"),
            "diagnosis": str(issue_data.get("diagnosis") or ""),
            "chapter": target_file,
            "prefix": str(issue_data.get("prefix") or ""),
            "exact_quote": quote,
            "suffix": str(issue_data.get("suffix") or ""),
            "suggested_replacement": str(issue_data.get("suggested_replacement") or ""),
            "anchors": anchors,
            "status": "pending",
            "placement": "held",
            "origin": "thread",
            "new_from_thread": from_thread_id,
            "parent_issue_id": parent_issue_id,
        }
        added = review_runs.append_issues(run_id, [entry], placement="held")
        return {"status": "added", "issue": added[0] if added else entry, "recorded": recorded + 1}


def update_run_issue(run_id: str, issue_id: str, patch: Dict[str, Any]) -> Dict[str, Any]:
    """Update status, diagnosis, or anchors on a run issue (design 7.4)."""
    allowed = {k: v for k, v in (patch or {}).items() if k in ("status", "diagnosis", "anchors", "title", "severity")}
    if not allowed:
        raise ValueError("No valid patch fields provided.")
    from api.services.suggestion_writer import relabel  # imports this package's thread modules itself
    updated = review_runs.update_issue(run_id, issue_id, allowed, lambda before, after: relabel(run_id, before, after))
    return {"status": "updated", "issue": updated}


def resolve_run_issue(run_id: str, issue_id: str, note: str = "") -> Dict[str, Any]:
    """Resolve a run issue with an optional note (design 7.4)."""
    resolution = {
        "note": (note or "").strip(),
        "changeset_ids": [],
        "at": _now_iso(),
    }
    updated = review_runs.update_issue(run_id, issue_id, {"status": "resolved", "resolution": resolution})
    return {"status": "resolved", "issue": updated}


def parse_endpoint_reply_blocks(
    run_id: str,
    issue_id: str,
    reply_text: str,
    tier: str,
) -> Dict[str, List[Dict[str, Any]]]:
    """Parse ```margin-issue``` and ```margin-resolve``` blocks on Whole/Windowed tiers (design 8.4, 8.7)."""
    if tier not in ("whole", "windowed") or not reply_text:
        return {"added": [], "resolved": []}

    added: List[Dict[str, Any]] = []
    resolved: List[Dict[str, Any]] = []

    for match in _ISSUE_FENCE_RE.finditer(reply_text):
        try:
            payload = json.loads(match.group(1).strip())
        except json.JSONDecodeError:
            continue
        if not isinstance(payload, dict):
            continue
        res = add_thread_issue(
            run_id,
            payload,
            from_thread_id=issue_id,
            parent_issue_id=None if issue_id == "general" else issue_id,
        )
        added.append(res)

    for match in _RESOLVE_FENCE_RE.finditer(reply_text):
        try:
            payload = json.loads(match.group(1).strip())
        except json.JSONDecodeError:
            continue
        if not isinstance(payload, dict):
            continue
        target_id = str(payload.get("issue_id") or issue_id)
        note = str(payload.get("note") or "")
        try:
            res = resolve_run_issue(run_id, target_id, note)
            resolved.append(res)
        except (ValueError, KeyError, LookupError, OSError) as e:
            print(f"[Review thread] margin-resolve block for {target_id!r} skipped: {type(e).__name__}: {e}")

    return {"added": added, "resolved": resolved}


def split_thread_issue(
    run_id: str,
    parent_issue_id: str,
    message_text: str,
    title: str = "",
) -> Dict[str, Any]:
    """Split a new child issue and seeded thread from an existing thread message (design 6.1, 7.4)."""
    run = review_runs.get_run(run_id)
    parent = _find_in_run(run, parent_issue_id) if parent_issue_id != "general" else None
    target_file = (parent.get("chapter") if parent else None) or (run.get("run") or {}).get("target") or ""
    clean_msg = (message_text or "").strip()
    if not clean_msg:
        raise ValueError("Cannot split from an empty message.")

    child_title = (title or "").strip() or clean_msg.splitlines()[0][:80]
    child_id = f"split_{uuid.uuid4().hex[:10]}"
    child: Dict[str, Any] = {
        "id": child_id,
        "run_id": run_id,
        "kind": (parent.get("kind") if parent else None) or "passage",
        "title": child_title,
        "category": (parent.get("category") if parent else None) or "style",
        "severity": (parent.get("severity") if parent else None) or "minor",
        "diagnosis": clean_msg[:600],
        "chapter": target_file,
        "prefix": (parent.get("prefix") if parent else "") or "",
        "exact_quote": (parent.get("exact_quote") if parent else "") or "",
        "suffix": (parent.get("suffix") if parent else "") or "",
        "suggested_replacement": "",
        "anchors": list(parent.get("anchors") or []) if parent else [],
        "status": "in_discussion",
        "placement": "queue",
        "origin": "thread",
        "new_from_thread": parent_issue_id,
        "parent_issue_id": parent_issue_id,
    }
    added = review_runs.append_issues(run_id, [child], placement="queue")
    stored_issue = added[0] if added else child

    # Seed the child thread with the parent's last 3 turns as context
    parent_turns = threads.load_turns(run_id, parent_issue_id)[-3:]
    if parent_turns:
        seed_lines = [f"Split from thread `{parent_issue_id}`:"]
        for t in parent_turns:
            if t.get("message"):
                seed_lines.append(f"- Author: {str(t['message'])[:240]}")
            if t.get("reply"):
                seed_lines.append(f"- Editor: {threads.reply_text(t)[:240]}")
        threads.save_summary(run_id, child_id, {
            "decisions": "none",
            "rejected": "none",
            "constraints": "\n".join(seed_lines),
            "upto": 0,
        })

    return {
        "issue": stored_issue,
        "thread_id": threads.thread_session_id(run_id, child_id),
    }


MAX_TIC_CHARS = 200  # one manifest line; newlines are already collapsed above


def promote_to_known_tic(pattern: str, workspace_dir: Optional[Path] = None) -> Dict[str, Any]:
    """Append a resolved repetition pattern to `<workspace>/prompts/reviews/known-tics.md` (design 7.3)."""
    cleaned = re.sub(r"\s+", " ", (pattern or "").strip()).lstrip("-*• ").strip()
    if not cleaned:
        raise ValueError("Pattern cannot be empty.")
    if len(cleaned) > MAX_TIC_CHARS:
        raise ValueError(f"A known tic is at most {MAX_TIC_CHARS} characters.")

    ws = (workspace_dir or storage.workspace_dir).resolve()
    review_settings = review_templates.load_review_settings(ws)
    rel = str(review_settings.get("known_tics_file") or review_templates.DEFAULT_KNOWN_TICS_FILE).replace("\\", "/").lstrip("/")
    if ".." in Path(rel).parts or ":" in rel or any(part.startswith(".") for part in Path(rel).parts):
        rel = review_templates.DEFAULT_KNOWN_TICS_FILE
    target = (ws / rel).resolve()
    try:
        target.relative_to(ws)
    except ValueError:
        raise ValueError("Invalid known_tics_file path.")

    with _tic_lock:
        existing = review_templates.load_known_tics(ws, review_settings)
        if any(t.lower() == cleaned.lower() for t in existing):
            return {"status": "exists", "pattern": cleaned, "file": rel}

        target.parent.mkdir(parents=True, exist_ok=True)
        current = target.read_text(encoding="utf-8").replace("\r\n", "\n") if target.is_file() else "# Known Tics\n"
        if current and not current.endswith("\n"):
            current += "\n"
        updated = f"{current}- {cleaned}\n"
        tmp = target.with_name(f".{target.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(updated)
            replace_file(tmp, target)
        except OSError:
            tmp.unlink(missing_ok=True)
            raise
    return {"status": "added", "pattern": cleaned, "file": rel}
