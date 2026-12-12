"""Importable cross-chapter audit service (design 8.1, 8.3, 8.7, Phase 3d).

Provides direct Python entrypoints for cross-chapter continuity/voice/timeline audits
and cached audit-fact loading (`outputs/cache/audit_facts/`), so endpoint reviews and
threads can run or consult audits directly without spawning the MCP server.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

AUDIT_CACHE_SUBDIR = Path("outputs") / "cache" / "audit_facts"

AUDIT_KINDS = (
    "timeline",
    "physical_continuity",
    "knowledge_state",
    "character_voice",
)


def audit_cache_dir(workspace_dir: Path) -> Path:
    return Path(workspace_dir).resolve() / AUDIT_CACHE_SUBDIR


AUDIT_KIND_PATTERNS: Dict[str, tuple[str, ...]] = {
    "timeline": ("timeline",),
    "physical_continuity": ("physical_continuity", "phys_"),
    "knowledge_state": ("knowledge_state", "knowledge"),
    "character_voice": ("character_voice", "voice"),
}


def load_cached_audit_facts(
    workspace_dir: Path,
    kinds: Optional[List[str]] = None,
    max_chars: int = 8000,
) -> Dict[str, Any]:
    """Load cached per-chapter audit facts for Chunked-tier reviews (design 8.7).

    Supports both flat `<kind>.json` and margin_mcp_server's nested
    `outputs/cache/audit_facts/<extractor_type>/<rel_path>.json` layout.
    """
    cache_dir = audit_cache_dir(workspace_dir)
    if not cache_dir.is_dir():
        return {"facts": [], "summary_text": "", "count": 0}

    wanted = [k.lower() for k in (kinds or AUDIT_KINDS)]
    facts: List[Dict[str, Any]] = []
    lines: List[str] = []
    total_chars = 0

    for path in sorted(cache_dir.rglob("*.json")):
        rel_str = path.relative_to(cache_dir).as_posix().lower()
        matched_kind = None
        for k in wanted:
            pats = AUDIT_KIND_PATTERNS.get(k, (k,))
            if any(p in rel_str for p in pats):
                matched_kind = k
                break
        if not matched_kind:
            continue
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        rel_name = path.relative_to(cache_dir).as_posix()
        facts.append({"kind": matched_kind, "file": rel_name, "data": payload})
        snippet = json.dumps(payload, ensure_ascii=False)[:600]
        line = f"[{matched_kind} · {rel_name}] {snippet}"
        if total_chars + len(line) <= max_chars:
            lines.append(line)
            total_chars += len(line) + 1

    return {
        "facts": facts,
        "summary_text": "\n".join(lines),
        "count": len(facts),
    }


def run_audit(kind: str, **kwargs: Any) -> Dict[str, Any]:
    """Run one of the cross-chapter audits directly on the active endpoint."""
    norm = (kind or "").strip().lower()
    if norm not in AUDIT_KINDS:
        raise ValueError(f"Unsupported audit kind: {kind!r}")
    import margin_mcp_server as mcp

    fn_map = {
        "timeline": mcp.margin_audit_timeline,
        "physical_continuity": mcp.margin_audit_physical_continuity,
        "knowledge_state": mcp.margin_audit_knowledge_state,
        "character_voice": mcp.margin_audit_character_voice,
    }
    raw = fn_map[norm](**kwargs)
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {"result": parsed}
        except json.JSONDecodeError:
            return {"raw": raw}
    return {"result": raw}


# ---------------------------------------------------------------------------
# Timeline facts for endpoint reviews (design 8.3, 8.7)
#
# Endpoint reviews can't call the bridge's audit tools, so Margin extracts the same timeline
# facts with the review's own endpoint. Results share the bridge's 1-to-1 cache
# (`outputs/cache/audit_facts/timeline_markers/<path>.json`, keyed by the chapter's SHA-256),
# so a fact extracted by either side is reused by the other.
# ---------------------------------------------------------------------------

TIMELINE_EXTRACTOR = "timeline_markers"
TIMELINE_SYSTEM_PROMPT = (
    "You are a chronological timeline extractor. Extract time markers and sequence from the chapter.\n"
    "- Day & Date: Stated day of week, month, year, or relative day.\n"
    "- Time of Day: Morning, afternoon, specific clock time, night.\n"
    "- Elapsed Time & Gaps since prior events.\n"
    "- Primary Locations & Movement.\n"
    "- Sequential Plot Events.\n"
    "Answer with short bullet lines only, in story order. Do not quote long passages."
)
TIMELINE_MAX_TOKENS = 600
PREVIOUS_CHAPTERS = 2          # earlier chapters (reading order) whose timeline is given as facts


def timeline_user_prompt(rel_path: str, text: str) -> str:
    return f"CHAPTER: {Path(rel_path).name}\n\n{text}"


def chapter_hash(text: str) -> str:
    """SHA-256 of the chapter as the bridge hashes it (raw text, no newline normalization)."""
    import hashlib
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def read_chapter_raw(workspace_dir: Path, rel_path: str) -> Optional[str]:
    try:
        return (Path(workspace_dir) / rel_path).read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None


def _fact_cache_file(workspace_dir: Path, rel_path: str, extractor: str) -> Optional[Path]:
    """`<cache>/<extractor>/<folders>/<stem>.json`, the bridge's layout; None for unsafe paths."""
    parts = [p for p in rel_path.replace("\\", "/").strip("/").split("/") if p not in ("", ".", "..")]
    if not parts or any(p.startswith(".") for p in parts):
        return None
    parts[-1] = f"{Path(parts[-1]).stem}.json"
    return audit_cache_dir(workspace_dir) / extractor / Path(*parts)


def read_cached_fact(workspace_dir: Path, rel_path: str, extractor: str, content_hash: str) -> Optional[str]:
    """The cached extraction for this exact chapter text, or None."""
    path = _fact_cache_file(workspace_dir, rel_path, extractor)
    if path is None or not path.is_file():
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict) or payload.get("content_hash") != content_hash:
        return None
    data = payload.get("data")
    if isinstance(data, str):
        return data.strip() or None
    return json.dumps(data, ensure_ascii=False) if data else None


def write_cached_fact(workspace_dir: Path, rel_path: str, extractor: str, content_hash: str,
                      model: str, data: str) -> None:
    path = _fact_cache_file(workspace_dir, rel_path, extractor)
    if path is None or not data.strip():
        return
    from datetime import datetime, timezone
    payload = {"source_file": rel_path, "content_hash": content_hash, "model": model,
               "timestamp": datetime.now(timezone.utc).isoformat(), "data": data.strip()}
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    except OSError as e:
        print(f"[Audits] Could not cache timeline facts: {type(e).__name__}")


def timeline_chapters(order: List[str], target_rel: str, previous: int = PREVIOUS_CHAPTERS) -> List[str]:
    """The target's earlier chapters in reading order (closest last), then the target itself."""
    if target_rel not in order:
        return [target_rel]
    i = order.index(target_rel)
    return order[max(0, i - previous):i] + [target_rel]


def facts_block(facts: List[Tuple[str, str]], budget_chars: int) -> str:
    """Per-chapter timeline facts within `budget_chars`, each chapter trimmed to an equal share."""
    if not facts or budget_chars <= 0:
        return ""
    share = budget_chars // len(facts)
    blocks = []
    for rel, text in facts:
        header = f"### {rel}"
        room = share - len(header) - 1
        if room < 80:
            continue
        body = text.strip()
        if len(body) > room:
            body = body[:room].rsplit("\n", 1)[0].rstrip() or body[:room]
        blocks.append(f"{header}\n{body}")
    return "\n\n".join(blocks)
