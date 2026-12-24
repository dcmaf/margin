"""Planning threads: conversations that keep documents in `plans/` up to date.

    outputs/plans/<thread_id>/thread.json     title, plan documents, settings
    outputs/plans/<thread_id>/chat.md         the ordinary chat it started from, if any
    outputs/plans/<thread_id>/threads/...     turns and changesets, laid out as in a review run

The documents are the plan and the conversation is a working record, so deleting a thread never
touches `plans/`.
"""
from __future__ import annotations

import shutil
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence

from api.routers import assist
from api.services import review_runs, review_threads as threads, thread_homes
from api.services.agent_turn import PromptContext
from api.services.assist_helpers import load_simple_prompt
from api.services.file_storage import storage
from api.services.filter_tags import placeholders_added
from api.services.folder_rules import PLANS_FOLDER, PLANS_MANIFEST, is_plan_path
from api.services.harness_privacy import IsPrivate, drop_private_lines, fail_closed
from api.services.plan_docs import ARC_FILE, Plan, load_plans
from api.services.review_pipeline import harness_private_text
from api.services.review_templates import render_template

KEY = threads.GENERAL          # each planning thread is its own home with a single conversation
MODES = ("discuss", "update", "draft", "interview", "answers")
INTERVIEW_MODES = ("interview", "answers")
INTERVIEW_REQUEST = "Interview me about this plan."
MAX_TITLE_CHARS = 150
MAX_DOCS = 8
MAX_CHAT_CHARS = 20_000
CONVERSATION_MAX_CHARS = 12_000
ARC_PATH = f"{PLANS_FOLDER}/{ARC_FILE}"
CHAPTER_INDEX = "chapters/CHAPTERS.md"

_lock = threading.RLock()


class PlanThreadNotFound(FileNotFoundError):
    """No planning thread with that id."""


def _now() -> str:
    # Finer than a second: plans changed after this time are reported to the agent as outside edits
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _folder(thread_id: str) -> Path:
    if not thread_homes.is_plan_thread(thread_id):
        raise ValueError("Invalid planning thread id.")
    return thread_homes.home_dir(thread_id)


def _is_blocked(rel: str) -> bool:
    return assist.is_blocked(rel, set(storage.get_settings().get("ignored_ref_files") or []))


def workspace_plans() -> List[Plan]:
    return load_plans(storage.workspace_dir, _is_blocked)


# ---------------------------------------------------------------------------
# Threads
# ---------------------------------------------------------------------------

def _clean_docs(docs: Sequence[str]) -> List[str]:
    """Known, unblocked plans without repeats (ValueError otherwise)."""
    known = {p.path for p in workspace_plans()}
    clean = list(dict.fromkeys(str(d).replace("\\", "/").strip("/") for d in docs))
    if not clean:
        raise ValueError("A planning thread needs at least one plan.")
    if len(clean) > MAX_DOCS:
        raise ValueError(f"A planning thread can hold up to {MAX_DOCS} plans.")
    missing = [d for d in clean if d not in known]
    if missing:
        raise ValueError(f"Not a plan in this workspace: {', '.join(missing)}")
    return clean


def _clean_title(title: str) -> str:
    return " ".join((title or "").split())[:MAX_TITLE_CHARS].strip()


def _save(meta: Dict[str, Any]) -> Dict[str, Any]:
    review_runs._write_json(_folder(meta["id"]) / "thread.json", meta)
    return meta


def create_thread(docs: Sequence[str], title: str = "", chat: str = "") -> Dict[str, Any]:
    clean = _clean_docs(docs)
    first = next(p for p in workspace_plans() if p.path == clean[0])
    now = _now()
    with _lock:
        meta = _save({
            "id": f"pln_{uuid.uuid4().hex[:12]}", "title": _clean_title(title) or first.title, "docs": clean,
            "keep_updated": True, "created_at": now, "updated_at": now,
        })
        if chat.strip():
            # The end of a long chat is where its decisions are
            review_runs._write_atomic(_folder(meta["id"]) / "chat.md", chat.strip()[-MAX_CHAT_CHARS:])
    return meta


def get_meta(thread_id: str) -> Dict[str, Any]:
    meta = review_runs._read_json(_folder(thread_id) / "thread.json", None)
    if not isinstance(meta, dict):
        raise PlanThreadNotFound(thread_id)
    return {**meta, "id": thread_id, "docs": [d for d in meta.get("docs") or [] if isinstance(d, str)],
            "keep_updated": meta.get("keep_updated") is not False}


def list_threads() -> List[Dict[str, Any]]:
    """Every planning thread, most recently used first."""
    root = thread_homes.plan_threads_root()
    if not root.is_dir():
        return []
    found = []
    for folder in root.iterdir():
        if not (thread_homes.is_plan_thread(folder.name) and folder.is_dir()):
            continue
        try:
            meta = get_meta(folder.name)
        except PlanThreadNotFound:
            continue
        found.append({**meta, "session_id": threads.thread_session_id(folder.name, KEY),
                      "turns": len(threads.load_turns(folder.name, KEY))})
    return sorted(found, key=lambda m: str(m.get("updated_at") or ""), reverse=True)


def update_thread(thread_id: str, *, title: Optional[str] = None, docs: Optional[Sequence[str]] = None,
                  keep_updated: Optional[bool] = None) -> Dict[str, Any]:
    with _lock:
        meta = get_meta(thread_id)
        if title is not None:
            if not _clean_title(title):
                raise ValueError("A title is required.")
            meta["title"] = _clean_title(title)
        if docs is not None:
            meta["docs"] = _clean_docs(docs)
        if keep_updated is not None:
            meta["keep_updated"] = keep_updated
        return _save(meta)


def delete_thread(thread_id: str) -> None:
    """Remove the conversation and its change history. The plans themselves stay as they are."""
    with _lock:
        get_meta(thread_id)
        shutil.rmtree(_folder(thread_id))
    storage.delete_simple_ai_logs_by_session(threads.thread_session_id(thread_id, KEY))


def record_rename(old_path: str, new_path: str) -> None:
    """Keep threads pointing at a plan that was renamed."""
    if not is_plan_path(old_path):
        return
    with _lock:
        for meta in list_threads():
            if old_path in meta["docs"]:
                stored = get_meta(meta["id"])
                stored["docs"] = [new_path if d == old_path else d for d in stored["docs"]]
                _save(stored)


# ---------------------------------------------------------------------------
# Finishing a turn
# ---------------------------------------------------------------------------

def _is_plan_doc(rel: str) -> bool:
    return is_plan_path(rel) and rel.count("/") == 1 and rel.lower().endswith(".md") and rel != PLANS_MANIFEST


def _docs_after(docs: List[str], manifest: Dict[str, Any]) -> List[str]:
    """The thread's plans after a turn: files the agent added join it, renamed ones follow."""
    out = list(docs)
    for f in manifest.get("files") or []:
        path, kind = f["path"], f.get("kind")
        if kind == "renamed" and f.get("from_path") in out:
            out = [path if d == f["from_path"] else d for d in out]
        elif kind == "created" and _is_plan_doc(path) and path not in out and len(out) < MAX_DOCS:
            out.append(path)
    return out


def finish_turn(thread_id: str, record: Dict[str, Any]) -> Dict[str, Any]:
    """Store a turn; returns the `thread_done` payload."""
    from api.services import review_changesets as cs
    with _lock:
        stored = threads.append_turn(thread_id, KEY, {**record, "at": _now()})
        meta = get_meta(thread_id)
        for cs_id in record.get("changeset_ids") or []:
            meta["docs"] = _docs_after(meta["docs"], cs.get_changeset(cs_id, thread_id)["manifest"])
        meta["updated_at"] = stored["at"]
        _save(meta)
    return {"status": "thread_done", "issue_id": KEY, "turn": stored, "thread": meta}


def check_changes(manifest: Dict[str, Any], written_paths: Sequence[str],
                  chapter: str = "") -> Optional[Dict[str, Any]]:
    """A warning when a turn saved the filter's placeholders, or wrote where it may not: an update
    writes in `plans/`, and a draft only its `chapter`."""
    files = manifest.get("files") or []
    filtered = [f["path"] for f in files if placeholders_added(
        "\n\n".join(h["before_text"] for h in f.get("hunks") or []),
        "\n\n".join(h["after_text"] for h in f.get("hunks") or []))]
    outside = [f["path"] for f in files
               if (f["path"] != chapter if chapter else not is_plan_path(f["path"]))]
    allowed = f"other than {chapter}" if chapter else "outside plans/"
    beyond = _outside_workspace(written_paths)
    parts = []
    if filtered:
        parts.append(f"This update replaced original wording in {', '.join(filtered)} with the content filter's "
                     "placeholder text. Reject it to get your wording back.")
    if outside:
        parts.append(f"The agent changed files {allowed}: {', '.join(outside)}. "
                     "They are listed in the change card, so you can reject them.")
    if beyond:
        parts.append(f"The agent also wrote outside this workspace ({', '.join(beyond)}), possibly to its own "
                     "memory. Margin cannot undo that.")
    return {"paths": filtered + outside + beyond, "message": " ".join(parts)} if parts else None


def _outside_workspace(written_paths: Sequence[str]) -> List[str]:
    """File names (never host paths) of reported writes that are not in the workspace."""
    root = storage.workspace_dir.resolve()
    names = []
    for raw in written_paths:
        path = Path(raw)
        if path.is_absolute() and not path.resolve().is_relative_to(root) and path.name not in names:
            names.append(path.name)
    return names


# ---------------------------------------------------------------------------
# Prompt
# ---------------------------------------------------------------------------

BRIDGE_FILTERED = (
    "--- MARGIN MCP BRIDGE ---\n"
    "The `margin-nsfw-bridge` MCP server is active. Read chapters and plans with "
    "`margin_get_sanitized_document(relative_path)`, and find earlier details with `margin_search(query)` "
    "(`folder=\"plans\"` searches plans).\n"
    "That tool may show a passage as a bracketed placeholder, such as [INTIMATE SCENE: ...]. The file itself "
    "still holds the author's wording. Never write a placeholder into a file and never save a whole file from "
    "what you read: edit only the lines you mean to change, and leave passages shown as placeholders alone.\n"
    "-------------------------------"
)

BRIDGE_NATIVE = (
    "--- MARGIN MCP BRIDGE (SEARCH) ---\n"
    "The `margin-nsfw-bridge` MCP server is active. Find earlier details with `margin_search(query)` "
    "(`folder=\"plans\"` searches plans). Read and edit files with your own tools.\n"
    "----------------------------------"
)


def bridge_block(filtered: bool) -> str:
    """How to use the bridge; `filtered`: the agent reads files through the content filter."""
    return BRIDGE_FILTERED if filtered else BRIDGE_NATIVE


MODE_LINES = {
    "discuss": "MODE: Discuss. Do not edit, create or delete files. Answer in your reply.",
    "update": ("MODE: Update plan. When something here is decided, edit this thread's plans to match, writing only "
               "inside plans/, and say briefly what you changed. If nothing is decided yet, just answer."),
}


def writes(mode: str, keep_updated: bool) -> bool:
    """Whether a turn may change files. Interview answers go into the plan only while it is kept updated."""
    return keep_updated if mode == "answers" else mode not in ("discuss", "interview")


def interview_instructions(mode: str, keep_updated: bool) -> str:
    """The MODE line and rules of an interview turn (prompts/plan-interview.md)."""
    if mode == "interview":
        line = "MODE: Interview. Ask the first round of questions. Do not edit, create or delete files."
    elif writes(mode, keep_updated):
        line = ("MODE: Interview answers. Record what the author settled in this thread's plans, writing only inside "
                "plans/, and say briefly what you changed. Then ask the next round or finish.")
    else:
        line = ("MODE: Interview answers. The author is not updating the plan yet, so do not edit, create or delete "
                "files. Ask the next round or finish.")
    return f"{line}\n\n{load_simple_prompt('plan-interview.md').strip()}"


def _conversation(turns: List[Dict[str, Any]], is_private: IsPrivate = None) -> str:
    """The latest turns within the limit, for an agent that has not seen them (a switch of helper).
    An endpoint's replies can quote explicit text, so `is_private` lines are left out of replies."""
    blocks: List[str] = []
    used = 0
    for t in reversed(turns):
        block = f"AUTHOR: {t.get('message') or ''}\nPLANNER: {drop_private_lines(t.get('reply') or '', is_private) or '(no answer)'}"
        if used + len(block) > CONVERSATION_MAX_CHARS:
            break
        blocks.append(block)
        used += len(block)
    return "\n\n".join(reversed(blocks))


def briefing(meta: Dict[str, Any], turns: List[Dict[str, Any]], is_private: IsPrivate = None) -> str:
    """The first message an agent gets in this thread (prompts/harness-plan-thread.md)."""
    chat = _folder(meta["id"]) / "chat.md"

    def available(rel: str) -> str:
        return rel if (storage.workspace_dir / rel).is_file() and not _is_blocked(rel) else ""

    return render_template(load_simple_prompt("harness-plan-thread.md"), {
        "title": meta["title"],
        "arc_path": "" if ARC_PATH in meta["docs"] else available(ARC_PATH),
        "chapter_index": available(CHAPTER_INDEX),
        "blocked": threads.blocked_paths(),
        "earlier_chat": chat.read_text(encoding="utf-8") if chat.is_file() else "",
        "conversation": _conversation(turns, is_private),
    }).strip()


def _doc_lines(docs: List[str]) -> List[str]:
    plans = {p.path: p for p in workspace_plans()}
    lines = []
    for doc in docs:
        plan = plans.get(doc)
        if plan is None:
            continue
        size = f"; {plan.words:,} words, aim for {plan.word_limit:,}, so trim it when you next update it" if plan.needs_trimming else ""
        lines.append(f"- {doc} (status: {plan.status or 'not set'}{size})")
    return lines


def message_text(meta: Dict[str, Any], mode: str, message: str, selected_text: Optional[str],
                 active_file: Optional[str], changed: List[str], instructions: str = "") -> str:
    """The per-turn part of the prompt. The open chapter is never included, only text sent on purpose."""
    parts = [instructions or MODE_LINES.get(mode, MODE_LINES["discuss"]),
             "PLANS IN THIS THREAD:\n" + ("\n".join(_doc_lines(meta["docs"])) or "- none left; ask before creating one")]
    if changed:
        parts.append("CHANGED SINCE YOUR LAST TURN, by the author or by rejecting your edits (read again before "
                     "relying on them): " + ", ".join(changed))
    if selected_text and selected_text.strip():
        source = f" (from {active_file})" if active_file else ""
        parts.append(f"SELECTED TEXT{source}:\n{selected_text.strip()}")
    parts.append(f"AUTHOR:\n{message.strip()}")
    return "\n\n".join(parts)


def build_prompt(meta: Dict[str, Any], mode: str, message: str, selected_text: Optional[str],
                 active_file: Optional[str], ctx: PromptContext, draft: Optional[Callable[[bool], str]] = None):
    """(prompt, prompt for the log, stored parts). `draft` gives a Draft turn's instructions; its argument
    says whether the agent reads files through the content filter."""
    bridge = bridge_block(ctx.endpoint) if ctx.bridge else ""
    brief = "" if ctx.resume_id else briefing(meta, ctx.turns, fail_closed(harness_private_text(ctx.endpoint)))
    since = ctx.turns[-1].get("at") if ctx.resume_id and ctx.turns else None
    instructions = draft(ctx.bridge and ctx.endpoint) if draft else (
        interview_instructions(mode, meta["keep_updated"]) if mode in INTERVIEW_MODES else "")
    text = message_text(meta, mode, message, selected_text, active_file,
                        threads.changed_since(since, include_plans=True), instructions)
    logged, parts = threads.logged_prompt(
        meta["id"], [("bridge", bridge, True), ("briefing", brief, True), ("message", text, False)])
    return "\n\n".join(p for p in (bridge, brief, text) if p), logged, parts
