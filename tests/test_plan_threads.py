"""Planning threads: prompts, what a turn may write, warnings, and their change cards.

The agent CLI is faked: each fake writes files the way an agent would.
"""
import os
from unittest.mock import patch

import pytest

from api.routers import assist
from api.services import agent_turn, plan_docs, plan_threads, review_changesets as cs, review_runs as rr, review_threads as threads
from api.services.filter_tags import placeholders_added
from tests.test_review_threads import Env, claude_line, claude_text, claude_tool, endpoint_settings, of, sse

ARC = "plans/story-arc.md"
PLAN = "plans/chapter-2-plan.md"
CHAPTER = "chapters/01-watch.md"
WORDING = "Mara and Tom spend the night together, and she sees the burn scar."


@pytest.fixture
def env(tmp_path):
    e = Env(tmp_path, endpoint_settings(default_harness="claude-code"))
    patches = [patch(f"{mod}.storage", e.st) for mod in (
        "api.routers.assist", "api.routers.plans", "api.routers.workspace", "api.routers.review_threads",
        "api.services.agent_turn", "api.services.plan_threads", "api.services.review_threads",
        "api.services.review_runs", "api.services.review_changesets", "api.services.harness_mcp",
        "api.services.plan_draft", "api.services.draft_versions",
    )]
    patches += [patch("api.routers.assist._log_simple_assist", side_effect=e.fake_log),
                patch("api.services.agent_turn.write_shared_session_marker"),
                patch("api.services.agent_turn.clear_shared_session_marker")]
    for p in patches:
        p.start()
    plan_docs.create_plan(e.st, "Story arc", "arc")
    plan_docs.create_plan(e.st, "Chapter 2: The letter", "chapter", "chapter-2")
    edit(e, PLAN, "## Outline", f"## Outline\n\n{WORDING}")
    e.thread = plan_threads.create_thread([PLAN])["id"]
    yield e
    for p in patches:
        p.stop()
    agent_turn.active_turns.clear()


def read(e, rel):
    return (e.st.workspace_dir / rel).read_text(encoding="utf-8")


def edit(e, rel, old, new):
    text = read(e, rel)
    assert old in text
    (e.st.workspace_dir / rel).write_text(text.replace(old, new), encoding="utf-8")


def age(e, rel, stamp=1_000_000_000):
    os.utime(e.st.workspace_dir / rel, (stamp, stamp))


def agent(write=None, reply="Done.", session="sess-1", code=0, tool=None):
    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        await queue.put(("chunk", claude_line({"type": "system", "session_id": session})))
        if write:
            write()
        if tool:
            await queue.put(("chunk", claude_tool("Edit", {"file_path": tool, "old_string": "a", "new_string": "b"})))
        await queue.put(("chunk", claude_text(reply)))
        await queue.put(("done", code))
    return fake


def turn(e, fake=None, calls=None, endpoint=False, expect=200, **body):
    real = assist._resolve_harness_argv

    def spy(harness_id, prompt, cwd, **kw):
        if calls is not None:
            calls.append({"prompt": prompt, **kw})
        return real(harness_id, prompt, cwd, **kw)

    payload = {"message": "She finds the letter at dusk.", "mode": "update", "harness": "claude-code", **body}
    with patch("api.services.harness_env.which_harness", return_value="/bin/agent"), \
         patch("api.services.agent_turn.is_endpoint_configured", return_value=endpoint), \
         patch("api.routers.assist.run_harness", side_effect=fake or agent()), \
         patch("api.routers.assist._resolve_harness_argv", side_effect=spy):
        res = e.client.post(f"/api/plans/threads/{e.thread}/turn", json=payload)
    assert res.status_code == expect, res.text
    return sse(res.text) if res.status_code == 200 else res.json()


# ---------------------------------------------------------------------------
# Plans and threads
# ---------------------------------------------------------------------------

def test_plans_are_listed_with_what_their_files_say(env):
    edit(env, PLAN, "Exploring", "Agreed")
    plans = {p["path"]: p for p in env.client.get("/api/plans").json()["plans"]}
    assert set(plans) == {ARC, PLAN}
    assert plans[PLAN]["status"] == "Agreed" and plans[PLAN]["chapters"] == ["chapters/chapter-2.md"]
    assert plans[ARC]["word_limit"] == 1500


def test_create_list_update_and_delete_a_thread(env):
    res = env.client.post("/api/plans/threads", json={"docs": [ARC, ARC]})
    made = res.json()
    assert made["docs"] == [ARC] and made["title"] == "Story arc" and made["keep_updated"] is True
    listed = env.client.get("/api/plans/threads").json()["threads"]
    assert {t["id"] for t in listed} == {env.thread, made["id"]} and not listed[0]["running"]

    url = f"/api/plans/threads/{made['id']}"
    changed = env.client.patch(url, json={"title": " The  ending ", "docs": [ARC, PLAN], "keep_updated": False}).json()
    assert changed["title"] == "The ending" and changed["docs"] == [ARC, PLAN] and changed["keep_updated"] is False

    assert env.client.delete(url).json() == {"success": True}
    assert env.client.get(url).status_code == 404
    assert (env.st.workspace_dir / ARC).is_file(), "deleting a conversation never deletes a plan"


@pytest.mark.parametrize("docs", [[], ["chapters/01-watch.md"], ["plans/missing.md"], ["../secret.md"], ["plans/PLANS.md"]])
def test_threads_only_take_existing_plans(env, docs):
    assert env.client.post("/api/plans/threads", json={"docs": docs}).status_code == 400


def test_blocked_plans_cannot_be_used(env):
    env.set_settings(endpoint_settings(ignored_ref_files=[ARC]))
    assert env.client.post("/api/plans/threads", json={"docs": [ARC]}).status_code == 400
    assert [p["path"] for p in env.client.get("/api/plans").json()["plans"]] == [PLAN]


def test_bad_ids_are_rejected(env):
    assert env.client.get("/api/plans/threads/rev_t").status_code == 400
    assert env.client.get("/api/plans/threads/pln_000000000000").status_code == 404
    assert env.client.delete("/api/plans/threads/..%5Creviews").status_code == 400


def test_a_renamed_plan_stays_in_its_thread(env):
    res = env.client.patch(f"/api/workspace/files/{PLAN}", json={"name": "letter-plan.md"})
    assert res.status_code == 200, res.text
    assert plan_threads.get_meta(env.thread)["docs"] == ["plans/letter-plan.md"]


def test_turns_need_an_agent_helper(env):
    for harness in ("", "none", "bogus"):
        turn(env, harness=harness, expect=400)
    turn(env, message="  ", expect=400)


def test_one_turn_at_a_time_and_no_delete_while_running(env):
    sid = threads.thread_session_id(env.thread, plan_threads.KEY)
    agent_turn.claim_turn(sid)
    turn(env, expect=409)
    assert env.client.delete(f"/api/plans/threads/{env.thread}").status_code == 409
    assert env.client.get(f"/api/plans/threads/{env.thread}").json()["running"] is True
    assert env.client.post(f"/api/plans/threads/{env.thread}/stop").json()["running"] is True


# ---------------------------------------------------------------------------
# Prompts
# ---------------------------------------------------------------------------

def test_first_turn_briefs_the_agent_and_leaves_the_open_chapter_out(env):
    calls = []
    turn(env, calls=calls, content="Unsaved chapter text.\n", active_file=CHAPTER, selected_text="the bell on the point")
    prompt = calls[0]["prompt"]
    assert f"- {PLAN} (status: Exploring)" in prompt and f"STORY ARC: {ARC}" in prompt
    assert "CHAPTER INDEX: chapters/CHAPTERS.md" in prompt and "never in your own memory" in prompt
    assert f"SELECTED TEXT (from {CHAPTER}):\nthe bell on the point" in prompt
    assert "Unsaved chapter text." not in prompt and "{{" not in prompt
    assert "Open BLOCKED" not in prompt and "lore/secret.md" in prompt
    assert read(env, CHAPTER) == "Unsaved chapter text.\n", "unsaved text is saved before the agent reads files"


def test_later_turns_resume_and_report_the_authors_edits(env):
    calls = []
    for rel in (ARC, PLAN, CHAPTER, "chapters/CHAPTERS.md", "plans/PLANS.md"):
        age(env, rel)
    turn(env, agent(lambda: edit(env, PLAN, "## Purpose", "## Purpose\n\nThe letter arrives.")), calls)
    turn(env, calls=calls)
    edit(env, ARC, "## The ending", "## The ending\n\nShe leaves.")
    turn(env, calls=calls)
    assert [c["resume_id"] for c in calls] == [None, "sess-1", "sess-1"]
    assert "ABOUT PLANS" not in calls[1]["prompt"]
    assert "CHANGED SINCE" not in calls[1]["prompt"], "the agent's own edit is not news to it"
    assert "CHANGED SINCE" in calls[2]["prompt"] and ARC in calls[2]["prompt"]


def test_switching_helper_hands_over_the_conversation(env):
    calls = []
    turn(env, agent(reply="Dusk works, since the lamp is lit."))
    turn(env, calls=calls, harness="codex", message="And who wrote it?")
    prompt = calls[0]["prompt"]
    assert "THIS THREAD SO FAR" in prompt and "Dusk works, since the lamp is lit." in prompt


def test_a_thread_made_from_a_chat_starts_with_it(env):
    env.thread = plan_threads.create_thread([PLAN], chat="AUTHOR: What if the letter is forged?")["id"]
    calls = []
    turn(env, calls=calls)
    assert "EARLIER CHAT" in calls[0]["prompt"] and "What if the letter is forged?" in calls[0]["prompt"]


def test_a_harness_is_never_asked_to_trim_a_chapter_plan(env):
    edit(env, PLAN, "## Outline", "## Outline\n\n" + "word " * 1000)
    calls = []
    turn(env, calls=calls)
    assert "so trim it" not in calls[0]["prompt"]


@pytest.mark.parametrize("mode,expected", [("update", "build"), ("discuss", "plan")])
def test_opencode_can_edit_only_in_update_turns(env, mode, expected):
    argvs = []

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        argvs.append(list(argv))
        await queue.put(("done", 0))

    turn(env, fake, harness="opencode", mode=mode)
    assert argvs[0][argvs[0].index("--agent") + 1] == expected


# ---------------------------------------------------------------------------
# Interview
# ---------------------------------------------------------------------------

def test_an_interview_asks_without_writing_and_gets_time_to_read(env):
    calls, limits = [], []
    real = agent_turn.HarnessWatchdog
    with patch("api.services.agent_turn.HarnessWatchdog", side_effect=lambda lim: limits.append(lim) or real(lim)):
        done = of(turn(env, calls=calls, message="", mode="interview"), "thread_done")[0]["turn"]
    assert done["mode"] == "interview" and done["message"] == plan_threads.INTERVIEW_REQUEST
    prompt = calls[0]["prompt"]
    assert "MODE: Interview. Ask the first round" in prompt and "```margin-interview" in prompt
    assert calls[0]["mode"] == "chat" and limits[0].wall_clock_s == 600


def test_interview_answers_go_into_the_plan(env):
    calls = []
    events = turn(env, agent(lambda: edit(env, PLAN, "## Purpose", "## Purpose\n\nMara wants the truth.")),
                  calls=calls, message="1. What does Mara want?\nThe truth", mode="answers")
    assert "Record what the author settled" in calls[0]["prompt"] and calls[0]["mode"] == "edit"
    assert of(events, "changeset")[0]["changeset"]["status"] == "pending" and not of(events, "write_warning")


def test_interview_answers_change_nothing_while_the_plan_is_not_kept_updated(env):
    env.client.patch(f"/api/plans/threads/{env.thread}", json={"keep_updated": False})
    calls = []
    turn(env, calls=calls, message="1. What does Mara want?\nThe truth", mode="answers")
    assert "do not edit, create or delete" in calls[0]["prompt"] and calls[0]["mode"] == "chat"
    assert "Record what the author settled" not in calls[0]["prompt"]


def test_an_interview_needs_an_agent_and_answers_need_text(env):
    for mode in ("interview", "answers"):
        assert "need an agent helper" in turn(env, harness="none", mode=mode, expect=400)["detail"]
    assert threads.load_turns(env.thread, plan_threads.KEY) == []
    turn(env, message=" ", mode="answers", expect=400)


# ---------------------------------------------------------------------------
# Changes
# ---------------------------------------------------------------------------

def resolve(e, cs_id, accept):
    return e.client.post(f"/api/assist/review/changesets/{cs_id}/resolve?run_id={e.thread}", json={"accept": accept})


def test_an_update_is_a_change_card_that_reject_undoes(env):
    original = read(env, PLAN)
    events = turn(env, agent(lambda: edit(env, PLAN, "## Purpose", "## Purpose\n\nThe letter arrives.")))
    change = of(events, "changeset")[0]["changeset"]
    assert change["mode"] == "update" and change["status"] == "pending"
    assert [f["path"] for f in change["files"]] == [PLAN]
    assert not of(events, "write_warning")
    done = of(events, "thread_done")[0]
    assert done["turn"]["changeset_ids"] == [change["id"]] and "warning" not in done["turn"]

    pending = env.client.get("/api/assist/review/changesets/pending").json()["pending"]
    assert [(p["path"], p["run_id"]) for p in pending] == [(PLAN, env.thread)]
    assert env.client.get(f"/api/plans/threads/{env.thread}").json()["changesets"][0]["id"] == change["id"]
    assert resolve(env, change["id"], False).status_code == 200
    assert read(env, PLAN) == original


def test_discuss_writes_are_held_and_reported(env):
    events = turn(env, agent(lambda: edit(env, PLAN, "## Purpose", "## Purpose\n\nOops.")), mode="discuss")
    assert "during a Discuss turn" in of(events, "write_warning")[0]["message"]
    assert of(events, "changeset")


def test_writes_outside_plans_are_reported_and_can_be_rejected(env):
    original = read(env, CHAPTER)
    events = turn(env, agent(lambda: edit(env, CHAPTER, "Night Watch", "Day Watch")))
    warning = of(events, "write_warning")[0]
    assert CHAPTER in warning["message"] and "outside plans/" in warning["message"]
    assert of(events, "thread_done")[0]["turn"]["warning"] == warning["message"], "still shown after a reload"
    resolve(env, of(events, "changeset")[0]["changeset"]["id"], False)
    assert read(env, CHAPTER) == original


def test_writing_to_the_agents_own_memory_is_reported_by_name_only(env, tmp_path):
    memory = (tmp_path / "agent-home" / "MEMORY.md").as_posix()
    warning = of(turn(env, agent(tool=memory)), "write_warning")[0]
    assert "outside this workspace (MEMORY.md)" in warning["message"] and "agent-home" not in warning["message"]
    assert warning["paths"] == ["MEMORY.md"]


def test_a_plan_the_agent_creates_joins_the_thread(env):
    def write():
        (env.st.workspace_dir / "plans" / "chapter-3-plan.md").write_text("# Three\n\n- **Status:** Exploring\n", encoding="utf-8")
    events = turn(env, agent(write))
    assert of(events, "thread_done")[0]["thread"]["docs"] == [PLAN, "plans/chapter-3-plan.md"]


def test_a_failed_turn_keeps_the_message_and_its_partial_edits(env):
    events = turn(env, agent(lambda: edit(env, PLAN, "## Purpose", "## Purpose\n\nHalf"), code=2))
    assert "exited with code 2" in of(events, "error")[0]["detail"] and of(events, "changeset")
    stored = threads.load_turns(env.thread, plan_threads.KEY)[-1]
    assert stored["status"] == "failed" and stored["message"].startswith("She finds")
    assert not agent_turn.active_turns


def test_deleting_a_thread_removes_its_agent_conversation(env):
    turn(env)
    sid = threads.thread_session_id(env.thread, plan_threads.KEY)
    assert env.st.get_harness_session(sid, "claude-code") == "sess-1"
    env.client.delete(f"/api/plans/threads/{env.thread}")
    assert env.st.get_harness_session(sid, "claude-code") is None
    assert cs.list_pending_changeset_files() == []


def test_review_runs_do_not_see_planning_threads(env):
    env.make_run()
    assert [r["run_id"] for r in rr.list_runs()] == ["rev_t"]


# ---------------------------------------------------------------------------
# The content filter's copy
# ---------------------------------------------------------------------------

FILTERED = "[INTIMATE SCENE: (MCP PRIVACY REDACTION) Encounter described in original text.]"


def test_saving_the_filtered_copy_is_caught_and_reject_restores_the_wording(env):
    """With the filter on an agent reads placeholders; writing the whole file back would lose the original."""
    original = read(env, PLAN)
    calls = []
    events = turn(env, agent(lambda: edit(env, PLAN, WORDING, f"{FILTERED}\n\nShe finds the letter.")), calls, endpoint=True)
    assert "Never write a placeholder into a file" in calls[0]["prompt"]
    warning = of(events, "write_warning")[0]
    assert "placeholder text. Reject it" in warning["message"] and PLAN in warning["message"]
    resolve(env, of(events, "changeset")[0]["changeset"]["id"], False)
    assert read(env, PLAN) == original


def test_a_targeted_edit_beside_filtered_text_is_not_flagged(env):
    events = turn(env, agent(lambda: edit(env, PLAN, "## Decisions", "## Decisions\n- Told at dusk.")), endpoint=True)
    assert not of(events, "write_warning") and WORDING in read(env, PLAN)


def test_placeholders_are_counted_only_when_new():
    assert placeholders_added("plain", f"a {FILTERED} b {FILTERED}") == 2
    assert placeholders_added(FILTERED, f"{FILTERED} more") == 0
    assert placeholders_added("plain", r"\[INTIMATE SCENE: x\]") == 1
    assert placeholders_added(FILTERED, "plain") == 0 and placeholders_added("", "[a note]") == 0


@pytest.mark.parametrize("is_chapter", [True, False])
def test_the_real_filters_placeholders_are_recognised(is_chapter):
    import margin_mcp_server as m
    tag = m._deterministic_fallback_sanitize_block("", is_chapter=is_chapter)
    assert placeholders_added("plain", tag) == 1
