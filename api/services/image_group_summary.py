"""Plain-language summary of image-group (variants.json) changes for commit messages.

Pure functions over the file's text: nothing here reads or writes disk, so a
corrupt or half-written file can never be moved aside or rewritten (unlike
``VariantStore._load``). See ``image_variants`` for the file format.
"""
from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

#: Upper bound on summary lines so a large regrouping can't crowd out prose diffs.
MAX_SUMMARY_LINES = 20
_PROMPT_CHARS = 100

Groups = Dict[str, List[Dict[str, Any]]]


def parse_variant_groups(text: Optional[str]) -> Optional[Groups]:
    """Map group id -> variants. Missing/empty text is no groups; invalid JSON is None."""
    if not text or not text.strip():
        return {}
    try:
        data = json.loads(text)
    except ValueError:
        return None
    groups = data.get("groups") if isinstance(data, dict) else None
    if not isinstance(groups, dict):
        return None
    out: Groups = {}
    for gid, group in groups.items():
        variants = group.get("variants") if isinstance(group, dict) else None
        if isinstance(variants, list):
            out[str(gid)] = [v for v in variants if isinstance(v, dict) and v.get("path")]
    return out


def _name(path: str) -> str:
    return path.rsplit("/", 1)[-1]


def _describe_variant(v: Dict[str, Any]) -> str:
    """`b.png (edit, prompt: "…")` — kind and a short prompt when recorded."""
    details = [str(v.get("kind") or "variant")]
    prompt = " ".join(str(v.get("prompt") or "").split())
    if prompt:
        if len(prompt) > _PROMPT_CHARS:
            prompt = prompt[: _PROMPT_CHARS - 1].rstrip() + "…"
        details.append(f'prompt: "{prompt}"')
    return f"{_name(str(v['path']))} ({', '.join(details)})"


def _anchor(variants: List[Dict[str, Any]]) -> str:
    """Name a group by its first (original) image."""
    return _name(str(variants[0]["path"])) if variants else "unknown image"


def _changed_group_line(old: List[Dict[str, Any]], new: List[Dict[str, Any]]) -> Optional[str]:
    old_paths = {v["path"] for v in old}
    new_paths = {v["path"] for v in new}
    added = [v for v in new if v["path"] not in old_paths]
    removed = [v for v in old if v["path"] not in new_paths]
    parts = []
    if added:
        parts.append("added " + "; ".join(_describe_variant(v) for v in added))
    if removed:
        parts.append("removed " + ", ".join(_name(str(v["path"])) for v in removed))
    if not parts:
        return None
    return f"Image group for {_anchor(old or new)}: {' — '.join(parts)} (now {len(new)} variants)"


def _group_lines(before: Groups, after: Groups) -> List[str]:
    lines: List[str] = []
    for gid, variants in after.items():
        if gid not in before:
            listed = "; ".join(_describe_variant(v) for v in variants)
            lines.append(f"New image group for {_anchor(variants)} ({len(variants)} variants): {listed}")
        else:
            line = _changed_group_line(before[gid], variants)
            if line:
                lines.append(line)
    for gid, variants in before.items():
        if gid not in after:
            lines.append(f"Image group for {_anchor(variants)} dissolved ({len(variants)} variants ungrouped)")
    return lines


def summarize_image_group_changes(
    before_text: Optional[str], after_text: Optional[str], max_lines: int = MAX_SUMMARY_LINES
) -> List[str]:
    """Describe group changes between two versions of variants.json, one line each.

    `after_text` None means the file is being deleted.
    """
    if after_text is None:
        return ["All image variant groups removed (image-group file deleted)"]
    before = parse_variant_groups(before_text)
    after = parse_variant_groups(after_text)
    if after is None:
        return ["Image variant groups changed (file could not be parsed)"]
    lines = _group_lines(before or {}, after)
    if len(lines) > max_lines:
        extra = len(lines) - max_lines
        lines = lines[:max_lines] + [f"… and {extra} more image group change{'s' if extra != 1 else ''}"]
    return lines
