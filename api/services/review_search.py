"""Scene search for endpoint reviews and thread follow-ups (design 4.4, 8.4).

An endpoint can't call `margin_search`, so Margin runs the same scene index itself:
- **Earlier scenes:** before triage, the scenes from earlier chapters that share the target's
  names and the author's focus words are added to the review's context (budgeted per tier),
  so continuity and voice checks see what the story already established.
- **Follow-up locate:** a cross-file follow-up can search the whole workspace for the passage
  to change instead of needing the file named first.

The index is the one the MCP bridge uses (`outputs/cache/search/scenes.sqlite`); either side
refreshes it incrementally. Nothing here calls a model.
"""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, List, Optional, Sequence, Set, Tuple

from api.services.review_templates import _excerpt, file_blocked, focus_keywords
from api.services.scene_search import SceneIndex, SearchHit, collect_documents

INDEX_REL = Path("outputs") / "cache" / "search" / "scenes.sqlite"
MAX_QUERY_TERMS = 12
MIN_SCENE_CHARS = 200          # an excerpt shorter than this isn't worth its header
LOCATE_SEARCH_LIMIT = 8
LOCATE_PER_FILE = 2


@dataclass(frozen=True)
class EarlierScenes:
    text: str                  # the context block ("" when nothing was found or nothing fit)
    cited: List[str]           # "chapters/01.md:12-40" per scene included
    query: str


def search_scenes(
    workspace: Path,
    query: str,
    *,
    limit: int,
    ignored: Iterable[str] = (),
    folders: Optional[Sequence[str]] = None,
    up_to: Optional[str] = None,
) -> List[SearchHit]:
    """Refresh the workspace's scene index and search it; [] when search is unavailable."""
    blocked: Set[str] = set(ignored)
    index = SceneIndex(Path(workspace) / INDEX_REL)
    try:
        index.refresh(collect_documents(Path(workspace), lambda rel: file_blocked(rel, blocked)))
        return index.search(query, limit=limit, folders=folders, up_to=up_to)
    except (RuntimeError, sqlite3.Error, OSError) as e:
        print(f"[Review search] scene search unavailable: {type(e).__name__}")
        return []


def search_query(text: str, focus: str = "", max_terms: int = MAX_QUERY_TERMS) -> str:
    """Names in the text and the author's focus words, strongest first: what earlier scenes share."""
    weights = focus_keywords(text or "", focus or "")
    strong = sorted((w for w, n in weights.items() if n >= 2), key=lambda w: (-weights[w], w))
    return " ".join(strong[:max_terms])


def _scene_lines(workspace: Path, hit: SearchHit) -> str:
    try:
        text = (Path(workspace) / hit.path).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    lines = text.replace("\r\n", "\n").split("\n")
    return "\n".join(lines[hit.start_line - 1:hit.end_line]).strip()


def _scene_block(workspace: Path, hit: SearchHit, keywords, room: int) -> str:
    header = f"### {hit.path} · lines {hit.start_line}-{hit.end_line}" + (f" · {hit.heading}" if hit.heading else "")
    body = _excerpt(_scene_lines(workspace, hit), keywords, max(0, room - len(header) - 1))
    return f"{header}\n{body}" if body else ""


def earlier_scenes(
    workspace: Path,
    target_rel: str,
    target_text: str,
    focus: str,
    budget_chars: int,
    *,
    limit: int,
    exclude: Iterable[str] = (),
    ignored: Iterable[str] = (),
) -> EarlierScenes:
    """Scenes from chapters before the target (same folder) that share its names and focus words."""
    query = search_query(target_text, focus)
    if not query or limit <= 0 or budget_chars < MIN_SCENE_CHARS or "/" not in target_rel:
        return EarlierScenes("", [], query)
    skip = {target_rel, *exclude}
    folder = target_rel.split("/", 1)[0]
    hits = [h for h in search_scenes(workspace, query, limit=limit * 2, ignored=ignored, folders=[folder],
                                     up_to=target_rel) if h.path not in skip][:limit]
    keywords = focus_keywords(target_text or "", focus or "")
    per_scene = max(MIN_SCENE_CHARS, budget_chars // max(1, len(hits)))
    blocks: List[str] = []
    cited: List[str] = []
    used = 0
    for hit in hits:
        room = min(per_scene, budget_chars - used)
        if room < MIN_SCENE_CHARS:
            break
        block = _scene_block(workspace, hit, keywords, room)
        if not block:
            continue
        blocks.append(block)
        cited.append(f"{hit.path}:{hit.start_line}-{hit.end_line}")
        used += len(block) + 2
    return EarlierScenes("\n\n".join(blocks), cited, query)


def locate_files(workspace: Path, query: str, ignored: Iterable[str] = (),
                 limit: int = LOCATE_SEARCH_LIMIT) -> List[str]:
    """Files whose scenes best match `query`, best first, each once."""
    seen: List[str] = []
    for hit in search_scenes(workspace, query, limit=limit, ignored=ignored):
        if hit.path not in seen:
            seen.append(hit.path)
    return seen


def workspace_candidates(workspace: Path, query: str, locate_in_file, ignored: Iterable[str] = (),
                         max_hits: int = 5) -> List[dict]:
    """Follow-up candidates across the workspace: the best paragraphs of the best-matching files.

    `locate_in_file(rel, text, query)` ranks one file's paragraphs (review_thread_edit).
    """
    out: List[dict] = []
    for rel in locate_files(workspace, query, ignored):
        try:
            text = (Path(workspace) / rel).read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")
        except OSError:
            continue
        out.extend(locate_in_file(rel, text, query)[:LOCATE_PER_FILE])
        if len(out) >= max_hits:
            break
    return out[:max_hits]


def scene_budget(window_tokens: int, chars_per_token: float, tier: str) -> int:
    """Characters of earlier scenes a tier can afford: none on Minimal, a small share otherwise."""
    share = {"whole": 0.12, "windowed": 0.10, "chunked": 0.05}.get(tier, 0.0)
    return min(4000, int(window_tokens * chars_per_token * share))


def describe(found: EarlierScenes) -> Tuple[str, str]:
    """(telemetry text, run note) for the search step."""
    if not found.cited:
        return f"Scene search for '{found.query}': no earlier scenes added.", ""
    listing = "\n".join(f"- {c}" for c in found.cited)
    note = (f"Margin's scene search added {len(found.cited)} earlier "
            f"scene{'s' if len(found.cited) != 1 else ''} as context.")
    return f"Scene search for '{found.query}':\n{listing}", note
