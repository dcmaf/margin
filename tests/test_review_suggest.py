"""One prompt per finding (docs/design/review-automation.md, step 1a): reading and checking the
answer, writing several at a time, and what ends up on the issue. Every harness call is faked.
"""
import asyncio
import json
import os
import re
import threading
from pathlib import Path
from unittest.mock import patch

import pytest

from api.services import review_history
from api.services import review_runs as rr
from api.services import review_suggest as rs
from api.services import review_threads as threads
from api.services import suggestion_writer as sw
from tests.test_review_pipeline_3a import (  # noqa: F401  (env is a fixture)
    FakeClient, claude_text, env, harness_env, of, record_issue, run_harness_review, sse, until_stopped,
)

FILE = "chapters/01-call.md"
STORY = (
    "# The Quay\n\n"
    "Mara slept badly. The gulls wheeled over the harbour wall. She woke before the bell.\n\n"
    "The bell rang twice. Tomas counted the boats and said nothing.\n\n"
    "The lamps burned low. Nobody came up the path.\n\n"
    "Rain fell at noon. It did not last.\n\n"
    "A dog barked somewhere. The street stayed empty.\n"
)
GULLS = "The gulls wheeled over the harbour wall."


def issue_at(quote, **extra):
    return {"id": "issue_1", "kind": "span", "category": "craft", "diagnosis": "Flat.", "anchors": [
        {"file": FILE, "prefix": "", "exact_quote": quote, "suffix": "", "role": "primary"}], **extra}


def answer(action="replace", passage=GULLS, revised="Nothing moved on the harbour wall.", **extra):
    return json.dumps({"action": action, "passage": passage, "revised": revised if action == "replace" else "",
                       "alternatives": [], "reason": "It is plainer.", "change": "image", "restates": None, **extra})


def checked(raw, text=STORY, quote=GULLS, files=None):
    issue = issue_at(quote)
    target = rs.locate(issue, FILE, text)
    return rs.check(rs.parse_decision(raw), target, (files or {}).get), issue


def cut_out(text, fields):
    """The text once the issue's quote is replaced by its suggestion."""
    whole = fields["prefix"] + fields["exact_quote"] + fields["suffix"]
    assert text.count(whole) == 1
    return text.replace(whole, fields["prefix"] + fields["suggested_replacement"] + fields["suffix"])


# ---------------------------------------------------------------------------
# Reading and checking an answer
# ---------------------------------------------------------------------------

def test_a_replacement_is_narrowed_to_the_words_that_change():
    result, issue = checked(f"Here it is.\n```json\n{answer()}\n```")
    assert not result.problem
    assert "Nothing moved on the harbour wall." in cut_out(STORY, result.fields)
    stored = rs.with_suggestion(issue, result.fields)
    assert stored["suggestion_action"] == "replace" and stored["suggestion_reason"] == "It is plainer."
    assert stored["change"] == "image" and "restates" not in stored
    assert stored["anchors"][0]["exact_quote"] == stored["exact_quote"] and stored["source_quote"] == GULLS


def test_a_cut_takes_one_space_with_it_and_leaves_clean_text():
    result, issue = checked(answer("cut", change="filler"))
    assert cut_out(STORY, result.fields) == STORY.replace(GULLS + " ", "")
    stored = rs.with_suggestion(issue, result.fields)
    assert stored["suggestion_action"] == "cut" and stored["suggested_replacement"] == ""


@pytest.mark.parametrize("passage, left", [
    ("Mara slept badly.", "The gulls wheeled"),
    ("She woke before the bell.", "harbour wall.\n"),
    ("over the harbour wall", "The gulls wheeled. She"),
])
def test_a_cut_at_either_end_of_a_paragraph_or_a_sentence_leaves_no_stray_space(passage, left):
    result, _ = checked(answer("cut", passage=passage))
    after = cut_out(STORY, result.fields)
    assert left in after and "  " not in after and " \n" not in after and "\n " not in after


def test_a_cut_says_whether_the_words_it_repeats_were_found():
    said = {"quote": "Tomas counted the boats", "file": FILE}
    assert checked(answer("cut", change="restated", restates=said))[0].fields["restates"] == {
        "file": FILE, "exact_quote": "Tomas counted the boats", "found": True}
    # The cut passage itself is no proof that the words are said somewhere else
    itself = checked(answer("cut", change="restated", restates={"quote": "gulls wheeled", "file": FILE}))[0]
    assert itself.fields["restates"]["found"] is False and not itself.problem
    other = checked(answer("cut", restates={"quote": "the gulls", "file": "chapters/00.md"}),
                    files={"chapters/00.md": "He heard the gulls."})[0]
    assert other.fields["restates"]["found"] is True
    assert checked(answer("cut", restates="Not a known line"))[0].fields["restates"]["found"] is False


def test_discuss_keeps_the_words_and_needs_a_reason():
    result, issue = checked(answer("discuss", reason="Does Mara know the wall is watched?"))
    stored = rs.with_suggestion(issue, result.fields)
    assert stored["anchors"] == issue["anchors"] and stored["suggested_replacement"] == ""
    assert stored["suggestion_action"] == "discuss" and stored["suggestion_reason"].startswith("Does Mara")
    assert "reason" in checked(answer("discuss", reason=""))[0].problem


@pytest.mark.parametrize("raw", ["", "I would cut this.", "```json\n{\"action\": \"rewrite\"}\n```", '{"action": "cut", "pass',
                                 '{"revised_passage": "Old format."}'])
def test_malformed_answers_are_a_problem_not_an_error(raw):
    result, _ = checked(raw)
    assert not result.fields and "JSON" in result.problem


@pytest.mark.parametrize("raw, problem", [
    (answer(passage="The gulls circled the harbour."), "isn't in the paragraph word for word"),
    (answer(passage="Tomas counted the boats"), "outside the paragraph"),
    (answer(passage=""), "`passage` is empty"),
    (answer(revised=""), "`revised` is empty"),
    (answer(revised=GULLS), "same as the passage"),
    (answer(revised="[INTIMATE SCENE: filtered]"), "content-filter placeholder"),
    (answer(revised="Somewhere below, a man counted the boats."), "“counted the boats”"),
])
def test_an_answer_that_fails_a_check_names_the_problem(raw, problem):
    result, _ = checked(raw)
    assert not result.fields and problem in result.problem


def test_one_repeated_word_brings_a_retry_but_does_not_cost_the_suggestion():
    text = STORY.replace("The bell rang", "The boats lay still, boats on boats. The bell rang")
    target = rs.locate(issue_at(GULLS), FILE, text)
    decision = rs.parse_decision(answer(revised="The boats creaked."))
    assert "“boats”" in rs.check(decision, target, {}.get).problem
    assert rs.check(decision, target, {}.get, final=True).fields


def test_quote_marks_and_dashes_may_differ_from_the_file():
    text = "Mara slept.\n\n“Don’t wait—go,” he said.\n"
    result, _ = checked(answer("cut", passage='"Don\'t wait-go," he said.'), text=text, quote="he said")
    assert result.fields["exact_quote"] == "“Don’t wait—go,” he said."


def test_alternatives_that_fail_a_check_are_left_out():
    result, _ = checked(answer(alternatives=["The wall was bare.", "A man counted the boats.", "Third option."]))
    assert [a["suggested_replacement"] for a in result.fields["alternatives"]] and len(result.fields["alternatives"]) == 1


def test_the_prompt_carries_the_paragraph_the_idea_and_the_other_findings():
    issue = issue_at(GULLS, suggestion_idea="Drop the gulls.")
    target = rs.locate(issue, FILE, STORY)
    others = rs.others_in_paragraph(issue, [
        issue, dict(issue_at("Mara slept badly."), id="b", title="Told, not shown"),
        dict(issue_at("The bell rang twice."), id="c", title="Elsewhere")], target)
    from api.services.assist_helpers import load_simple_prompt
    prompt = rs.build_prompt(load_simple_prompt("review-suggest.md"), "THE BRIEFING", issue, target, others, bridge=True)
    assert prompt.startswith("THE BRIEFING") and "Drop the gulls." in prompt and "{{" not in prompt
    assert "- Told, not shown" in prompt and "Elsewhere" not in prompt
    assert "She woke before the bell." in prompt and "Tomas" not in prompt and "FACT CHECK" in prompt


def test_the_review_prompt_asks_for_fixes_only_when_an_endpoint_writes_them():
    from api.routers.review import _suppress_nsfw_endpoint_directions
    from api.services.assist_helpers import load_simple_prompt
    full = load_simple_prompt("harness-review.md")
    assert '"suggested_replacement"' in full and "ALTERNATIVE SUGGESTIONS" in full
    for native in (True, False):
        prompt = _suppress_nsfw_endpoint_directions(full, native_bridge=native)
        assert "suggested_replacement" not in prompt and "ALTERNATIVE SUGGESTIONS" not in prompt
        assert "do not write replacement text" in prompt and '"evidence"' in prompt


# ---------------------------------------------------------------------------
# A whole review
# ---------------------------------------------------------------------------

@pytest.fixture
def story(env):  # noqa: F811
    (env.st.workspace_dir / FILE).write_text(STORY, encoding="utf-8")
    return env


def flagged(prompt):
    found = re.search(r"<flagged>\n(.*?)\n</flagged>", prompt, re.DOTALL)
    return found.group(1) if found else None


class Agent:
    """A fake harness: the review records `quotes`; `reply(quote, prompt, args)` answers each suggestion."""

    def __init__(self, env, run_id, quotes, reply):  # noqa: F811
        self.env, self.run_id, self.quotes, self.reply = env, run_id, quotes, reply
        self.suggestions = []
        self.busy = self.most_busy = 0

    async def run(self, argv, cwd, stop_event, queue, extra_env=None):
        args, prompt = [str(a) for a in argv], argv.stdin_data.decode("utf-8")
        if not self.suggestions and "MODE: Suggest" not in prompt:
            for quote in self.quotes:
                record_issue(self.env, self.run_id, quote)
            await queue.put(("chunk", json.dumps({"type": "system", "session_id": "sess-review"}) + "\n"))
            await queue.put(("done", 0))
            return
        self.suggestions.append((args, prompt))
        number = len(self.suggestions)
        self.busy += 1
        self.most_busy = max(self.most_busy, self.busy)
        try:
            text = self.reply(flagged(prompt), prompt, args)
            if text is None:
                await until_stopped(stop_event, queue)
                return
            await queue.put(("chunk", json.dumps({"type": "system", "session_id": f"sess-{number}"}) + "\n"))
            await asyncio.sleep(0.05)
            await queue.put(("chunk", claude_text(text)))
            await queue.put(("done", 0))
        except RuntimeError as e:
            await queue.put(("chunk", f"{e}\n"))
            await queue.put(("done", 1))
        finally:
            self.busy -= 1


def review(env, agent, **payload):  # noqa: F811
    events = run_harness_review(env, getattr(agent, "run", agent), session_id=agent.run_id, template_id="line-edit",
                                **{"depth": "full", "show": 6, "min_severity": "major", **payload})
    return events, rr.get_run(agent.run_id)


def by_quote(run, quote):
    return next(i for i in run["issues"] + run["held"] if i.get("source_quote") == quote)


# One per paragraph: the ranking holds back further findings of one kind in the same paragraph
QUOTES = [GULLS, "The lamps burned low.", "The bell rang twice."]


def test_each_finding_is_shown_first_then_filled_in(story):
    replies = {
        GULLS: answer("cut", change="filler"),
        "The lamps burned low.": answer(passage="The lamps burned low.", revised="The lamps guttered."),
        "The bell rang twice.": answer("discuss", passage="The bell rang twice.", reason="Who rings it?"),
    }
    agent = Agent(story, "rev_all", QUOTES, lambda quote, *_: replies[quote])
    events, run = review(story, agent)
    order = [e["status"] for e in events if e["status"] in ("issues", "suggestions", "suggestion", "complete")]
    assert order == ["issues", "suggestions", "suggestion", "suggestion", "suggestion", "complete"]
    ids = {i["id"] for i in of(events, "issues")[0]["issues"]}
    assert set(of(events, "suggestions")[0]["issue_ids"]) <= ids and 1 < agent.most_busy <= sw.SUGGESTION_WORKERS
    assert by_quote(run, GULLS)["suggestion_action"] == "cut"
    assert by_quote(run, "The lamps burned low.")["suggested_replacement"] == "guttered"
    assert by_quote(run, "The bell rang twice.")["suggestion_reason"] == "Who rings it?"
    assert run["run"]["status"] == "complete" and not any("suggestion" in n.lower() for n in run["run"]["notes"])
    logs = [e for e in story.logs if e["mode"] == "review_suggest"]
    assert len(logs) == 3 and all(e["issue_id"] and e["run_id"] == "rev_all" for e in logs)


def test_quick_writes_no_suggestions_and_keeps_a_recorded_fix_as_an_idea(story):
    agent = Agent(story, "rev_quick", [], None)

    async def with_fix(argv, cwd, stop_event, queue, extra_env=None):
        path = story.st.workspace_dir / "outputs/cache/review_sessions/rev_quick_issues.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["issues"].append({"chapter": FILE, "category": "craft", "severity": "major", "exact_quote": GULLS,
                               "diagnosis": "Flat.", "suggested_replacement": "The wall was bare."})
        path.write_text(json.dumps(data), encoding="utf-8")
        await queue.put(("done", 0))

    with_fix.run_id = "rev_quick"
    events, run = review(story, with_fix, depth="quick")
    issue = by_quote(run, GULLS)
    assert not of(events, "suggestions") and not agent.suggestions
    assert not issue.get("suggested_replacement") and issue["suggestion_idea"] == "The wall was bare."


def test_a_repeated_phrase_is_sent_back_exactly_once(story):
    def reply(quote, prompt, args):
        return answer(revised="A man counted the boats.")

    agent = Agent(story, "rev_retry", [GULLS], reply)
    _, run = review(story, agent)
    assert len(agent.suggestions) == 2
    retry_args, retry = agent.suggestions[1]
    assert "counted the boats" in retry and "THE PARAGRAPH" not in retry
    assert retry_args[retry_args.index("--resume") + 1] == "sess-1" and "--fork-session" not in retry_args
    issue = by_quote(run, GULLS)
    assert not rs.SUGGESTION_ACTIONS.count(issue.get("suggestion_action"))
    assert issue["suggestion_error"].startswith("No suggestion written: the new wording repeats")
    assert issue["exact_quote"] == GULLS  # still shown as the review found it
    assert any("1 of 1 suggestions was not written" in n for n in run["run"]["notes"])


def test_the_retry_can_put_it_right(story):
    agent = Agent(story, "rev_right", [GULLS], lambda quote, *_: answer() if quote is None else "Sorry, no JSON here.")
    _, run = review(story, agent)
    assert len(agent.suggestions) == 2 and by_quote(run, GULLS)["suggested_replacement"]
    assert "suggestion_error" not in by_quote(run, GULLS)


def test_one_failed_call_leaves_the_others_and_the_review_conversation_alone(story):
    def reply(quote, prompt, args):
        if quote == GULLS:
            raise RuntimeError("no such conversation at C:\\Users\\someone\\x.json")
        return answer("cut", passage=quote)

    agent = Agent(story, "rev_fail1", QUOTES, reply)
    _, run = review(story, agent)
    failed = by_quote(run, GULLS)
    assert "harness call failed" in failed["suggestion_error"] and "someone" not in failed["suggestion_error"]
    assert [by_quote(run, q)["suggestion_action"] for q in QUOTES[1:]] == ["cut", "cut"]
    # A failed fork is tried once more as a new conversation, and the run keeps the review's own
    tries = [args for args, prompt in agent.suggestions if flagged(prompt) == GULLS]
    assert ["--fork-session" in t for t in tries] == [True, False] and "--resume" not in tries[1]
    assert run["run"]["harness_session_id"] == "sess-review" and run["run"]["status"] == "complete"


def test_a_harness_that_cannot_answer_at_all_is_not_asked_for_every_finding(story):
    quotes = QUOTES + ["Rain fell at noon.", "A dog barked somewhere."]

    def reply(quote, prompt, args):
        raise RuntimeError("usage limit reached")

    agent = Agent(story, "rev_limit", quotes, reply)
    with patch.object(sw, "SUGGESTION_WORKERS", 1):
        _, run = review(story, agent)
    asked = {flagged(p) for _, p in agent.suggestions}
    assert len(asked) == sw.GIVE_UP_AFTER
    assert any("usage limit reached" in n and "5 of 5" in n for n in run["run"]["notes"])


def test_stop_keeps_what_is_finished_and_leaves_the_rest(story):
    waiting = threading.Event()

    def reply(quote, prompt, args):
        if quote == GULLS:
            return answer("cut")
        waiting.set()
        return None  # busy until stopped

    def stop_soon():
        waiting.wait(10)
        for _ in range(200):
            if any(i.get("suggestion_action") for i in rr.get_run("rev_stop")["issues"]):
                break
            threading.Event().wait(0.02)
        story.client.post("/api/assist/review/stop/rev_stop")

    agent = Agent(story, "rev_stop", QUOTES, reply)
    stopper = threading.Thread(target=stop_soon)
    stopper.start()
    events, run = review(story, agent)
    stopper.join(10)
    assert run["run"]["status"] == "stopped" and events[-1]["status"] == "complete" and agent.busy == 0
    assert by_quote(run, GULLS)["suggestion_action"] == "cut"
    for quote in QUOTES[1:]:
        left = by_quote(run, quote)
        assert "suggestion_action" not in left and "suggestion_error" not in left and left["status"] == "pending"
    assert any("the review was stopped" in n for n in run["run"]["notes"])


def test_the_bridge_config_outlives_a_closed_stream_until_the_last_worker_ends(env):  # noqa: F811
    release, finished, started = threading.Event(), threading.Event(), threading.Event()

    class Writer:
        run_id, stop = "rev_gone", threading.Event()

        def write(self, issue_id):
            started.set()
            release.wait(10)
            return sw.Outcome(issue_id, written=True)

    async def leave_early():
        pool = sw.SuggestionPool(Writer(), ["a", "b"], on_finished=finished.set)
        stream = pool.run(lambda: asyncio.sleep(0, False))
        first = asyncio.ensure_future(stream.__anext__())
        await asyncio.to_thread(started.wait, 10)
        first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        assert Writer.stop.is_set() and not finished.is_set()
        release.set()
        assert await asyncio.to_thread(finished.wait, 10)

    asyncio.run(leave_early())


def test_an_issue_the_author_opened_goes_next(story):
    def reply(quote, prompt, args):
        if len(agent.suggestions) == 1:
            res = story.client.post(f"/api/assist/review/runs/rev_front/issues/{waiting[-1]}/prioritize")
            assert res.json() == {"moved": True}
        return answer("cut", passage=quote)

    agent = Agent(story, "rev_front", QUOTES, reply)
    waiting = []
    started = sw.SuggestionPool.__init__

    def note_queue(pool, writer, ids, on_finished):
        waiting.extend(ids)
        started(pool, writer, ids, on_finished)

    with patch.object(sw, "SUGGESTION_WORKERS", 1), patch.object(sw.SuggestionPool, "__init__", note_queue):
        events, _ = review(story, agent)
    assert [e["issue_id"] for e in of(events, "suggestion")] == [waiting[0], waiting[2], waiting[1]]
    assert sw.prioritize("rev_front", waiting[0]) is False


def test_the_passage_is_found_again_when_the_chapter_changed_meanwhile(story):
    chapter = story.st.workspace_dir / FILE

    def reply(quote, prompt, args):
        text = chapter.read_text(encoding="utf-8")
        if quote == GULLS:
            chapter.write_text(text.replace("# The Quay\n", "# The Quay\n\nA new opening line.\n"), encoding="utf-8")
        return answer("cut", passage=quote)

    _, run = review(story, Agent(story, "rev_moved", [GULLS], reply))
    assert by_quote(run, GULLS)["suggestion_action"] == "cut"

    def rewrite(quote, prompt, args):
        chapter.write_text(STORY.replace(GULLS, "Gulls, everywhere."), encoding="utf-8")
        return answer("cut", passage=quote)

    chapter.write_text(STORY, encoding="utf-8")
    agent = Agent(story, "rev_rewritten", [GULLS], rewrite)
    _, run = review(story, agent)
    assert len(agent.suggestions) == 1 and "the passage changed" in by_quote(run, GULLS)["suggestion_error"]


def test_a_finding_the_author_closed_meanwhile_stays_as_they_left_it(story):
    def reply(quote, prompt, args):
        issue = by_quote(rr.get_run("rev_closed"), quote)
        rr.update_issue("rev_closed", issue["id"], {"status": "dismissed"})
        return answer("cut", passage=quote)

    events, run = review(story, Agent(story, "rev_closed", [GULLS], reply))
    issue = by_quote(run, GULLS)
    assert issue["status"] == "dismissed" and "suggestion_action" not in issue
    assert of(events, "suggestion")[0]["issue"] is None


def test_concurrent_changes_to_one_run_keep_each_other(env):  # noqa: F811
    rr.create_run({"run_id": "rev_race", "target": FILE})
    rr.save_issues("rev_race", [dict(issue_at(GULLS), id=f"i{n}") for n in range(12)], [])

    def suggest(n):
        rr.change_issue("rev_race", f"i{n}", lambda i: dict(i, suggestion_action="cut"))

    def discuss(n):
        rr.update_issue("rev_race", f"i{n}", {"status": "in_discussion"})

    jobs = [threading.Thread(target=fn, args=(n,)) for n in range(12) for fn in (suggest, discuss)]
    for job in jobs:
        job.start()
    for job in jobs:
        job.join(20)
    issues = rr.get_run("rev_race")["issues"]
    assert all(i["suggestion_action"] == "cut" and i["status"] == "in_discussion" for i in issues)


# ---------------------------------------------------------------------------
# The issue's thread
# ---------------------------------------------------------------------------

def test_the_thread_continues_the_conversation_that_wrote_the_suggestion(story):
    agent = Agent(story, "rev_thread", [GULLS], lambda quote, *_: answer("cut"))
    _, run = review(story, agent)
    issue = by_quote(run, GULLS)
    sid = threads.thread_session_id("rev_thread", issue["id"])
    assert story.st.get_harness_session(sid, "claude-code") == "sess-1"
    assert issue["status"] == "pending" and threads.load_turns("rev_thread", issue["id"]) == []
    # That conversation was briefed, so the first message needs no briefing; another helper gets one
    assert threads.harness_briefing("rev_thread", run, issue["id"])[:60] in agent.suggestions[0][1]
    from api.routers.review_threads import ReviewThreadRequest, _harness_prompt
    req = ReviewThreadRequest(run_id="rev_thread", issue_id=issue["id"], message="Why cut it?")
    first, _, _ = _harness_prompt("rev_thread", run, issue["id"], req, "sess-1", [], True, False)
    assert "ISSUE (JSON)" not in first and "MODE: Discuss" in first and "margin_resolve_issue" in first
    assert story.st.get_harness_session(sid, "codex") is None
    other, _, _ = _harness_prompt("rev_thread", run, issue["id"], req, None, [], True, False)
    assert "ISSUE (JSON)" in other and "cut the quoted words" in other


def test_a_thread_that_has_started_keeps_its_own_conversation(story):
    def reply(quote, prompt, args):
        issue = by_quote(rr.get_run("rev_talk"), quote)
        threads.append_turn("rev_talk", issue["id"], {"message": "Hm", "reply": "Yes", "status": "ok"})
        return answer("cut")

    _, run = review(story, Agent(story, "rev_talk", [GULLS], reply))
    sid = threads.thread_session_id("rev_talk", by_quote(run, GULLS)["id"])
    assert story.st.get_harness_session(sid, "claude-code") is None


def test_suggestion_turns_cannot_record_or_change_issues(story):
    import margin_mcp_server as mcp
    configs = []

    def reply(quote, prompt, args):
        config = json.loads(Path(args[args.index("--mcp-config") + 1]).read_text(encoding="utf-8"))
        configs.append(config["mcpServers"]["margin-nsfw-bridge"]["env"])
        return answer("cut")

    review(story, Agent(story, "rev_ro", [GULLS], reply))
    assert configs[0]["MARGIN_BRIDGE_READONLY"] == "1" and configs[0]["MARGIN_BRIDGE_TOOLS"] == "native"
    with patch.dict(os.environ, {"MARGIN_BRIDGE_TOOLS": "native", "MARGIN_BRIDGE_READONLY": "1"}):
        tools = mcp.get_available_tools()
    assert set(tools) == set(mcp.NATIVE_BRIDGE_TOOLS)  # the same list, so none reads as removed
    for name in mcp.WRITING_BRIDGE_TOOLS:
        assert json.loads(tools[name][0](issue_id="x"))["status"] == "refused"
    assert tools["margin_search"] is mcp.TOOL_REGISTRY["margin_search"] or tools["margin_search"][0] is mcp.margin_search


# ---------------------------------------------------------------------------
# Write suggestion and Promote
# ---------------------------------------------------------------------------

def saved_run(env, run_id, queue=(), held=(), harness="claude-code"):  # noqa: F811
    rr.create_run({"run_id": run_id, "template_id": "line-edit", "target": FILE, "tier": "agent", "harness": harness,
                   "harness_session_id": "sess-review", "show": 3, "status": "complete", "depth": "full"})
    rr.save_issues(run_id, list(queue), list(held))


def with_agent(env, agent, call, endpoint=False):  # noqa: F811
    patches = harness_env(env, {}, endpoint) + [patch("api.routers.review.run_harness", side_effect=getattr(agent, "run", agent))]
    for p in patches:
        p.start()
    try:
        return call()
    finally:
        for p in patches:
            p.stop()


def write_suggestion(env, run_id, **extra):  # noqa: F811
    return env.client.post("/api/assist/review/regenerate", json={
        "active_file": FILE, "quote": GULLS, "diagnosis": "Flat.", "harness": "claude-code",
        "run_id": run_id, "issue_id": "issue_1", **extra})


def test_write_suggestion_uses_the_same_prompt_and_saves_the_answer(story):
    saved_run(story, "rev_write", [issue_at(GULLS, suggestion_error="No suggestion written: before.")])
    agent = Agent(story, "rev_write", [], lambda quote, *_: answer("cut"))
    res = with_agent(story, agent, lambda: write_suggestion(story, "rev_write"))
    assert res.status_code == 200 and res.json()["issue"]["suggestion_action"] == "cut"
    assert res.json()["log"]["mode"] == "review_suggest"
    args, prompt = agent.suggestions[0]
    assert "MODE: Suggest" in prompt and args[args.index("--resume") + 1] == "sess-review" and "--fork-session" in args
    assert not Path(args[args.index("--mcp-config") + 1]).exists()
    saved = rr.get_run("rev_write")["issues"][0]
    assert saved["suggestion_action"] == "cut" and "suggestion_error" not in saved


def test_write_suggestion_says_why_there_is_none(story):
    saved_run(story, "rev_none", [issue_at(GULLS)])
    agent = Agent(story, "rev_none", [], lambda quote, *_: "No idea.")
    res = with_agent(story, agent, lambda: write_suggestion(story, "rev_none"))
    assert res.status_code == 500 and res.json()["detail"].startswith("No suggestion written")
    assert with_agent(story, agent, lambda: write_suggestion(story, "rev_none", issue_id="nope")).status_code == 404


@pytest.mark.parametrize("extra", [{"user_guidance": "Shorter."}, {"previous_replacement": "The wall was bare."}])
def test_regenerate_and_refine_keep_their_own_prompt(story, extra):
    saved_run(story, "rev_regen", [issue_at(GULLS)])
    prompts = []

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        prompts.append(argv.stdin_data.decode("utf-8"))
        await queue.put(("chunk", claude_text(json.dumps({"revised_passage": "The wall was empty."}))))
        await queue.put(("done", 0))

    with_agent(story, fake, lambda: write_suggestion(story, "rev_regen", **extra))
    assert prompts and "MODE: Suggest" not in prompts[0]


@pytest.mark.parametrize("action", ["cut", "discuss"])
def test_promote_writes_the_suggestion_with_the_same_prompt(story, action):
    saved_run(story, "rev_promote", held=[issue_at(GULLS)])
    agent = Agent(story, "rev_promote", [], lambda quote, *_: answer(action))
    res = with_agent(story, agent, lambda: story.client.post("/api/assist/review/runs/rev_promote/held/issue_1/promote"))
    last = sse(res.text)[-1]
    assert last["written"] is True and last["note"] is None and "MODE: Suggest" in agent.suggestions[0][1]
    run = rr.get_run("rev_promote")
    assert run["held"] == [] and run["issues"][0]["suggestion_action"] == action
    assert run["issues"][0]["placement"] == "queue"


# ---------------------------------------------------------------------------
# Storage, older runs, and the endpoint paths
# ---------------------------------------------------------------------------

def test_an_older_run_loads_unchanged(env):  # noqa: F811
    old = issue_at(GULLS, suggested_replacement="The wall was bare.", status="pending")
    saved_run(env, "rev_old", [old])
    path = rr.run_dir("rev_old") / "issues.json"
    before = path.read_text(encoding="utf-8")
    loaded = env.client.get("/api/assist/review/runs/rev_old").json()["issues"][0]
    assert loaded["suggested_replacement"] == "The wall was bare." and "suggestion_action" not in loaded
    assert path.read_text(encoding="utf-8") == before


def test_patches_carry_the_action_and_new_wording_replaces_a_cut(env):  # noqa: F811
    saved_run(env, "rev_patch", [issue_at(GULLS, suggestion_action="cut", suggested_replacement="")])
    url = "/api/assist/review/runs/rev_patch/issues/issue_1"
    place = {"before": "slept badly. ", "after": "She woke", "block": False}
    applied = env.client.patch(url, json={"status": "applied", "cut_context": place})
    assert applied.json()["cut_context"] == place and applied.json()["suggestion_action"] == "cut"
    assert env.client.patch(url, json={"suggestion_action": "shorten"}).status_code == 400
    assert rr.update_issue("rev_patch", "issue_1", {"suggested_replacement": "Bare."})["suggestion_action"] == "replace"


def test_an_accepted_cut_is_settled_for_the_next_review(env):  # noqa: F811
    saved_run(env, "rev_settled", [issue_at(GULLS, suggestion_action="cut", suggested_replacement="", status="applied")])
    settled = review_history.load_settled(FILE)
    block = review_history.settled_block(settled, STORY.replace(GULLS + " ", ""), 4000)
    assert "Flat." in block or "gulls" in block


def test_with_an_endpoint_the_review_records_fixes_and_the_endpoint_writes_the_rest(story):
    prompts = []

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        prompts.append(argv.stdin_data.decode("utf-8"))
        path = story.st.workspace_dir / "outputs/cache/review_sessions/rev_ep_issues.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["issues"].append({"chapter": FILE, "category": "craft", "severity": "major", "exact_quote": GULLS,
                               "diagnosis": "Flat.", "suggested_replacement": "The wall was bare."})
        path.write_text(json.dumps(data), encoding="utf-8")
        record_issue(story, "rev_ep", "The bell rang twice.")
        await queue.put(("done", 0))

    client = FakeClient()
    with patch("api.routers.review.resolve_simple_assist_client", return_value=client):
        events = run_harness_review(story, fake, bridge=True, session_id="rev_ep", template_id="line-edit",
                                    depth="full", min_severity="major")
    assert len(prompts) == 1 and '"suggested_replacement"' in prompts[0] and "ALTERNATIVE SUGGESTIONS" in prompts[0]
    assert [c["stage"] for c in client.calls] == ["compose"]
    assert not of(events, "suggestions") and not of(events, "suggestion")
    run = rr.get_run("rev_ep")
    assert all(i.get("suggested_replacement") and "suggestion_action" not in i for i in run["issues"])
    assert by_quote(run, GULLS)["suggested_replacement"] == "The wall was bare."


def test_other_harnesses_get_a_new_conversation(story):
    saved_run(story, "rev_codex", [issue_at(GULLS)], harness="codex")
    seen = []

    def call(prompt, result, session, fork):
        seen.append((session, fork))
        result.content, result.session_id = answer("cut"), "codex-1"

    writer = sw.SuggestionWriter("rev_codex", "codex", call, threading.Event(), story.st, review_session="sess-review")
    assert writer.write("issue_1").written and seen == [(None, False)]
    assert story.st.get_harness_session(threads.thread_session_id("rev_codex", "issue_1"), "codex") == "codex-1"
