"""The authoritative scene list for scene-scoped reviews (design 9.1).

Splits at Markdown headings and scene-break lines exactly as `scene_search.split_scenes`
does (same `_HEADING_RE` / `_BREAK_RE`), but never windows a long scene: a scene is what the
author sees as one. Indexes are 0-based and are what `scope.scene_indexes` refers to.
"""
from __future__ import annotations

from typing import Any, Dict, List, Sequence, Tuple

from api.services.scene_search import _BREAK_RE, _HEADING_RE


def _scene(heading: str, lines: List[Tuple[int, str]]) -> Dict[str, Any] | None:
    while lines and not lines[0][1].strip():
        lines = lines[1:]
    while lines and not lines[-1][1].strip():
        lines = lines[:-1]
    if not lines:
        return None
    return {"heading": heading, "start_line": lines[0][0], "end_line": lines[-1][0],
            "text": "\n".join(text for _, text in lines)}


def split_review_scenes(text: str) -> List[Dict[str, Any]]:
    """Scenes with `index`, `heading`, `start_line`, `end_line` (1-based, inclusive) and `text`."""
    text = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    scenes: List[Dict[str, Any]] = []
    heading, buf = "", []
    for line_no, line in enumerate(text.split("\n"), start=1):
        heading_match = _HEADING_RE.match(line)
        if heading_match or _BREAK_RE.match(line):
            scenes.append(_scene(heading, buf))
            buf = []
            if heading_match:
                heading = heading_match.group(1).strip()
            continue
        buf.append((line_no, line))
    scenes.append(_scene(heading, buf))
    kept = [s for s in scenes if s]
    for i, s in enumerate(kept):
        s["index"] = i
    return kept


def review_scenes(text: str) -> List[Dict[str, Any]]:
    """The scene list for the API: `[{index, heading, start_line, end_line}]`."""
    return [{k: s[k] for k in ("index", "heading", "start_line", "end_line")} for s in split_review_scenes(text)]


def pick_scenes(text: str, indexes: Sequence[int]) -> List[Dict[str, Any]]:
    """The chosen scenes (with text), in chapter order; unknown indexes are ignored."""
    wanted = set(indexes or ())
    return [s for s in split_review_scenes(text) if s["index"] in wanted]
