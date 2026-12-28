"""Issue threads (design 6): storage, session ids, briefings and shared-context parts.

    outputs/reviews/<run_id>/threads/t-<issue>.jsonl          one line per turn
    outputs/reviews/<run_id>/threads/t-<issue>.summary.json   rolling summary (endpoint tiers, 8.4)
    outputs/reviews/<run_id>/telemetry/parts/<hash>.txt       prompt parts stored once (11.3)

A thread is a Margin session `thr_<run_id>__<issue>`: its harness conversation is mapped
through `storage.get_harness_session` / `set_harness_session`, and its turns log to
`ai_logs/thr_<run_id>__<issue>.json`, which `review_runs.delete_run` removes with the run.
The General thread uses the issue key `general`.
"""
from __future__ import annotations

import hashlib
import json
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

from api.services import review_runs
from api.services.thread_homes import home_dir
from api.services.file_storage import storage
from api.services.folder_rules import NON_STORY_FOLDERS, NOT_ESTABLISHED_FOLDERS
from api.services.harness_privacy import IsPrivate, drop_private_lines

GENERAL = "general"
TURN_STATUSES = ("ok", "stopped", "cut_short", "watchdog", "failed")
THREAD_MODES = ("discuss", "propose", "apply")
MAX_MESSAGE_CHARS = 20_000
MAX_SELECTION_CHARS = 8_000
MAX_REPLY_CHARS = 200_000
DECISIONS_MAX_CHARS = 1_500
OPEN_ISSUES_MAX_CHARS = 1_500
ISSUE_JSON_MAX_CHARS = 4_000
QUOTE_PREVIEW_CHARS = 160
CHANGED_FILES_LIMIT = 10
PART_HASH_RE = re.compile(r"^[0-9a-f]{16}$")
_SAFE_KEY = re.compile(r"[^A-Za-z0-9_\-.]")

_lock = threading.RLock()


class ThreadNotFound(FileNotFoundError):
    """No such issue in the run (so no thread can exist for it)."""


# ---------------------------------------------------------------------------
# Ids and paths
# ---------------------------------------------------------------------------

def validate_issue_key(key: str) -> str:
    if key == GENERAL:
        return key
    if not isinstance(key, str) or not review_runs.ISSUE_ID_RE.match(key):
        raise ValueError("Invalid issue id")
    return key


def _file_key(key: str) -> str:
    """Filename-safe form of an issue id (ids may contain `:`, which Windows rejects)."""
    safe = _SAFE_KEY.sub("-", key)
    if safe != key:
        safe = f"{safe}-{hashlib.sha1(key.encode('utf-8')).hexdigest()[:8]}"
    return safe


def thread_session_id(run_id: str, key: str) -> str:
    """The thread's Margin session id; also the name of its ai_logs file."""
    return f"{review_runs.THREAD_LOG_PREFIX}{run_id}{review_runs.THREAD_LOG_SEP}{_file_key(key)}"


def threads_dir(run_id: str) -> Path:
    return home_dir(run_id) / "threads"


def _turns_path(run_id: str, key: str) -> Path:
    return threads_dir(run_id) / f"t-{_file_key(key)}.jsonl"


def _summary_path(run_id: str, key: str) -> Path:
    return threads_dir(run_id) / f"t-{_file_key(key)}.summary.json"


def _parts_dir(run_id: str) -> Path:
    return home_dir(run_id) / "telemetry" / "parts"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ---------------------------------------------------------------------------
# Turns
# ---------------------------------------------------------------------------

def _read_jsonl(path: Path) -> List[Dict[str, Any]]:
    if not path.is_file():
        return []
    turns: List[Dict[str, Any]] = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue  # a line cut by a crash; the rest of the thread still loads
            if isinstance(record, dict):
                turns.append(record)
    return turns


def load_turns(run_id: str, key: str) -> List[Dict[str, Any]]:
    with _lock:
        return _read_jsonl(_turns_path(run_id, key))


def append_turn(run_id: str, key: str, turn: Dict[str, Any]) -> Dict[str, Any]:
    """Append one turn (numbered from 1) and return it as stored."""
    with _lock:
        path = _turns_path(run_id, key)
        path.parent.mkdir(parents=True, exist_ok=True)
        existing = _read_jsonl(path)
        record = {
            "turn": len(existing) + 1,
            "id": turn.get("id") or f"turn_{uuid.uuid4().hex[:10]}",
            "issue_id": key,
            "at": turn.get("at") or _now(),
            **{k: v for k, v in turn.items() if k not in ("turn", "id", "issue_id", "at")},
        }
        if record.get("status") not in TURN_STATUSES:
            record["status"] = "ok"
        with open(path, "a", encoding="utf-8", newline="\n") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
        return record


def list_threads(run_id: str) -> List[Dict[str, Any]]:
    """One entry per thread with turns: issue id, session id, turn count, last turn time."""
    with _lock:
        folder = threads_dir(run_id)
        if not folder.is_dir():
            return []
        out = []
        for path in sorted(folder.glob("t-*.jsonl")):
            turns = _read_jsonl(path)
            if not turns:
                continue
            key = str(turns[-1].get("issue_id") or "")
            if not key:
                continue
            out.append({
                "issue_id": key,
                "session_id": thread_session_id(run_id, key),
                "turns": len(turns),
                "last_at": turns[-1].get("at"),
                "last_status": turns[-1].get("status"),
            })
        return sorted(out, key=lambda t: str(t.get("last_at") or ""), reverse=True)


def get_thread(run_id: str, key: str) -> Dict[str, Any]:
    validate_issue_key(key)
    review_runs.get_run(run_id)  # RunNotFound when absent
    return {
        "run_id": run_id,
        "issue_id": key,
        "session_id": thread_session_id(run_id, key),
        "turns": load_turns(run_id, key),
        "summary": load_summary(run_id, key),
    }


# ---------------------------------------------------------------------------
# Rolling summary (endpoint tiers)
# ---------------------------------------------------------------------------

def load_summary(run_id: str, key: str) -> Optional[Dict[str, Any]]:
    path = _summary_path(run_id, key)
    if not path.is_file():
        return None
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def save_summary(run_id: str, key: str, summary: Dict[str, Any]) -> None:
    with _lock:
        path = _summary_path(run_id, key)
        path.parent.mkdir(parents=True, exist_ok=True)
        review_runs._write_json(path, {**summary, "at": _now()})


# ---------------------------------------------------------------------------
# Shared-context parts (design 11.3)
# ---------------------------------------------------------------------------

def part_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def store_part(run_id: str, text: str) -> str:
    """Store a prompt part once per run; returns its hash."""
    digest = part_hash(text)
    path = _parts_dir(run_id) / f"{digest}.txt"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        review_runs._write_atomic(path, text)
    return digest


def read_part(run_id: str, digest: str) -> str:
    if not PART_HASH_RE.match(digest or ""):
        raise ValueError("Invalid part id")
    review_runs.validate_run_id(run_id)
    path = _parts_dir(run_id) / f"{digest}.txt"
    if not path.is_file():
        raise FileNotFoundError(digest)
    with open(path, encoding="utf-8", newline="") as fh:
        return fh.read()


def part_marker(role: str, digest: str) -> str:
    """Stands in for a stored part in a logged prompt; the inspector swaps the text back in."""
    return f"[[margin-part:{role}:{digest}]]"


def logged_prompt(run_id: str, sections: Iterable[Tuple[str, str, bool]]) -> Tuple[str, List[Dict[str, Any]]]:
    """(prompt for the log, parts list). Each section is (role, text, shared); shared sections
    are stored once and replaced by a marker, the rest are logged inline."""
    pieces: List[str] = []
    parts: List[Dict[str, Any]] = []
    for role, text, shared in sections:
        if not text:
            continue
        if shared:
            digest = store_part(run_id, text)
            pieces.append(part_marker(role, digest))
            parts.append({"role": role, "hash": digest, "chars": len(text)})
        else:
            pieces.append(text)
    return "\n\n".join(pieces), parts


# ---------------------------------------------------------------------------
# Issues and briefing
# ---------------------------------------------------------------------------

def find_issue(run: Dict[str, Any], key: str) -> Optional[Dict[str, Any]]:
    if key == GENERAL:
        return None
    for issue in list(run.get("issues") or []) + list(run.get("held") or []):
        if issue.get("id") == key:
            return issue
    raise ThreadNotFound(key)


def _clip(text: Any, limit: int) -> str:
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    return s if len(s) <= limit else s[: limit - 1].rstrip() + "…"


def issue_brief(issue: Dict[str, Any], compact: bool = False) -> Dict[str, Any]:
    """The issue as the thread sees it: no history, quotes and context shortened."""
    anchors = []
    for a in issue.get("anchors") or []:
        if not isinstance(a, dict):
            continue
        entry = {"file": a.get("file") or issue.get("chapter") or "", "quote": _clip(a.get("exact_quote"), QUOTE_PREVIEW_CHARS)}
        if a.get("role") and a.get("role") != "primary":
            entry["role"] = a["role"]
        if not compact:
            entry["before"] = _clip(a.get("prefix"), 80)
            entry["after"] = _clip(a.get("suffix"), 80)
        anchors.append(entry)
        if compact and len(anchors) >= 3:
            break
    brief = {
        "id": issue.get("id"),
        "kind": issue.get("kind") or "span",
        "title": issue.get("title") or issue.get("category") or "Issue",
        "category": issue.get("category"),
        "severity": issue.get("severity"),
        "priority": issue.get("priority"),
        "group": issue.get("group"),
        "status": issue.get("status"),
        "diagnosis": _clip(issue.get("diagnosis"), 300 if compact else 1200),
        "anchors": anchors,
    }
    if issue.get("suggestion_note"):
        brief["suggestion_note"] = _clip(issue["suggestion_note"], 300 if compact else 800)
    if issue.get("suggestion_action") in ("cut", "discuss"):
        # Without this a thread sees no replacement and takes the issue to have no suggestion
        brief["suggestion"] = "cut the quoted words" if issue["suggestion_action"] == "cut" else "discuss it first"
    if issue.get("suggestion_reason") and not compact:
        brief["suggestion_reason"] = _clip(issue["suggestion_reason"], 400)
    if issue.get("suggested_replacement") and not compact:
        brief["suggested_replacement"] = _clip(issue["suggested_replacement"], 800)
    return {k: v for k, v in brief.items() if v not in (None, "", [])}


def issue_json(issue: Dict[str, Any], compact: bool = False) -> str:
    text = json.dumps(issue_brief(issue, compact), ensure_ascii=False, indent=None if compact else 1)
    return text if len(text) <= ISSUE_JSON_MAX_CHARS else json.dumps(issue_brief(issue, True), ensure_ascii=False)


def _issue_title(issue: Dict[str, Any]) -> str:
    return _clip(issue.get("title") or issue.get("category") or issue.get("id"), 60)


def reply_text(turn: Dict[str, Any]) -> str:
    """A turn's reply without the block that offers a ruling, for quoting elsewhere."""
    return re.sub(r"\n?```margin-ruling.*?(?:```|\Z)", "", str(turn.get("reply") or ""), flags=re.DOTALL).strip()


def decisions_from_other_threads(run_id: str, run: Dict[str, Any], key: str,
                                 limit: int = DECISIONS_MAX_CHARS, one_line: bool = False,
                                 keep: Optional[Callable[[Dict[str, Any], str], bool]] = None) -> str:
    """Resolutions and agreed decisions from other issues' threads, latest first, within `limit`.
    `keep(issue, line)` can leave some out."""
    entries: List[Tuple[str, str]] = []
    for issue in list(run.get("issues") or []) + list(run.get("held") or []):
        iid = issue.get("id")
        if not iid or iid == key:
            continue
        resolution = issue.get("resolution") if isinstance(issue.get("resolution"), dict) else {}
        summary = load_summary(run_id, iid) or {}
        decided = str(summary.get("decisions") or "").strip()
        note = str(resolution.get("note") or "").strip()
        status = issue.get("status")
        if not note and not (decided and decided.lower() != "none") and status not in ("resolved", "dismissed"):
            continue
        detail = note or (decided if decided.lower() != "none" else "")
        line = f'- "{_issue_title(issue)}": {status}{", " + _clip(detail, 90 if one_line else 240) if detail else ""}'
        if keep is not None and not keep(issue, line):
            continue
        when = str(resolution.get("at") or summary.get("at") or "")
        entries.append((when, line))
    entries.sort(key=lambda e: e[0], reverse=True)
    out: List[str] = []
    used = 0
    for _, line in entries:
        if used + len(line) + 1 > limit:
            break
        out.append(line)
        used += len(line) + 1
    return "\n".join(out)


def open_issues_list(run: Dict[str, Any], limit: int = OPEN_ISSUES_MAX_CHARS) -> str:
    lines: List[str] = []
    used = 0
    for issue in run.get("issues") or []:
        if issue.get("status") not in review_runs.OPEN_STATUSES:
            continue
        line = f"- [{issue.get('id')}] {_issue_title(issue)} ({issue.get('status')})"
        if used + len(line) + 1 > limit:
            break
        lines.append(line)
        used += len(line) + 1
    return "\n".join(lines)


def blocked_paths() -> str:
    ignored = storage.get_settings().get("ignored_ref_files") or []
    return ", ".join(str(p) for p in ignored[:30] if isinstance(p, str))


def harness_briefing(run_id: str, run: Dict[str, Any], key: str, is_private: IsPrivate = None,
                     keep_decision: Optional[Callable[[Dict[str, Any], str], bool]] = None, rulings: str = "",
                     ahead: str = "") -> str:
    """The first-turn briefing for a harness thread (prompts/harness-review-thread.md).

    With `is_private` (a suggestion prompt while an endpoint is on for explicit text) the briefing leaves
    out decisions and preferences a harness must not see, and the letter, which can quote them."""
    from api.services.assist_helpers import load_simple_prompt
    from api.services.review_templates import render_template
    from api.services.writing_preferences import with_preferences
    meta = run.get("run") or {}
    issue = find_issue(run, key)
    has_summary = is_private is None and (review_runs.run_dir(run_id) / "summary.md").is_file()
    values = {
        "run_id": run_id,
        "template_name": meta.get("template_name") or meta.get("template_id") or "Review",
        "target": meta.get("target") or "",
        "summary_path": f"outputs/reviews/{run_id}/summary.md" if has_summary else "",
        "issue_json": issue_json(issue) if issue else "",
        "general": "yes" if issue is None else "",
        "open_issues": open_issues_list(run) if issue is None else "",
        "decisions": drop_private_lines(decisions_from_other_threads(run_id, run, key, keep=keep_decision), is_private),
        "rulings": rulings,
        "ahead": ahead,
        "blocked": blocked_paths(),
    }
    briefing = render_template(load_simple_prompt("harness-review-thread.md"), values).strip()
    return with_preferences(briefing, storage.workspace_dir, storage.get_settings(), is_private)


def resumed_update(run_id: str, run: Dict[str, Any], key: str, rulings: str = "", is_private: IsPrivate = None) -> str:
    """What the author settled, for a thread that goes on from the conversation that wrote its suggestion:
    that one was briefed before the author had read anything."""
    decisions = drop_private_lines(decisions_from_other_threads(run_id, run, key), is_private)
    parts = [f"THE AUTHOR'S RULINGS FOR THIS CHAPTER, as they are now (decided, so keep to them in any wording):\n{rulings}"
             if rulings else "",
             f"DECISIONS MADE IN OTHER THREADS, as they are now (latest first):\n{decisions}" if decisions else ""]
    return "\n\n".join(p for p in parts if p)


# Sent with every writing turn: the briefing goes out once, and later turns drift from it.
FACT_CHECK = (
    "FACT CHECK: before you write a line that states a story fact from outside the passage you are changing "
    "(a time, a count, how long something lasted, who did, saw or knows what), look it up unless you already did in this thread: `margin_search` with "
    "three to five distinctive words, limited to chapters up to the one under review, then read the lines it points "
    "to. In your reply, name the chapter each such fact came from. If you cannot find it, say so instead of writing "
    "it as settled. A change of wording that states no such fact needs no lookup."
)

# Discuss only answers, so the check applies just to wording the author might go on to apply.
FACT_CHECK_DISCUSS = (
    "FACT CHECK: only if your reply offers wording for the text, and that wording states a story fact from outside "
    "the passage (a time, a count, how long something lasted, who did, saw or knows what), look the fact up first "
    "unless you already did in this thread: `margin_search` with three to five distinctive words, limited to chapters "
    "up to the one under review, then read the lines it points to. Beside the wording, name the chapter the fact came "
    "from, or say you could not find it. Any other reply needs no lookup under this rule."
)

MODE_INSTRUCTIONS = {
    "discuss": "MODE: Discuss. Do not edit, create or delete files. Answer, or propose wording inline in your reply.\n\n" + FACT_CHECK_DISCUSS,
    "propose": "MODE: Propose. Write the proposed change to the files now; it will be reviewed before it is kept.\n\n" + FACT_CHECK,
    "apply": "MODE: Apply. Make the change.\n\n" + FACT_CHECK,
}


def turn_message(mode: str, message: str, selected_text: Optional[str], changed: List[str]) -> str:
    """The per-turn part of a harness prompt: mode, outside changes, selection, the author's words."""
    parts = [MODE_INSTRUCTIONS.get(mode, MODE_INSTRUCTIONS["discuss"])]
    if changed:
        parts.append("FILES CHANGED OUTSIDE THIS THREAD SINCE YOUR LAST TURN: " + ", ".join(changed))
    if selected_text and selected_text.strip():
        parts.append(f"SELECTED TEXT:\n{selected_text.strip()}")
    parts.append(f"AUTHOR:\n{message.strip()}")
    return "\n\n".join(parts)


# ---------------------------------------------------------------------------
# Files changed since a time (the "outside this thread" delta, 6.2)
# ---------------------------------------------------------------------------

def _story_files(root: Path, include_plans: bool = False) -> Iterable[Path]:
    left_out = NON_STORY_FOLDERS if include_plans else NOT_ESTABLISHED_FOLDERS
    for path in root.rglob("*.md"):
        rel = path.relative_to(root)
        parts = rel.parts
        if any(p.startswith(".") for p in parts) or (parts and parts[0].lower() in left_out):
            continue
        yield path


def changed_since(iso_time: Optional[str], exclude: Iterable[str] = (), limit: int = CHANGED_FILES_LIMIT,
                  include_plans: bool = False) -> List[str]:
    """Workspace-relative markdown files modified after `iso_time` (POSIX paths, newest first)."""
    if not iso_time:
        return []
    try:
        since = datetime.fromisoformat(iso_time).timestamp()
    except ValueError:
        return []
    root = storage.workspace_dir
    if not root.is_dir():
        return []
    skip = {e.replace("\\", "/") for e in exclude}
    found: List[Tuple[float, str]] = []
    for path in _story_files(root, include_plans):
        try:
            mtime = path.stat().st_mtime
        except OSError:
            continue
        rel = path.relative_to(root).as_posix()
        if mtime > since and rel not in skip:
            found.append((mtime, rel))
    found.sort(reverse=True)
    return [rel for _, rel in found[:limit]]


# ---------------------------------------------------------------------------
# Issue updates from threads
# ---------------------------------------------------------------------------

def mark_in_discussion(run_id: str, key: str) -> Optional[Dict[str, Any]]:
    """Link the issue to its thread; a pending issue becomes `in_discussion`. Returns the issue."""
    if key == GENERAL:
        return None
    run = review_runs.get_run(run_id)
    issue = find_issue(run, key)
    if issue is None:
        return None
    patch: Dict[str, Any] = {"thread_id": thread_session_id(run_id, key)}
    if issue.get("status") == "pending":
        patch["status"] = "in_discussion"
    if all(issue.get(k) == v for k, v in patch.items()):
        return issue
    return review_runs.update_issue(run_id, key, patch)


def create_adhoc_issue(run_id: str, anchor: Dict[str, Any], note: str = "", title: str = "") -> Dict[str, Any]:
    """A `passage` issue raised by the author from a selection (design 6.1, routing step 2)."""
    quote = str(anchor.get("exact_quote") or "").strip()
    file = str(anchor.get("file") or "").replace("\\", "/").lstrip("/")
    if not quote or not file:
        raise ValueError("A selection and its file are required.")
    parts = file.split("/")
    if not file.lower().endswith(".md") or any(p in ("", "..") or p.startswith(".") for p in parts) or ":" in file:
        raise ValueError("The selection must be in a markdown file in the workspace.")
    if len(quote) > MAX_SELECTION_CHARS:
        raise ValueError("The selection is too long.")
    clean_anchor = {
        "file": file,
        "prefix": str(anchor.get("prefix") or "")[-200:],
        "exact_quote": quote,
        "suffix": str(anchor.get("suffix") or "")[:200],
        "role": "primary",
    }
    issue = {
        "id": f"adhoc_{uuid.uuid4().hex[:10]}",
        "kind": "passage",
        "title": _clip(title, 80) if title.strip() else _clip(quote, 48),
        "category": "author_note",
        "severity": "minor",
        "diagnosis": _clip(note, 1000) if note.strip() else "Raised by the author from a selection.",
        "anchors": [clean_anchor],
        "origin": "author",
        "status": "pending",
        "chapter": file,
    }
    added = review_runs.append_issues(run_id, [issue], "queue")
    return added[0]
