"""Reviews and the MCP bridge's search and audit features.

- Harness reviews and threads attach the bridge even without an endpoint, offering only the
  tools that never call a model (scene search, manifests, recording).
- Endpoint reviews get earlier scenes from Margin's scene search, and Continuity runs get the
  timeline audit (shared cache with the bridge).
- Cross-file follow-ups can locate passages across the whole workspace.

Every model call and harness CLI is faked. The story text is synthetic.
"""
import json
import os
from pathlib import Path
from unittest.mock import patch

import pytest

from api.services import audits, review_search
from api.services.harness_mcp import cleanup_ephemeral_mcp_config, create_ephemeral_mcp_config
from tests.test_review_pipeline_3a import (
    Env,
    FakeClient,
    claude_text,
    endpoint_settings,
    of,
    post_review,
    run_harness_review,
)

CH1 = (
    "# The Lamp\n\n"
    "On Monday morning Ada climbed the lighthouse stairs and lit the lamp before dawn.\n\n"
    "Tom mended the nets on the harbour wall. The harbour has twelve moorings.\n\n"
    "* * *\n\n"
    "By evening the gulls had gone quiet over the market.\n"
)
CH2 = (
    "# The Storm\n\n"
    "On Tuesday the storm came in from the west. Ada watched the lamp from the gallery.\n\n"
    "Tom counted the boats at the fourteen moorings and frowned.\n"
)
CH3 = (
    "# After\n\n"
    "Ada and Tom repaired the lighthouse lamp together on Friday. Nobody spoke of the storm.\n"
)
LORE = "# Harbour\n\nThe harbour has twelve moorings.\n\nThe market opens at dawn.\n"


def write(ws: Path, rel: str, text: str) -> None:
    (ws / rel).parent.mkdir(parents=True, exist_ok=True)
    (ws / rel).write_text(text, encoding="utf-8")


@pytest.fixture
def story(tmp_path):
    ws = tmp_path / "ws"
    for rel, text in {
        "chapters/CHAPTERS.md": "- 01-lamp.md — Ada lights the lamp.\n- 02-storm.md — The storm.\n- 03-after.md — Repairs.\n",
        "chapters/01-lamp.md": CH1,
        "chapters/02-storm.md": CH2,
        "chapters/03-after.md": CH3,
        "lore/LORE.md": "- harbour.md — The harbour.\n",
        "lore/harbour.md": LORE,
    }.items():
        write(ws, rel, text)
    return ws


# ---------------------------------------------------------------------------
# Scene search helpers
# ---------------------------------------------------------------------------

def test_search_query_uses_names_and_focus_words():
    q = review_search.search_query(CH2, "check the moorings")
    terms = q.split()
    assert {"ada", "tom", "moorings"} <= set(terms)
    assert "the" not in terms


def test_earlier_scenes_come_only_from_chapters_before_the_target(story):
    found = review_search.earlier_scenes(story, "chapters/02-storm.md", CH2, "moorings", 2000, limit=4)
    assert found.cited and all(c.startswith("chapters/01-lamp.md:") for c in found.cited)
    assert "twelve moorings" in found.text and "lit the lamp" in found.text
    assert "Friday" not in found.text and "Tuesday" not in found.text  # not the target, not later chapters
    assert len(found.text) <= 2000


def test_earlier_scenes_respect_blocked_files_and_tiny_budgets(story):
    blocked = review_search.earlier_scenes(story, "chapters/02-storm.md", CH2, "", 2000, limit=4,
                                           ignored=["chapters/01-lamp.md"])
    assert blocked.cited == []
    assert review_search.earlier_scenes(story, "chapters/02-storm.md", CH2, "", 50, limit=4).text == ""
    assert review_search.scene_budget(32768, 3.5, "minimal") == 0
    assert 0 < review_search.scene_budget(8192, 3.5, "chunked") < review_search.scene_budget(8192, 3.5, "whole")


def test_workspace_candidates_find_the_passage_without_a_file_name(story):
    from api.services.review_thread_edit import locate_followup_passages
    hits = review_search.workspace_candidates(story, "twelve moorings", locate_followup_passages)
    files = {h["file"] for h in hits}
    assert "lore/harbour.md" in files and "chapters/01-lamp.md" in files
    lore_hit = next(h for h in hits if h["file"] == "lore/harbour.md")
    assert lore_hit["exact_quote"] == "The harbour has twelve moorings."
    assert sum(1 for h in hits if h["file"] == "lore/harbour.md") <= review_search.LOCATE_PER_FILE


# ---------------------------------------------------------------------------
# Timeline facts (shared cache with the bridge)
# ---------------------------------------------------------------------------

def test_timeline_fact_cache_is_the_bridges_layout_both_ways(story):
    import margin_mcp_server as mcp
    raw = audits.read_chapter_raw(story, "chapters/01-lamp.md")
    digest = audits.chapter_hash(raw)
    with patch.object(mcp, "get_workspace_dir", return_value=story):
        # Written by the bridge, read by Margin
        mcp._write_document_cache("audit_facts", "chapters/01-lamp.md", digest, "m", "- Monday morning",
                                  subkey=audits.TIMELINE_EXTRACTOR)
        assert audits.read_cached_fact(story, "chapters/01-lamp.md", audits.TIMELINE_EXTRACTOR, digest) == "- Monday morning"
        # Written by Margin, read by the bridge
        audits.write_cached_fact(story, "chapters/01-lamp.md", audits.TIMELINE_EXTRACTOR, digest, "m", "- Monday, dawn")
        assert mcp._read_document_cache("audit_facts", "chapters/01-lamp.md", digest,
                                        subkey=audits.TIMELINE_EXTRACTOR) == "- Monday, dawn"
    # A changed chapter invalidates the entry
    assert audits.read_cached_fact(story, "chapters/01-lamp.md", audits.TIMELINE_EXTRACTOR, "0" * 64) is None
    assert audits.read_cached_fact(story, "../outside.md", audits.TIMELINE_EXTRACTOR, digest) is None


def test_timeline_chapters_and_facts_block():
    order = ["chapters/01.md", "chapters/02.md", "chapters/03.md", "chapters/04.md"]
    assert audits.timeline_chapters(order, "chapters/04.md") == ["chapters/02.md", "chapters/03.md", "chapters/04.md"]
    assert audits.timeline_chapters(order, "chapters/01.md") == ["chapters/01.md"]
    assert audits.timeline_chapters(order, "drafts/x.md") == ["drafts/x.md"]
    block = audits.facts_block([("chapters/01.md", "- a\n" * 200), ("chapters/02.md", "- b")], 400)
    assert len(block) <= 400 and "### chapters/01.md" in block and "### chapters/02.md" in block


# ---------------------------------------------------------------------------
# The bridge without an endpoint
# ---------------------------------------------------------------------------

def test_native_bridge_offers_only_tools_that_never_call_a_model():
    import margin_mcp_server as mcp
    with patch.dict(os.environ, {"MARGIN_BRIDGE_TOOLS": "native"}), \
            patch.object(mcp, "is_mcp_enabled", return_value=True):
        tools = mcp.get_available_tools()
    assert set(tools) == set(mcp.NATIVE_BRIDGE_TOOLS)
    assert "margin_search" in tools and "margin_record_review_issues" in tools
    assert not any(t.startswith(("margin_audit_", "margin_extract_", "margin_ask_")) for t in tools)
    assert "margin_edit_scene" not in tools and "margin_get_sanitized_document" not in tools


def test_native_bridge_records_verbatim_quotes_and_never_delegates(story):
    import margin_mcp_server as mcp
    from api.services.review_pipeline import init_review_session
    init_review_session(story, "rev_native", cap=10, show=5)  # as Margin does before the harness starts
    with patch.dict(os.environ, {"MARGIN_BRIDGE_TOOLS": "native"}), \
            patch.object(mcp, "get_workspace_dir", return_value=story), \
            patch.object(mcp, "is_mcp_enabled", return_value=False), \
            patch.object(mcp, "get_current_session_id", return_value="rev_native"), \
            patch.object(mcp, "call_review_llm", side_effect=AssertionError("no model call expected")):
        res = json.loads(mcp.margin_record_review_issues(chapter_file="chapters/02-storm.md", issues=[
            {"category": "continuity", "severity": "major", "exact_quote": "fourteen moorings",
             "diagnosis": "Chapter 1 and the lore say twelve."},
            {"category": "continuity", "severity": "minor", "exact_quote": "a quote that is not in the chapter",
             "diagnosis": "Paraphrased."},
        ]))
    assert res["recorded_count"] == 1 and res["unanchored_count"] == 1
    assert "not verbatim" in res["instruction"]
    saved = json.loads((story / "outputs/cache/review_sessions/rev_native_issues.json").read_text(encoding="utf-8"))
    assert [i["exact_quote"] for i in saved["issues"]] == ["fourteen moorings"]


def test_ephemeral_config_marks_a_native_bridge(story):
    from api.services import harness_mcp
    with patch.object(harness_mcp.storage, "workspace_dir", story):
        native = create_ephemeral_mcp_config("rev_n", harness_id="claude-code", native=True)
        full = create_ephemeral_mcp_config("rev_f", harness_id="claude-code")
    try:
        env_native = json.loads(native.read_text(encoding="utf-8"))["mcpServers"]["margin-nsfw-bridge"]["env"]
        env_full = json.loads(full.read_text(encoding="utf-8"))["mcpServers"]["margin-nsfw-bridge"]["env"]
        assert env_native["MARGIN_BRIDGE_TOOLS"] == "native" and "MARGIN_BRIDGE_TOOLS" not in env_full
    finally:
        cleanup_ephemeral_mcp_config(native)
        cleanup_ephemeral_mcp_config(full)


@pytest.fixture
def env(tmp_path):
    e = Env(tmp_path, endpoint_settings())
    ws = e.st.workspace_dir
    write(ws, "chapters/CHAPTERS.md",
          "- 01-lamp.md — Ada lights the lamp.\n- 02-storm.md — The storm.\n- 03-after.md — Repairs.\n")
    for rel, text in {"chapters/01-lamp.md": CH1, "chapters/02-storm.md": CH2, "chapters/03-after.md": CH3,
                      "lore/LORE.md": "- harbour.md — The harbour.\n", "lore/harbour.md": LORE}.items():
        write(ws, rel, text)
    (ws / "chapters/01-call.md").unlink()
    patches = [patch(f"{mod}.storage", e.st) for mod in (
        "api.routers.review", "api.services.review_service", "api.services.review_runs", "api.routers.assist",
        "api.services.review_capabilities", "api.routers.review_runs", "api.services.harness_mcp",
        "api.routers.review_threads", "api.services.agent_turn",
    )]
    patches.append(patch("api.routers.review._log_simple_assist", side_effect=e.fake_log))
    for p in patches:
        p.start()
    yield e
    for p in patches:
        p.stop()


def test_harness_review_without_an_endpoint_gets_search_and_recording(env):
    seen = {}

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        cfg = Path(argv[argv.index("--mcp-config") + 1])
        seen["env"] = json.loads(cfg.read_text(encoding="utf-8"))["mcpServers"]["margin-nsfw-bridge"]["env"]
        seen["prompt"] = argv.stdin_data.decode("utf-8")
        await queue.put(("chunk", claude_text("Recorded.\n```json\n[]\n```")))
        await queue.put(("done", 0))

    events = run_harness_review(env, fake, bridge=False, active_file="chapters/02-storm.md", template_id="continuity")
    assert events[-1]["status"] == "complete"
    assert seen["env"]["MARGIN_BRIDGE_TOOLS"] == "native"
    prompt = seen["prompt"]
    assert "MARGIN MCP BRIDGE ACTIVE (SEARCH & RECORDING)" in prompt
    assert "margin_search(query=" in prompt and "up_to_chapter" in prompt
    assert "margin_record_review_issues" in prompt and "cap_reached" in prompt
    assert "margin_audit_style_and_prose" not in prompt and "margin_get_sanitized_document(relative_path" not in prompt


# ---------------------------------------------------------------------------
# Endpoint reviews: earlier scenes and the timeline audit
# ---------------------------------------------------------------------------

class TimelineClient(FakeClient):
    """FakeClient that also answers the timeline audit's extraction calls."""

    def stage_of(self, system_prompt, user_prompt):
        if "chronological timeline extractor" in system_prompt:
            return "timeline"
        return super().stage_of(system_prompt, user_prompt)

    def reply(self, stage, user_prompt):
        if stage == "timeline":
            chapter = user_prompt.split("\n", 1)[0].removeprefix("CHAPTER: ")
            return f"- Day: from {chapter}\n- Ada at the lamp"
        if stage == "plan":
            return json.dumps({"chapters_needed": ["chapters/02-storm.md"], "context_needed": [], "reasoning": "-"})
        return super().reply(stage, user_prompt)


def _triage_user(client):
    return [c for c in client.calls if c["stage"] == "triage"][0]["user"]


def test_continuity_on_an_endpoint_uses_earlier_scenes_and_the_timeline_audit(env):
    client = TimelineClient(triage=['S3 | timeline | major | "fourteen moorings" | lore says twelve'])
    _res, events = post_review(env, client, active_file="chapters/02-storm.md", template_id="continuity",
                               session_id="rev_cont")
    assert events[-1]["status"] == "complete"
    timeline = [c for c in client.calls if c["stage"] == "timeline"]
    assert [c["user"].split("\n", 1)[0] for c in timeline] == ["CHAPTER: 01-lamp.md", "CHAPTER: 02-storm.md"]
    assert all(c["reasoning"] == "off" and c["max_tokens"] for c in timeline)
    triage = _triage_user(client)
    assert "EARLIER SCENES (Margin's scene search" in triage and "twelve moorings" in triage
    assert "ESTABLISHED TIMELINE" in triage and "from 01-lamp.md" in triage
    assert "Friday" not in triage  # a later chapter never leaks in
    notes = events[-1]["notes"]
    assert any("scene search added" in n for n in notes)
    assert any("timeline audit of 2 chapters" in n for n in notes)
    assert {e["stage"] for e in env.logs if e.get("computed")} >= {"search", "metrics", "rank"}
    cache = env.st.workspace_dir / "outputs/cache/audit_facts/timeline_markers/chapters"
    assert (cache / "01-lamp.json").is_file() and (cache / "02-storm.json").is_file()

    # A second run reuses the cached facts: no new extraction calls
    again = TimelineClient(triage=[])
    _res, events = post_review(env, again, active_file="chapters/02-storm.md", template_id="continuity")
    assert not [c for c in again.calls if c["stage"] == "timeline"]
    assert "from 01-lamp.md" in _triage_user(again)
    assert any("2 from the audit cache" in n for n in events[-1]["notes"])


def test_chunked_continuity_uses_cached_timeline_facts_only(env):
    env.set_settings(endpoint_settings(window=8192, thinking=True))
    ws = env.st.workspace_dir
    long_storm = "# The Storm\n\n" + "\n\n".join(
        f"Ada watched pier {i} from the gallery while Tom counted moorings in the rain." for i in range(160)) + "\n"
    write(ws, "chapters/02-storm.md", long_storm)
    raw = audits.read_chapter_raw(ws, "chapters/01-lamp.md")
    audits.write_cached_fact(ws, "chapters/01-lamp.md", audits.TIMELINE_EXTRACTOR, audits.chapter_hash(raw),
                             "m", "- Monday: the lamp is lit at dawn")
    client = TimelineClient(triage=[])
    _res, events = post_review(env, client, active_file="chapters/02-storm.md", template_id="continuity")
    assert of(events, "run")[0]["tier"] == "chunked"
    assert not [c for c in client.calls if c["stage"] == "timeline"]
    assert "the lamp is lit at dawn" in _triage_user(client)
    assert any("without cached facts were skipped" in n for n in events[-1]["notes"])


def test_line_edit_on_an_endpoint_adds_neither(env):
    client = TimelineClient(triage=[])
    post_review(env, client, active_file="chapters/02-storm.md", template_id="line-edit")
    assert not [c for c in client.calls if c["stage"] == "timeline"]
    triage = _triage_user(client)
    assert "EARLIER SCENES" not in triage and "ESTABLISHED TIMELINE" not in triage


# ---------------------------------------------------------------------------
# Follow-up locate across the workspace
# ---------------------------------------------------------------------------

def test_followup_locate_searches_the_workspace_when_no_file_is_given(env):
    res = env.client.post("/api/assist/review/thread/thr_rev_t__iss_a/followups/0/locate",
                          json={"file": "", "query": "twelve moorings"})
    assert res.status_code == 200, res.text
    files = [c["file"] for c in res.json()["candidates"]]
    assert "lore/harbour.md" in files
    named = env.client.post("/api/assist/review/thread/thr_rev_t__iss_a/followups/0/locate",
                            json={"file": "lore/harbour.md", "query": "twelve moorings"})
    assert {c["file"] for c in named.json()["candidates"]} == {"lore/harbour.md"}
    blank = env.client.post("/api/assist/review/thread/thr_rev_t__iss_a/followups/0/locate",
                            json={"file": "", "query": "   "})
    assert blank.status_code == 400
