"""Checks that a harness review really used `margin_search` (continuity reviews).

A harness can decide that the chapter summaries already answer a continuity question and skip
the scene search, however the prompt is worded. Summaries leave out most details, so a
contradiction is then missed without any sign of it. So Margin counts instead of trusting:
- the MCP bridge logs each search it answers, next to the run's recorded findings;
- after the run Margin compares the number of different searches with the review type's
  `context.scene_searches`, and asks the same session once to do the searches it skipped.

Deliberately imports nothing from storage, so the bridge can use it.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Callable, Dict, FrozenSet, List, Optional

from api.services.scene_search import build_match_query, collect_documents, natural_key

SESSIONS_REL = ("outputs", "cache", "review_sessions")
MAX_LOGGED_QUERY_CHARS = 300


def _session_file(workspace: Path, session_id: str, suffix: str) -> Path:
    safe = re.sub(r"[^\w\-.]", "_", str(session_id).strip()) or "latest"
    return Path(workspace).joinpath(*SESSIONS_REL) / f"{safe}_{suffix}"


def log_search(workspace: Path, session_id: Optional[str], query: str) -> None:
    """Note a search the bridge answered. Only review runs have a session file, so others are skipped."""
    if not session_id or not _session_file(workspace, session_id, "issues.json").exists():
        return
    line = json.dumps({"query": " ".join(query.split())[:MAX_LOGGED_QUERY_CHARS]}, ensure_ascii=False)
    try:
        with open(_session_file(workspace, session_id, "searches.jsonl"), "a", encoding="utf-8", newline="\n") as fh:
            fh.write(line + "\n")
    except OSError as e:
        print(f"[Review search] could not log a search: {type(e).__name__}")


def clear_searches(workspace: Path, session_id: str) -> None:
    _session_file(workspace, session_id, "searches.jsonl").unlink(missing_ok=True)


def searches_run(workspace: Path, session_id: str) -> List[str]:
    """The run's different searches, in order. The same words in another order count once."""
    try:
        lines = _session_file(workspace, session_id, "searches.jsonl").read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        return []
    seen: Dict[FrozenSet[str], str] = {}
    for line in lines:
        try:
            query = str(json.loads(line)["query"])
        except (ValueError, KeyError, TypeError):
            continue
        words = frozenset(build_match_query(query).split(" OR "))
        if words != {""}:
            seen.setdefault(words, query)
    return list(seen.values())


def has_earlier_chapters(workspace: Path, target_rel: str, is_blocked: Callable[[str], bool]) -> bool:
    """Whether the folder holds a searchable document before the target (there is none for chapter 1)."""
    if "/" not in target_rel:
        return False
    folder, cutoff = target_rel.split("/", 1)[0], natural_key(target_rel)
    return any(rel.split("/", 1)[0] == folder and natural_key(rel) < cutoff
               for rel in collect_documents(Path(workspace), is_blocked))


def requirement(target: str, minimum: int) -> str:
    """The run-header line that asks for the searches."""
    return (
        f"SCENE SEARCH (required): check the details of {target} against earlier chapters with at least {minimum} "
        f"different `margin_search(query=\"...\", up_to_chapter=\"{target}\")` calls. Margin logs the searches and "
        "sends the review back when they are missing.\n"
        "- Before judging continuity, list the concrete details this chapter relies on (objects, injuries, clothing, "
        "places, dates, promises, who knows what) and search for the ones most likely to conflict.\n"
        "- Chapter summaries only tell you where to look. A summary that doesn't mention a detail is not evidence "
        "that the detail is consistent.\n"
        "- Text search tools (grep and the like) on the chapter files don't replace `margin_search`: they find one exact wording in "
        "file order, while it matches word forms and ranks every earlier scene.\n"
    )


def follow_up_prompt(target: str, done: List[str], minimum: int) -> str:
    """One more turn for a review that searched too little."""
    ran = "; ".join(f'"{q}"' for q in done) if done else "none"
    missing = max(1, minimum - len(done))
    return (
        f"The continuity check of {target} isn't finished. Margin logged {len(done)} of the {minimum} scene searches "
        f"it needs (so far: {ran}).\n\n"
        f"Run at least {missing} more, each for a different detail:\n"
        "1. Pick the concrete details in the chapter that earlier chapters could contradict (objects, injuries, "
        "clothing, places, dates, promises, who knows what), above all the ones you only checked against a summary.\n"
        f"2. For each, call `margin_search(query=\"...\", up_to_chapter=\"{target}\")` with the words the detail would "
        "be written with. Try a second wording when the first finds nothing.\n"
        "3. Read the scenes it points to and compare them with the chapter.\n"
        "4. Record each new contradiction with `margin_record_review_issues`, citing the earlier passage. Don't record "
        "earlier findings again. If the details agree, record nothing: finding no problem is a valid result.\n\n"
        "Then stop with one sentence on what you checked. Don't output JSON."
    )


def shortfall_note(done: int, minimum: int) -> str:
    """Run note for the author when the searches are still missing at the end."""
    ran = "No scene searches were" if done == 0 else f"Only {done} of {minimum} scene searches were"
    return (f"{ran} run, so this review may have missed contradictions that the chapter summaries don't mention. "
            "Run it again for a fuller check.")
