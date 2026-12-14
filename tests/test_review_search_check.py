"""Continuity reviews on a harness must really use scene search: Margin counts the searches the bridge
answered and sends the review back once when the agent relied on the chapter summaries instead."""
import json
import os
from unittest.mock import patch

import pytest

from api.services import review_runs as rr
from api.services import review_search_check as check
from api.services.review_pipeline import init_review_session
from api.services.review_templates import parse_template

from tests.test_review_pipeline_3a import claude_text, of, run_harness_review
from tests.test_review_search_audits import env, story  # noqa: F401  (fixtures)

TARGET = "chapters/02-storm.md"
QUERIES = ["moorings harbour", "lamp gallery", "Tom nets", "Monday Tuesday"]


# ---------------------------------------------------------------------------
# The log
# ---------------------------------------------------------------------------

def test_bridge_search_is_logged_for_a_review_run_only(story):
    import margin_mcp_server as mcp
    init_review_session(story, "rev_log", cap=10, show=5)
    with patch.dict(os.environ, {"MARGIN_BRIDGE_TOOLS": "native"}), \
            patch.object(mcp, "get_workspace_dir", return_value=story), \
            patch.object(mcp, "get_margin_settings", return_value={}), \
            patch.object(mcp, "is_mcp_enabled", return_value=False):
        for sid in ("rev_log", "a_chat"):
            with patch.object(mcp, "get_current_session_id", return_value=sid):
                found = json.loads(mcp.margin_search("moorings", up_to_chapter=TARGET))
                assert found["results"]
                assert mcp.margin_search("  ").startswith("Error")
    assert check.searches_run(story, "rev_log") == ["moorings"]
    assert check.searches_run(story, "a_chat") == []


def test_repeated_searches_count_once_and_bad_lines_are_ignored(story):
    init_review_session(story, "rev_dup", cap=10, show=5)
    for query in ("Ada lamp", "lamp  ADA", "\n", "moorings\nharbour"):
        check.log_search(story, "rev_dup", query)
    log = story / "outputs/cache/review_sessions/rev_dup_searches.jsonl"
    log.write_text(log.read_text(encoding="utf-8") + "not json\n[]\n", encoding="utf-8")
    assert check.searches_run(story, "rev_dup") == ["Ada lamp", "moorings harbour"]
    check.clear_searches(story, "rev_dup")
    assert check.searches_run(story, "rev_dup") == []


def test_earlier_chapters_use_story_order_and_skip_blocked_files(story):
    def earlier(target, blocked=()):
        return check.has_earlier_chapters(story, target, lambda rel: rel in blocked)
    assert earlier(TARGET)
    assert not earlier("chapters/01-lamp.md")
    assert not earlier(TARGET, {"chapters/01-lamp.md"})
    assert not earlier("notes.md")


@pytest.mark.parametrize("value, expected", [("3", 3), ("99", 10), ("-1", 0), ("lots", 0)])
def test_template_setting_is_bounded(value, expected):
    tpl = parse_template(f"---\nid: t\nname: T\ncontext:\n  scene_searches: {value}\n---\nBody\n", "t.md", "app")
    assert tpl.scene_searches == expected


# ---------------------------------------------------------------------------
# Review runs
# ---------------------------------------------------------------------------

def record(env, run_id, quote, diagnosis):
    path = env.st.workspace_dir / "outputs/cache/review_sessions" / f"{run_id}_issues.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["issues"].append({"chapter": TARGET, "category": "setting", "severity": "major", "exact_quote": quote,
                           "diagnosis": diagnosis, "suggested_replacement": ""})
    path.write_text(json.dumps(data), encoding="utf-8")


class Agent:
    """A fake CLI: `turns[n]` is what turn n does (queries to run, quotes to record, text, exit code)."""

    def __init__(self, env, *turns, session="sess-c"):
        self.env, self.turns, self.session, self.prompts, self.argvs = env, turns, session, [], []

    async def run(self, argv, cwd, stop_event, queue, extra_env=None):
        turn = self.turns[len(self.prompts)]
        self.prompts.append(argv.stdin_data.decode("utf-8"))
        self.argvs.append(list(argv))
        run_id = extra_env["MARGIN_SESSION_ID"]
        if self.session:
            await queue.put(("chunk", json.dumps({"type": "system", "session_id": self.session}) + "\n"))
        for query in turn.get("search", []):
            check.log_search(self.env.st.workspace_dir, run_id, query)
        for quote in turn.get("record", []):
            record(self.env, run_id, quote, f"About {quote}.")
        if turn.get("text"):
            await queue.put(("chunk", claude_text(turn["text"])))
        await queue.put(("done", turn.get("exit", 0)))

    def review(self, **payload):
        body = {"active_file": TARGET, "template_id": "continuity", "session_id": "rev_c", **payload}
        return run_harness_review(self.env, self.run, {"no_progress_s": 10}, **body)


def notes(env):
    with patch("api.services.review_runs.storage", env.st):
        return " ".join(rr.get_run("rev_c")["run"]["notes"])


def quotes(events):
    return {i["exact_quote"] for e in of(events, "issues") for i in e["issues"]}


def test_a_review_that_skipped_the_search_is_sent_back_once_and_keeps_its_findings(env):
    agent = Agent(env, {"record": ["On Tuesday"]}, {"search": QUERIES, "record": ["fourteen moorings"]})
    events = agent.review()
    assert len(agent.prompts) == 2 and "sess-c" in agent.argvs[1]
    assert "SCENE SEARCH (required)" in agent.prompts[0] and "at least 4 different" in agent.prompts[0]
    assert "logged 0 of the 4" in agent.prompts[1] and f'up_to_chapter="{TARGET}"' in agent.prompts[1]
    assert quotes(events) == {"On Tuesday", "fourteen moorings"}
    assert events[-1]["status"] == "complete" and "scene search" not in notes(env)
    entry = next(e for e in env.logs if e["mode"] == "review_harness")
    assert "MARGIN REVIEW RUN" in entry["system_prompt"] and "FOLLOW-UP TURN" in entry["system_prompt"]


def test_a_review_that_searched_enough_runs_once(env):
    agent = Agent(env, {"search": QUERIES})
    agent.review()
    assert len(agent.prompts) == 1 and "scene search" not in notes(env)


def test_searches_still_missing_after_the_follow_up_are_reported(env):
    agent = Agent(env, {"search": QUERIES[:1]}, {})
    agent.review()
    assert len(agent.prompts) == 2 and '"moorings harbour"' in agent.prompts[1]
    assert "Only 1 of 4 scene searches were run" in notes(env)


def test_a_failed_follow_up_keeps_the_review(env):
    agent = Agent(env, {"record": ["fourteen moorings"], "text": "First turn summary."}, {"exit": 1})
    events = agent.review()
    assert events[-1]["status"] == "complete" and quotes(events) == {"fourteen moorings"}
    assert "extra check against earlier chapters failed" in notes(env)
    assert "First turn summary" not in notes(env)


def test_findings_given_as_text_survive_the_follow_up(env):
    fence = json.dumps([{"chapter": TARGET, "category": "setting", "severity": "major",
                         "exact_quote": "fourteen moorings", "diagnosis": "Twelve earlier."}])
    agent = Agent(env, {"text": f"Done.\n```json\n{fence}\n```"}, {"search": QUERIES, "text": "Checked.\n```json\n[]\n```"})
    assert quotes(agent.review()) == {"fourteen moorings"}


def test_without_a_session_id_the_author_is_told(env):
    agent = Agent(env, {}, session=None)
    agent.review()
    assert len(agent.prompts) == 1 and "No scene searches were run" in notes(env)


@pytest.mark.parametrize("payload", [{"active_file": "chapters/01-lamp.md"}, {"template_id": "line-edit", "depth": "quick"}])
def test_first_chapter_and_other_review_types_need_no_search(env, payload):
    agent = Agent(env, {})
    agent.review(**payload)
    assert len(agent.prompts) == 1 and "SCENE SEARCH (required)" not in agent.prompts[0]
    assert "scene search" not in notes(env)


def test_no_search_is_required_when_the_bridge_is_missing(env):
    agent = Agent(env, {})
    with patch("api.routers.review.create_ephemeral_mcp_config", side_effect=OSError("disk full")):
        agent.review()
    assert len(agent.prompts) == 1 and "SCENE SEARCH (required)" not in agent.prompts[0]
