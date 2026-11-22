"""Scene-level BM25 search: chunking, incremental indexing, ranking, and the MCP tool."""
import json
import os
from pathlib import Path
from unittest.mock import patch

import pytest

from api.services.scene_search import (
    MAX_CHUNK_CHARS,
    SceneIndex,
    build_match_query,
    collect_documents,
    natural_key,
    split_scenes,
)


def _write(path: Path, text: str, bump: int = 0) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    if bump:
        st = path.stat()
        os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + bump * 1_000_000_000))


@pytest.fixture
def workspace(tmp_path):
    ws = tmp_path / "ws"
    _write(ws / "chapters" / "ch1.md",
           "# Arrival\n\nMara stepped off the ferry. A thin scar crossed her left hand.\n\n"
           "***\n\nKai waited by the lighthouse with a lantern.\n")
    _write(ws / "chapters" / "ch2.md",
           "# The Argument\n\nKai argued with his father about the boat.\n")
    _write(ws / "chapters" / "ch10.md",
           "# Reveal\n\nMara admitted the scar came from the Veil.\n")
    _write(ws / "characters" / "mara.md", "Mara Venn. Ferry pilot. Scar on left hand.\n")
    _write(ws / "chapters" / "CHAPTERS.md", "- ch1.md — Mara arrives\n")
    _write(ws / "outputs" / "notes.md", "Mara mara mara\n")
    _write(ws / ".margin-shadow" / "chapters" / "ch1.md", "Mara scar\n")
    _write(ws / "README.md", "Mara\n")
    return ws


@pytest.fixture
def index(tmp_path):
    return SceneIndex(tmp_path / "index" / "scenes.sqlite")


class TestSplitScenes:
    def test_headings_and_breaks_split_scenes_and_carry_heading(self):
        scenes = split_scenes("# One\n\nAlpha.\n\n* * *\n\nBeta.\n\n## Two\nGamma.\n")
        assert [(s.heading, s.text) for s in scenes] == [
            ("One", "Alpha."), ("One", "Beta."), ("Two", "Gamma."),
        ]
        assert [s.ordinal for s in scenes] == [1, 2, 3]

    def test_line_numbers_are_one_based_and_inclusive(self):
        scenes = split_scenes("# H\n\nfirst\nsecond\n\n---\nthird\n")
        assert (scenes[0].start_line, scenes[0].end_line) == (3, 4)
        assert (scenes[1].start_line, scenes[1].end_line) == (7, 7)

    def test_crlf_matches_lf(self):
        lf = split_scenes("# H\n\nA.\n\n***\n\nB.\n")
        crlf = split_scenes("# H\r\n\r\nA.\r\n\r\n***\r\n\r\nB.\r\n")
        assert lf == crlf

    def test_long_scene_is_windowed_at_paragraph_breaks(self):
        para = ("word " * 200).strip()
        text = "\n\n".join([para] * 10)
        scenes = split_scenes(text)
        assert len(scenes) > 1
        assert all(len(s.text) <= MAX_CHUNK_CHARS + len(para) + 2 for s in scenes)
        assert "".join(s.text.replace("\n", "") for s in scenes) == text.replace("\n", "")

    def test_empty_and_break_only_documents_yield_nothing(self):
        assert split_scenes("") == []
        assert split_scenes("***\n\n---\n") == []


class TestQueryAndOrdering:
    def test_fts_operators_are_quoted_as_plain_words(self):
        assert build_match_query('Mara NEAR(scar) "hand* OR') == '"mara" OR "near" OR "scar" OR "hand" OR "or"'

    def test_query_without_words_is_empty(self):
        assert build_match_query("  *** ()  ") == ""

    def test_natural_key_orders_numbers_numerically(self):
        paths = ["chapters/ch10.md", "chapters/ch2.md", "chapters/ch1.md"]
        assert sorted(paths, key=natural_key) == ["chapters/ch1.md", "chapters/ch2.md", "chapters/ch10.md"]


class TestCollectDocuments:
    def test_skips_manifests_outputs_dotdirs_root_files_and_blocked(self, workspace):
        docs = collect_documents(workspace, is_blocked=lambda rel: rel == "chapters/ch2.md")
        assert sorted(docs) == ["chapters/ch1.md", "chapters/ch10.md", "characters/mara.md"]


class TestSceneIndex:
    def test_ranks_scene_with_more_rare_terms_first(self, workspace, index):
        index.refresh(collect_documents(workspace))
        hits = index.search("Mara scar left hand")
        assert hits[0].path in {"chapters/ch1.md", "characters/mara.md"}
        assert {h.path for h in hits} >= {"chapters/ch1.md", "chapters/ch10.md", "characters/mara.md"}
        assert all(h.score > 0 for h in hits)
        assert hits == sorted(hits, key=lambda h: -h.score)

    def test_porter_stemming_matches_inflections(self, workspace, index):
        index.refresh(collect_documents(workspace))
        hits = index.search("argue")
        assert [(h.path, h.heading) for h in hits] == [("chapters/ch2.md", "The Argument")]
        assert "**argued**" in hits[0].snippet

    def test_hit_points_at_the_scene_lines(self, workspace, index):
        index.refresh(collect_documents(workspace))
        hit = index.search("lantern")[0]
        assert (hit.path, hit.ordinal, hit.start_line, hit.end_line) == ("chapters/ch1.md", 2, 7, 7)

    def test_up_to_excludes_later_chapters_only_in_that_folder(self, workspace, index):
        index.refresh(collect_documents(workspace))
        paths = {h.path for h in index.search("scar", up_to="chapters/ch2.md")}
        assert paths == {"chapters/ch1.md", "characters/mara.md"}

    def test_folder_filter(self, workspace, index):
        index.refresh(collect_documents(workspace))
        assert {h.path for h in index.search("scar", folders=["characters"])} == {"characters/mara.md"}

    def test_limit_is_clamped(self, workspace, index):
        index.refresh(collect_documents(workspace))
        assert len(index.search("Mara", limit=1)) == 1
        assert len(index.search("Mara", limit=0)) == 1

    def test_refresh_is_incremental(self, workspace, index):
        first = index.refresh(collect_documents(workspace))
        assert (first.reindexed, first.removed) == (4, 0)
        second = index.refresh(collect_documents(workspace))
        assert (second.reindexed, second.removed) == (0, 0)

        _write(workspace / "chapters" / "ch2.md", "# The Argument\n\nKai sulked by the harbour.\n", bump=5)
        (workspace / "chapters" / "ch10.md").unlink()
        third = index.refresh(collect_documents(workspace))
        assert (third.reindexed, third.removed) == (1, 1)
        assert index.search("argued") == []
        assert [h.path for h in index.search("harbour")] == ["chapters/ch2.md"]
        assert "chapters/ch10.md" not in {h.path for h in index.search("Veil")}

    def test_touch_without_content_change_does_not_reindex(self, workspace, index):
        index.refresh(collect_documents(workspace))
        p = workspace / "chapters" / "ch1.md"
        _write(p, p.read_text(encoding="utf-8"), bump=5)
        assert index.refresh(collect_documents(workspace)).reindexed == 0

    def test_persists_across_instances(self, workspace, index):
        index.refresh(collect_documents(workspace))
        again = SceneIndex(index.db_path)
        assert again.search("lantern")[0].path == "chapters/ch1.md"


class TestMarginSearchTool:
    def _run(self, workspace, mcp_enabled=False, settings=None, **kwargs):
        import margin_mcp_server as m
        with patch.object(m, "get_workspace_dir", return_value=workspace.resolve()), \
             patch.object(m, "get_margin_settings", return_value=settings or {}), \
             patch.object(m, "is_mcp_enabled", return_value=mcp_enabled), \
             patch.object(m, "_sanitize_block", return_value="[INTIMATE SCENE: redacted]") as sanitize:
            m._SEARCH_SNIPPET_CACHE.clear()
            out = m.margin_search(**kwargs)
        return out, sanitize

    def test_returns_ranked_json_and_stores_index_under_outputs(self, workspace):
        out, _ = self._run(workspace, query="lantern")
        data = json.loads(out)
        assert data["results"][0]["path"] == "chapters/ch1.md"
        assert data["results"][0]["lines"] == "7-7"
        assert (workspace / "outputs" / "cache" / "search" / "scenes.sqlite").exists()

    def test_respects_ignored_ref_files(self, workspace):
        out, _ = self._run(workspace, settings={"ignored_ref_files": ["characters/CHARACTERS.md"]}, query="scar")
        assert "characters/mara.md" not in {r["path"] for r in json.loads(out)["results"]}

    def test_up_to_chapter_resolves_relative_path(self, workspace):
        out, _ = self._run(workspace, query="scar", up_to_chapter="chapters/ch2.md")
        data = json.loads(out)
        assert data["up_to_chapter"] == "chapters/ch2.md"
        assert "chapters/ch10.md" not in {r["path"] for r in data["results"]}

    def test_rejects_paths_outside_workspace(self, workspace):
        out, _ = self._run(workspace, query="scar", up_to_chapter="../../etc/passwd")
        assert out.startswith("Error:")

    def test_empty_query_is_an_error(self, workspace):
        out, _ = self._run(workspace, query="   ")
        assert out.startswith("Error:")

    def test_triggered_snippets_are_sanitized_when_bridge_enabled(self, workspace):
        _write(workspace / "chapters" / "ch3.md", "# Night\n\nMara stood naked on the pier.\n")
        out, sanitize = self._run(workspace, mcp_enabled=True, query="pier")
        snippet = json.loads(out)["results"][0]["snippet"]
        assert "naked" not in snippet
        assert snippet == "[INTIMATE SCENE: redacted]"
        sanitize.assert_called_once()

    def test_clean_snippets_skip_the_sanitizer(self, workspace):
        out, sanitize = self._run(workspace, mcp_enabled=True, query="lantern")
        assert "lantern" in json.loads(out)["results"][0]["snippet"]
        sanitize.assert_not_called()

    def test_tool_is_registered_with_schema(self):
        import margin_mcp_server as m
        assert "margin_search" in m.TOOL_REGISTRY
        assert m.TOOL_SCHEMAS["margin_search"]["required"] == ["query"]
