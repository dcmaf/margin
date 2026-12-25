"""Who writes a suggestion (docs/design/review-automation.md, step 1b): the author's endpoint, the
harness, or both side by side, and that explicit text never reaches a harness while an endpoint is on.

Every model and harness call is faked. The story is invented; its "explicit" words are the mildest
ones the classifier knows.
"""
import asyncio
import json
import os
import re
import threading
import time
from pathlib import Path
from unittest.mock import patch

import pytest

from api.services import review_runs as rr
from api.services import review_suggest as rs
from api.services import review_threads as threads
from api.services import suggestion_endpoint as se
from api.services import suggestion_writer as sw
from api.services.assist_helpers import load_simple_prompt
from api.services.endpoint_queue import endpoint_queue
from api.services.harness_privacy import (
    any_private, drop_private_lines, fail_closed, private_paragraphs, public_facts, quotes_private,
    redact_private_paragraphs,
)
from api.services.review_pipeline import harness_private_text
from api.services.writing_preferences import PREFERENCES_REL
from tests.test_review_pipeline_3a import (  # noqa: F401  (env is a fixture)
    FakeClient, claude_text, endpoint_settings, env, harness_env, of, post_review, sse, until_stopped,
)

FILE = "chapters/01-call.md"
#: In every explicit passage of the story, beside the word that makes it explicit
MARKER = "glassfern"
GULLS = "The gulls wheeled over the harbour wall."
BELL = "The bell rang twice."
LAMPS = "The lamps burned low."
KETTLE = "The kettle clicked off."        # clean words in a partly explicit paragraph
WATER = "Naked under the glassfern light, she waded in."
CLEAN, PRIVATE = [GULLS, BELL, LAMPS], [KETTLE, WATER]
STORY = (
    "# The Quay\n\n"
    f"Mara slept badly. {GULLS} She woke before the time.\n\n"
    f"{BELL} Tomas counted the boats and said nothing.\n\n"
    f"{KETTLE} She stood naked by the glassfern on the sill.\n\n"
    f"{LAMPS} Nobody came up the path.\n\n"
    f"{WATER} The cold took her breath.\n\n"
    "Rain fell at noon. It did not last.\n"
)


def cut(passage, **extra):
    return json.dumps({"action": "cut", "passage": passage, "revised": "", "alternatives": [], "reason": "Filler.",
                       "change": "filler", "restates": None, **extra})


def flagged(prompt):
    found = re.search(r"<flagged>\n(.*?)\n</flagged>", prompt, re.DOTALL)
    return found.group(1) if found else None


def finding(quote, **extra):
    return {"id": "issue_1", "kind": "span", "category": "craft", "diagnosis": "Flat.", "anchors": [
        {"file": FILE, "prefix": "", "exact_quote": quote, "suffix": "", "role": "primary"}], **extra}


class Harness:
    """A fake harness that keeps everything it was given: arguments, prompt, environment and bridge config."""

    def __init__(self, env, run_id, quotes=(), reply=None, recorded=None):  # noqa: F811
        self.env, self.run_id, self.quotes = env, run_id, quotes
        self.reply = reply or (lambda quote, prompt, args: cut(quote))
        self.recorded = recorded or {}
        self.reviews, self.suggestions, self.seen, self.configs = [], [], [], []

    def record(self, quote):
        path = self.env.st.workspace_dir / "outputs/cache/review_sessions" / f"{self.run_id}_issues.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["issues"].append({"chapter": FILE, "category": "craft", "severity": "major", "exact_quote": quote,
                               "diagnosis": "Flat.", **self.recorded.get(quote, {})})
        path.write_text(json.dumps(data), encoding="utf-8")

    def keep(self, argv, extra_env):
        args, prompt = [str(a) for a in argv], (argv.stdin_data or b"").decode("utf-8")
        config = Path(args[args.index("--mcp-config") + 1])
        text = config.read_text(encoding="utf-8")
        self.configs.append((config, json.loads(text)["mcpServers"]["margin-nsfw-bridge"]["env"]))
        self.seen += [*args, prompt, json.dumps(extra_env or {}), text]
        return args, prompt

    async def run(self, argv, cwd, stop_event, queue, extra_env=None):
        args, prompt = self.keep(argv, extra_env)
        if "MODE: Suggest" not in prompt and not self.suggestions:
            self.reviews.append(prompt)
            for quote in self.quotes:
                self.record(quote)
            await queue.put(("chunk", json.dumps({"type": "system", "session_id": "sess-review"}) + "\n"))
            await queue.put(("done", 0))
            return
        self.suggestions.append((args, prompt))
        number = len(self.suggestions)
        try:
            text = await asyncio.to_thread(self.reply, flagged(prompt), prompt, args)
            if text is None:
                await until_stopped(stop_event, queue)
                return
            await queue.put(("chunk", json.dumps({"type": "system", "session_id": f"sess-{number}"}) + "\n"))
            await queue.put(("chunk", claude_text(text)))
            await queue.put(("done", 0))
        except RuntimeError as e:
            await queue.put(("chunk", f"{e}\n"))
            await queue.put(("done", 1))

    def asked(self):
        return [flagged(prompt) for _, prompt in self.suggestions if flagged(prompt)]

    def assert_saw_nothing_private(self):
        assert self.seen
        for text in self.seen:
            assert MARKER not in text.lower(), text[max(0, text.lower().index(MARKER) - 200):][:400]
        for prompt in (p for _, p in self.suggestions):
            assert not harness_private_text(True)(prompt)
        for config, bridge in self.configs:
            assert "MARGIN_BRIDGE_TOOLS" not in bridge and not config.exists()


class Endpoint(FakeClient):
    """The fake endpoint; `reply_to(quote, prompt)` answers a suggestion call."""

    def __init__(self, reply_to=None, **kwargs):
        super().__init__(suggest_fn=reply_to or (lambda quote, prompt: cut(quote)), **kwargs)

    def generate_to_completion(self, user_prompt="", **kwargs):  # the fallback reaches the same endpoint
        return self.suggest_fn(flagged(user_prompt), user_prompt)

    def asked(self):
        return [flagged(c["user"]) for c in self.calls if c["stage"] == "suggest"]


@pytest.fixture
def story(env):  # noqa: F811
    (env.st.workspace_dir / FILE).write_text(STORY, encoding="utf-8")
    return env


def running(env, harness, endpoint, call, active=True):  # noqa: F811
    """`call()` with both fakes in place and the endpoint on (or off) for explicit text."""
    patches = harness_env(env, {}, active) + [
        patch("api.routers.review.run_harness", side_effect=harness.run),
        patch("api.routers.review.resolve_simple_assist_client", return_value=endpoint)]
    for p in patches:
        p.start()
    try:
        return call()
    finally:
        for p in patches:
            p.stop()


def review(env, harness, endpoint, active=True, **payload):  # noqa: F811
    body = {"active_file": FILE, "message": "Review", "harness": "claude-code", "session_id": harness.run_id,
            "template_id": "line-edit", "depth": "full", "show": 12, "min_severity": "major", **payload}
    events = sse(running(env, harness, endpoint, lambda: env.client.post("/api/assist/review", json=body), active).text)
    return events, rr.get_run(harness.run_id)


def saved_run(run_id, queue=(), held=(), **meta):
    rr.create_run({"run_id": run_id, "template_id": "line-edit", "target": FILE, "tier": "agent", "harness": "claude-code",
                   "harness_session_id": "sess-review", "show": 3, "status": "complete", "depth": "full", **meta})
    rr.save_issues(run_id, list(queue), list(held))


def write_suggestion(env, run_id, issue_id="issue_1", **extra):  # noqa: F811
    return env.client.post("/api/assist/review/regenerate", json={
        "active_file": FILE, "quote": "", "diagnosis": "Flat.", "harness": "claude-code",
        "run_id": run_id, "issue_id": issue_id, **extra})


def by_quote(run, quote):
    return next(i for i in run["issues"] + run["held"] if i.get("source_quote") == quote)


def many_paragraphs(count, explicit=False):
    """A chapter with one finding to a paragraph, and the findings."""
    quotes = [f"Door number {n} was shut." for n in range(count)]
    body = "She stood naked by the glassfern" if explicit else "Someone had painted the step"
    return "# Doors\n\n" + "\n\n".join(f"{q} {body} at stop {n}." for n, q in enumerate(quotes)) + "\n", quotes


# ---------------------------------------------------------------------------
# Who writes: the one decision
# ---------------------------------------------------------------------------

def side(run_id, quote, harness="claude-code", check="on", **extra):
    saved_run(run_id, [finding(quote, **extra)])
    run = rr.get_run(run_id)
    is_private = fail_closed(harness_private_text(True)) if check == "on" else check
    return sw.choose_side(run_id, run, run["issues"][0], harness, is_private)


def test_the_side_that_writes_is_chosen_by_setup_and_passage(story):
    assert side("rev_s1", GULLS, harness=None, check=None) == sw.ENDPOINT
    assert side("rev_s2", WATER, check=None) == sw.HARNESS          # no endpoint on: as in step 1a
    assert side("rev_s3", GULLS) == sw.HARNESS
    assert side("rev_s4", WATER) == sw.ENDPOINT
    assert side("rev_s5", KETTLE) == sw.ENDPOINT                    # partly explicit counts as explicit


@pytest.mark.parametrize("extra", [
    {"diagnosis": "She is naked here."}, {"title": "Naked again"}, {"suggestion_idea": "Say naked once."},
    {"evidence": [{"file": FILE, "exact_quote": WATER}]}, {"title": "Echoes “by the glassfern on the sill”"},
    {"alternatives": [{"suggested_replacement": "naked"}]},
])
def test_explicit_words_anywhere_in_a_finding_send_it_to_the_endpoint(story, extra):
    assert side("rev_rec", GULLS, **extra) == sw.ENDPOINT


def test_a_passage_that_cannot_be_classified_goes_to_the_endpoint(story, capsys):
    def broken(text):
        raise RecursionError(text)

    assert side("rev_c1", GULLS, check=fail_closed(broken)) == sw.ENDPOINT
    assert side("rev_c2", GULLS, check=broken) == sw.ENDPOINT
    assert side("rev_c3", "Words that are nowhere in the chapter.") == sw.ENDPOINT
    assert "gulls" not in capsys.readouterr().out


def test_a_finding_that_cites_an_explicit_passage_goes_to_the_endpoint(story):
    first = finding(GULLS)["anchors"][0]
    for quote, writer in ((KETTLE, sw.ENDPOINT), ("Not in the chapter.", sw.ENDPOINT), (BELL, sw.HARNESS)):
        cited = {**first, "exact_quote": quote, "role": "evidence"}
        assert side(f"rev_cite{len(quote)}", GULLS, anchors=[first, cited]) == writer


def test_the_context_shown_with_a_finding_ends_at_its_own_paragraph(story):
    anchor = {**finding(LAMPS)["anchors"][0], "prefix": "by the glassfern on the sill.\n\n", "suffix": " Nobody came"}
    saved_run("rev_ctxt", [finding(LAMPS, anchors=[anchor])])
    run = rr.get_run("rev_ctxt")
    issue = run["issues"][0]
    prompt = sw.harness_prompt("rev_ctxt", run, issue, sw.locate_suggestion(issue), is_private=harness_private_text(True))
    assert MARKER not in prompt and '"after": "Nobody came"' in prompt


def test_a_paragraph_whose_lines_are_wrapped_is_judged_whole(story):
    (story.st.workspace_dir / FILE).write_text(f"# Q\n\n{GULLS}\nShe stood naked\nby the glassfern.\n", encoding="utf-8")
    assert side("rev_wrap", GULLS) == sw.ENDPOINT


def test_the_prompts_own_words_do_not_count_as_explicit():
    is_private = harness_private_text(True)
    for text in (load_simple_prompt("review-suggest.md"), sw.FILTERED_BRIDGE_DIRECTIVE, sw.PRIVATE_PROBLEM):
        assert not is_private(text)


def test_removing_explicit_text():
    is_private = harness_private_text(True)
    assert drop_private_lines("- Plain.\n- She is naked.\n- Short.", is_private) == "- Plain.\n- Short."
    redacted = redact_private_paragraphs(STORY, is_private)
    assert MARKER not in redacted and KETTLE not in redacted and GULLS in redacted and redacted.count("[REDACTED") == 2
    # The middle of an explicit paragraph has no explicit word of its own
    assert redact_private_paragraphs("by the glassfern on the sill.", is_private, STORY).startswith("[REDACTED")
    facts = "- Repeated words: “naked” ×3, “harbour” ×2.\n- Repeated phrases: “by the glassfern” ×2.\n- Length: 90 words."
    assert public_facts(facts, is_private, STORY) == "- Repeated words: “harbour” ×2.\n- Length: 90 words."
    held = private_paragraphs(STORY, is_private)
    assert quotes_private({"title": "Says “by the glassfern on the sill” twice"}, held)
    assert not quotes_private({"title": "The gulls again"}, held) and not quotes_private(GULLS, held)
    assert any_private({"a": ["x", {"b": "naked"}]}, is_private) and not any_private({"a": 1}, is_private)
    assert drop_private_lines(STORY, None) == redact_private_paragraphs(STORY, None) == public_facts(STORY, None, "") == STORY


# ---------------------------------------------------------------------------
# A harness review with an endpoint on
# ---------------------------------------------------------------------------

def test_findings_are_shown_first_then_each_side_writes_its_own(story):
    harness, endpoint = Harness(story, "rev_both", CLEAN + PRIVATE), Endpoint()
    events, run = review(story, harness, endpoint)
    order = [e["status"] for e in events if e["status"] in ("issues", "suggestions", "suggestion", "complete")]
    assert order == ["issues", "suggestions"] + ["suggestion"] * 5 + ["complete"]
    assert not any(i.get("suggested_replacement") for i in of(events, "issues")[0]["issues"])
    assert sorted(harness.asked()) == sorted(CLEAN) and sorted(endpoint.asked()) == sorted(PRIVATE)
    assert all(by_quote(run, q)["suggestion_action"] == "cut" for q in CLEAN + PRIVATE)
    assert run["run"]["status"] == "complete" and run["run"]["harness_filtered"] is True
    harness.assert_saw_nothing_private()
    # The harness reads the filtered chapter through the bridge the review had, and can't record anything
    args, prompt = harness.suggestions[0]
    assert "margin_get_sanitized_document" in prompt and "never open or search chapter files" in prompt
    assert harness.configs[0][1].get("MARGIN_BRIDGE_READONLY") is None
    assert all(bridge["MARGIN_BRIDGE_READONLY"] == "1" for _, bridge in harness.configs[1:])
    assert all("--fork-session" in a and a[a.index("--resume") + 1] == "sess-review" for a, _ in harness.suggestions)
    # Only what the harness wrote has a harness conversation for its thread to go on from
    attached = {q: story.st.get_harness_session(threads.thread_session_id("rev_both", by_quote(run, q)["id"]), "claude-code")
                for q in CLEAN + PRIVATE}
    assert all(attached[q] for q in CLEAN) and not any(attached[q] for q in PRIVATE)
    logs = {e["issue_id"]: e for e in story.logs if e["mode"] == "review_suggest"}
    assert len(logs) == 5
    assert all(logs[by_quote(run, q)["id"]]["model_used"] == "fake-model" for q in PRIVATE)
    assert all("claude" in logs[by_quote(run, q)["id"]]["model_used"].lower() for q in CLEAN)


def test_both_sides_work_at_the_same_time(story):
    meet = threading.Barrier(2, timeout=10)

    def together(quote, *_):
        meet.wait()
        return cut(quote)

    harness, endpoint = Harness(story, "rev_par", [GULLS, WATER], together), Endpoint(together)
    _, run = review(story, harness, endpoint)
    assert [by_quote(run, q)["suggestion_action"] for q in (GULLS, WATER)] == ["cut", "cut"]


def test_the_review_prompt_and_everything_around_it_leave_explicit_text_out(story):
    ws = story.st.workspace_dir
    (ws / "chapters/CHAPTERS.md").write_text("- 01-call.md — Mara stands naked by the glassfern.\n", encoding="utf-8")
    (ws / "characters/mara.md").write_text("# Mara\nQuiet.\nOften naked by the glassfern.\n", encoding="utf-8")
    (ws / PREFERENCES_REL).parent.mkdir(exist_ok=True)
    (ws / PREFERENCES_REL).write_text("- Never write naked glassfern again.\n- Short sentences.\n", encoding="utf-8")
    earlier = finding(WATER, id="issue_9", title="Naked glassfern", status="dismissed", category="craft")
    saved_run("rev_earlier", [earlier])
    recorded = {GULLS: {"title": "Gulls"}, BELL: {"suggested_replacement": "Naked, the glassfern shook."}}
    harness = Harness(story, "rev_prompt", CLEAN + PRIVATE, recorded=recorded)
    _, run = review(story, harness, Endpoint())
    harness.assert_saw_nothing_private()
    assert len(harness.reviews) == 1 and '"suggested_replacement"' not in harness.reviews[0]
    assert "do not write replacement text" in harness.reviews[0]
    # What is not explicit still gets through, so the checks above looked at the right things
    assert "Short sentences." in harness.reviews[0] and "Quiet." in harness.reviews[0]
    assert "Short sentences." in harness.suggestions[0][1]
    assert BELL not in harness.asked()  # its recorded idea is explicit
    assert by_quote(run, BELL)["suggestion_action"] == "cut"


def test_a_selection_reaches_the_harness_without_its_explicit_paragraphs(story):
    harness = Harness(story, "rev_sel", [GULLS])
    review(story, harness, Endpoint(), scope={"kind": "selection", "selection_text": STORY.split("\n\n", 1)[1]})
    harness.assert_saw_nothing_private()
    assert "[REDACTED" in harness.reviews[0] and GULLS in harness.reviews[0]


def test_the_retry_does_not_quote_explicit_words(story):
    def repeats(quote, prompt, args):  # uses words the explicit paragraph near by has
        return json.dumps({"action": "replace", "passage": GULLS, "revised": "Naked by the glassfern, she stood.",
                           "alternatives": [], "reason": "Echo.", "change": "image", "restates": None})

    harness = Harness(story, "rev_retry", [GULLS], repeats)
    _, run = review(story, harness, Endpoint())
    assert len(harness.suggestions) == 2 and sw.PRIVATE_PROBLEM in harness.suggestions[1][1]
    harness.assert_saw_nothing_private()
    assert by_quote(run, GULLS)["suggestion_error"]


def test_decisions_and_other_findings_with_explicit_words_stay_out(story):
    others = [finding(KETTLE, id="issue_4", title="Kettle glassfern", status="dismissed"),
              finding(BELL, id="issue_2", title="Naked glassfern"),
              finding("Rain fell at noon.", id="issue_5", title="Rain", status="dismissed"),
              finding("Gone by now.", id="issue_6", title="Gone glassfern", status="dismissed"),
              finding("Mara slept badly.", id="issue_3", title="The glassfern, naked")]
    saved_run("rev_dec", [finding(GULLS)] + others, harness_filtered=True)
    threads.append_turn("rev_dec", "issue_2", {"message": "Keep her naked by the glassfern.", "reply": "Agreed.",
                                               "status": "ok"})
    rr.update_issue("rev_dec", "issue_2", {"status": "dismissed", "status_note": "Keep her naked by the glassfern."})
    harness, endpoint = Harness(story, "rev_dec"), Endpoint()
    res = running(story, harness, endpoint, lambda: write_suggestion(story, "rev_dec"))
    assert res.status_code == 200 and harness.asked() == [GULLS] and not endpoint.calls
    assert '"Rain": dismissed' in harness.suggestions[0][1]
    harness.assert_saw_nothing_private()


def test_a_passage_that_turns_explicit_while_it_waits_goes_to_the_endpoint(story):
    chapter = story.st.workspace_dir / FILE

    def edit(quote, *_):
        chapter.write_text(STORY.replace("Nobody came up", "Naked, the glassfern. Nobody came up").replace(
            "Tomas counted", "Naked, the glassfern. Tomas counted"), encoding="utf-8")
        return cut(quote)

    harness, endpoint = Harness(story, "rev_turn", CLEAN, edit), Endpoint()
    with patch.object(sw, "SUGGESTION_WORKERS", 1):
        _, run = review(story, harness, endpoint)
    assert len(harness.asked()) == 1 and len(endpoint.asked()) == 2
    assert all(by_quote(run, q)["suggestion_action"] == "cut" for q in CLEAN)
    harness.assert_saw_nothing_private()


def test_explicit_findings_beyond_the_first_five_wait_to_be_asked_for(story):
    text, quotes = many_paragraphs(7, explicit=True)
    (story.st.workspace_dir / FILE).write_text(f"{text}\n{GULLS} All was still.\n", encoding="utf-8")
    harness, endpoint = Harness(story, "rev_five", quotes + [GULLS]), Endpoint()
    events, run = review(story, harness, endpoint)
    assert len(endpoint.asked()) == se.AUTO_SUGGESTIONS and harness.asked() == [GULLS]
    assert len(of(events, "suggestions")[0]["issue_ids"]) == 6
    left = [i for i in run["issues"] if i["anchors"][0]["exact_quote"] in quotes and not i.get("suggestion_action")]
    assert len(left) == 2 and not any(i.get("suggestion_error") for i in left)
    assert any("Write suggestion on the other 2" in n for n in run["run"]["notes"])
    res = running(story, harness, endpoint, lambda: write_suggestion(story, "rev_five", left[0]["id"]))
    assert res.json()["issue"]["suggestion_action"] == "cut" and len(endpoint.asked()) == 6
    harness.assert_saw_nothing_private()


def test_a_dead_endpoint_does_not_stop_the_harness_and_is_not_hammered(story):
    text, quotes = many_paragraphs(5, explicit=True)
    (story.st.workspace_dir / FILE).write_text(f"{text}\n{GULLS} All was still.\n", encoding="utf-8")
    called = []

    def refuse(quote, prompt):
        called.append(quote)
        raise RuntimeError("Connection refused by the model server")

    _, run = review(story, Harness(story, "rev_dead", quotes + [GULLS]), Endpoint(refuse))
    assert by_quote(run, GULLS)["suggestion_action"] == "cut" and run["run"]["status"] == "complete"
    assert len(set(called)) == sw.GIVE_UP_AFTER
    errors = [i["suggestion_error"] for i in run["issues"] if i.get("suggestion_error")]
    assert len(errors) == 5 and all("Connection refused" in e for e in errors)
    assert any("5 of 5 suggestions from your endpoint" in n and "Connection refused" in n for n in run["run"]["notes"])


def test_a_dead_harness_does_not_stop_the_endpoint(story):
    def refuse(quote, prompt, args):
        raise RuntimeError("usage limit reached")

    harness, endpoint = Harness(story, "rev_hdead", CLEAN + PRIVATE, refuse), Endpoint()
    _, run = review(story, harness, endpoint)
    assert all(by_quote(run, q)["suggestion_action"] == "cut" for q in PRIVATE)
    assert all("usage limit reached" in by_quote(run, q)["suggestion_error"] for q in CLEAN)
    assert sorted(endpoint.asked()) == sorted(PRIVATE)  # nothing the harness failed at is moved over
    assert any("3 of 3 suggestions from the harness" in n for n in run["run"]["notes"])


def test_no_usable_endpoint_leaves_explicit_findings_with_a_reason(story):
    from fastapi import HTTPException
    harness = Harness(story, "rev_noep", [GULLS, WATER])
    body = {"active_file": FILE, "message": "Review", "harness": "claude-code", "session_id": "rev_noep",
            "template_id": "line-edit", "depth": "full", "show": 12, "min_severity": "major"}
    with patch("api.routers.review._run_endpoint_writer", side_effect=HTTPException(400, "No endpoint is set up.")):
        running(story, harness, None, lambda: story.client.post("/api/assist/review", json=body))
    run = rr.get_run("rev_noep")
    assert "No endpoint is set up" in by_quote(run, WATER)["suggestion_error"]
    assert by_quote(run, GULLS)["suggestion_action"] == "cut"
    harness.assert_saw_nothing_private()


def test_stop_ends_both_sides_and_keeps_what_is_finished(story):
    busy = threading.Semaphore(0)

    def harness_reply(quote, *_):
        if quote == GULLS:
            return cut(quote)
        busy.release()
        return None  # until stopped

    release = threading.Event()

    def endpoint_reply(quote, prompt):
        busy.release()
        release.wait(20)
        return cut(quote)

    def stop_soon():
        for _ in range(2):
            assert busy.acquire(timeout=10)
        for _ in range(200):
            if any(i.get("suggestion_action") for i in rr.get_run("rev_stop")["issues"]):
                break
            time.sleep(0.02)
        story.client.post("/api/assist/review/stop/rev_stop")

    harness, endpoint = Harness(story, "rev_stop", CLEAN + PRIVATE, harness_reply), Endpoint(endpoint_reply)
    stopper = threading.Thread(target=stop_soon)
    started = time.monotonic()
    stopper.start()
    _, run = review(story, harness, endpoint)
    took = time.monotonic() - started
    release.set()
    stopper.join(10)
    assert run["run"]["status"] == "stopped" and took < 15  # a silent endpoint is not waited for
    assert by_quote(run, GULLS)["suggestion_action"] == "cut"
    for quote in PRIVATE + CLEAN[1:]:
        left = by_quote(run, quote)
        assert "suggestion_action" not in left and "suggestion_error" not in left
    harness.assert_saw_nothing_private()


def test_opening_an_issue_moves_it_up_on_whichever_side_it_waits(story):
    text, quotes = many_paragraphs(4, explicit=True)
    (story.st.workspace_dir / FILE).write_text(text, encoding="utf-8")
    waiting = []

    def reply(quote, prompt):
        if len(endpoint.asked()) == 1:
            queue = [i["id"] for i in rr.get_run("rev_front")["issues"] if i["anchors"][0]["exact_quote"] != quote]
            waiting.append(queue[-1])
            res = story.client.post(f"/api/assist/review/runs/rev_front/issues/{queue[-1]}/prioritize")
            assert res.json() == {"moved": True}
        return cut(quote)

    endpoint = Endpoint(reply)
    events, _ = review(story, Harness(story, "rev_front", quotes), endpoint)
    assert [e["issue_id"] for e in of(events, "suggestion")][1] == waiting[0]


def test_continue_writes_on_both_sides(story):
    saved_run("rev_cont", status="stopped", harness_filtered=True, show=12)
    harness, endpoint = Harness(story, "rev_cont", CLEAN + PRIVATE), Endpoint()
    res = running(story, harness, endpoint, lambda: story.client.post("/api/assist/review/runs/rev_cont/continue"))
    run = rr.get_run("rev_cont")
    assert sse(res.text)[-1]["status"] == "complete" and run["run"]["status"] == "complete"
    assert sorted(harness.asked()) == sorted(CLEAN) and sorted(endpoint.asked()) == sorted(PRIVATE)
    harness.assert_saw_nothing_private()


def test_a_conversation_that_read_the_raw_chapter_is_not_forked(story):
    saved_run("rev_raw", [finding(GULLS)])  # ran before the endpoint was turned on
    harness = Harness(story, "rev_raw")
    running(story, harness, Endpoint(), lambda: write_suggestion(story, "rev_raw"))
    assert "--resume" not in harness.suggestions[0][0]
    saved_run("rev_seen", [finding(GULLS)], harness_filtered=True)
    harness = Harness(story, "rev_seen")
    running(story, harness, Endpoint(), lambda: write_suggestion(story, "rev_seen"))
    assert "--fork-session" in harness.suggestions[0][0]


def test_without_an_endpoint_nothing_is_filtered_or_routed(story):
    harness, endpoint = Harness(story, "rev_alone", CLEAN + PRIVATE), Endpoint()
    _, run = review(story, harness, endpoint, active=False)
    assert sorted(harness.asked()) == sorted(CLEAN + PRIVATE) and not endpoint.calls
    assert "harness_filtered" not in run["run"]
    assert all(bridge["MARGIN_BRIDGE_TOOLS"] == "native" for _, bridge in harness.configs)
    assert all(sw.FILTERED_BRIDGE_DIRECTIVE not in prompt for _, prompt in harness.suggestions)


# ---------------------------------------------------------------------------
# Write suggestion and Promote
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("quote, writer", [(GULLS, "harness"), (KETTLE, "endpoint"), (WATER, "endpoint")])
def test_write_suggestion_and_promote_choose_by_passage(story, quote, writer):
    for run_id, held, call in (
        ("rev_write", False, lambda: write_suggestion(story, "rev_write")),
        ("rev_promote", True, lambda: story.client.post("/api/assist/review/runs/rev_promote/held/issue_1/promote")),
    ):
        issues = [finding(quote)]
        saved_run(run_id, [] if held else issues, issues if held else [], harness_filtered=True)
        harness, endpoint = Harness(story, run_id), Endpoint()
        assert running(story, harness, endpoint, call).status_code == 200
        assert harness.asked() == ([quote] if writer == "harness" else [])
        assert endpoint.asked() == ([quote] if writer == "endpoint" else [])
        assert rr.get_run(run_id)["issues"][0]["suggestion_action"] == "cut"
        thread = story.st.get_harness_session(threads.thread_session_id(run_id, "issue_1"), "claude-code")
        if writer == "harness":
            harness.assert_saw_nothing_private()
            assert harness.configs[0][1]["MARGIN_BRIDGE_READONLY"] == "1" and thread == "sess-1"
        else:
            assert not harness.seen and thread is None  # nothing for the issue's thread to go on from


def test_no_filtering_bridge_means_the_endpoint_writes(story):
    saved_run("rev_nob", [finding(GULLS)])
    harness, endpoint = Harness(story, "rev_nob"), Endpoint()
    with patch("api.routers.review.create_ephemeral_mcp_config", side_effect=OSError("disk full")):
        res = running(story, harness, endpoint, lambda: write_suggestion(story, "rev_nob"))
    assert res.status_code == 200 and not harness.seen and endpoint.asked() == [GULLS]


@pytest.mark.parametrize("extra", [{"user_guidance": "Shorter."}, {"previous_replacement": "The wall was bare."}])
def test_regenerate_and_refine_stay_on_the_endpoint_with_their_own_prompt(story, extra):
    saved_run("rev_regen", [finding(GULLS)])
    prompts = []

    class Reviser(Endpoint):
        def generate(self, system_prompt, user_prompt, **kwargs):
            prompts.append(user_prompt)
            yield ("chunk", json.dumps({"revised_passage": "The wall was empty."}))

    harness = Harness(story, "rev_regen")
    running(story, harness, Reviser(), lambda: write_suggestion(story, "rev_regen", quote=GULLS, **extra))
    assert prompts and "PARAGRAPH the issue is in" not in prompts[0] and not harness.seen


# ---------------------------------------------------------------------------
# A review on the endpoint alone
# ---------------------------------------------------------------------------

def triage_of(story, count):  # noqa: F811
    text, quotes = many_paragraphs(count)
    (story.st.workspace_dir / FILE).write_text(text, encoding="utf-8")
    return quotes


def endpoint_review(story, run_id, quotes, client, **payload):  # noqa: F811
    from api.services.review_service import number_sentences
    chapter = number_sentences(FILE, (story.st.workspace_dir / FILE).read_text(encoding="utf-8"))
    sid = {q: next(s.sid for s in chapter.sentences if q in chapter.text[s.start:s.end]) for q in quotes}
    client.triage = [f'{sid[q]} | craft | major | "{q}" | flat' for q in quotes]
    res, events = post_review(story, client, template_id="line-edit", show=12, min_severity="major", session_id=run_id,
                              **payload)
    return events, rr.get_run(run_id)


def test_the_first_five_findings_get_one_call_each_and_the_rest_wait(story):
    client = Endpoint()
    events, run = endpoint_review(story, "rev_ep5", triage_of(story, 7), client)
    queue = [i["id"] for i in run["issues"]]
    waiting = of(events, "suggestions")[0]["issue_ids"]
    assert waiting == queue[:5] and len(client.asked()) == 5
    assert [bool(i.get("suggestion_action")) for i in run["issues"]] == [True] * 5 + [False] * 2
    assert any("Write suggestion on the other 2" in n for n in run["run"]["notes"])
    order = [e["status"] for e in events]
    assert order.index("issues") < order.index("suggestions") < order.index("suggestion")
    call = next(c for c in client.calls if c["stage"] == "suggest")
    assert "<paragraph>" in call["user"] and "Door number 3 was shut." in call["user"] and call["reasoning"] == "low"
    for told in ("margin_", "MCP", "open the file", "your own tools"):
        assert told not in call["system"] and told not in call["user"]
    entries = [e for e in story.logs if e["mode"] == "review_suggest"]
    assert len(entries) == 5 and all(e["model_used"] == "fake-model" and e["success"] for e in entries)
    # Opening one of the others starts nothing; Write suggestion does
    assert story.client.post(f"/api/assist/review/runs/rev_ep5/issues/{queue[6]}/prioritize").json() == {"moved": False}
    assert len(client.asked()) == 5
    with patch("api.routers.review.resolve_simple_assist_client", return_value=client):
        res = write_suggestion(story, "rev_ep5", queue[6], harness="none")
    assert res.json()["issue"]["suggestion_action"] == "cut" and len(client.asked()) == 6


@pytest.mark.parametrize("payload", [{"depth": "quick"}, {"template_id": "developmental"}])
def test_quick_and_letter_reviews_write_no_suggestions(story, payload):
    client = Endpoint(triage=['S3 | craft | major | "The gulls wheeled" | flat'])
    _, events = post_review(story, client, **{"template_id": "line-edit", "show": 4, **payload})
    assert not client.asked() and not of(events, "suggestions") and events[-1]["status"] == "complete"


def test_a_rejected_answer_goes_back_once_with_the_reason(story):
    answers = [cut("Words that are not there."), None]

    def reply(quote, prompt):
        return answers.pop(0) or cut(quote)

    client = Endpoint(reply)
    _, run = endpoint_review(story, "rev_again", triage_of(story, 1), client)
    first, second = [c["user"] for c in client.calls if c["stage"] == "suggest"]
    assert "YOUR PREVIOUS ANSWER" not in first and "Words that are not there." in second and "<paragraph>" in second
    assert "word for word" in second and run["issues"][0]["suggestion_action"] == "cut"
    entries = [e for e in story.logs if e["mode"] == "review_suggest"]
    assert len(entries) == 1 and entries[0]["user_prompt"].count("--- RETRY ---") == 1


def test_one_bad_call_leaves_the_others_alone(story):
    quotes = triage_of(story, 3)

    def reply(quote, prompt):
        if quote == quotes[0]:
            raise RuntimeError("The server closed the connection")
        return cut(quote)

    _, run = endpoint_review(story, "rev_one", quotes, Endpoint(reply))
    failed = [i for i in run["issues"] if i.get("suggestion_error")]
    assert len(failed) == 1 and "the model call failed" in failed[0]["suggestion_error"]
    assert sum(1 for i in run["issues"] if i.get("suggestion_action") == "cut") == 2
    assert run["run"]["status"] == "complete"


def test_a_failing_endpoint_is_given_up_and_its_key_is_not_repeated(story):
    def refuse(quote, prompt):
        raise RuntimeError("401 from the server: bad key sk-test-abcdef")

    client = Endpoint(refuse)
    client.api_key = "sk-test-abcdef"
    events, run = endpoint_review(story, "rev_key", triage_of(story, 5), client)
    assert len(set(client.asked())) == sw.GIVE_UP_AFTER
    assert all("401" in i["suggestion_error"] for i in run["issues"])
    assert events[-1]["status"] == "complete" and any("5 of 5" in n for n in run["run"]["notes"])
    saved = "".join(p.read_text(encoding="utf-8") for p in rr.run_dir("rev_key").rglob("*") if p.is_file())
    assert "sk-test-abcdef" not in json.dumps(events) + json.dumps(story.logs, default=str) + saved


def test_a_small_window_gets_the_story_around_the_passage(story):
    story.set_settings(endpoint_settings(window=8192))
    filler = "\n\n".join(f"Paragraph {n} went on about the tide, the nets and the price of rope." * 4 for n in range(400))
    (story.st.workspace_dir / FILE).write_text(f"# Long\n\n{filler}\n\n{GULLS} All was still.\n\n{filler}\n", encoding="utf-8")
    saved_run("rev_small", [finding(GULLS)], harness=None, harness_session_id=None)
    client = Endpoint()
    with patch("api.routers.review.resolve_simple_assist_client", return_value=client):
        res = write_suggestion(story, "rev_small", harness="none")
    assert res.status_code == 200
    call = client.calls[0]
    assert "[…]" in call["user"] and "Paragraph 0 went" in call["user"].split(GULLS)[1]
    assert (len(call["system"]) + len(call["user"])) / 4 + call["max_tokens"] <= 8192


def test_too_long_for_the_context_is_tried_with_less(story):
    tries = []

    def reply(quote, prompt):
        tries.append(len(prompt))
        if len(tries) < 3:  # the stream, then its blocking fallback
            raise RuntimeError("This model's maximum context length is 8192 tokens")
        return cut(quote)

    _, run = endpoint_review(story, "rev_ctx", triage_of(story, 1), Endpoint(reply))
    assert run["issues"][0]["suggestion_action"] == "cut"
    assert any("too long for its context" in n for n in run["run"]["notes"])


def test_calls_take_turns_in_the_endpoint_queue(story):
    saved_run("rev_queue", [finding(GULLS)], harness=None, harness_session_id=None)
    from api.services.endpoint_queue import endpoint_key
    key = endpoint_key(story.st.get_settings())
    held = endpoint_queue.take(key)
    assert endpoint_queue.try_acquire(held)
    client, answers = Endpoint(), []
    with patch("api.routers.review.resolve_simple_assist_client", return_value=client):
        asking = threading.Thread(target=lambda: answers.append(write_suggestion(story, "rev_queue", harness="none")))
        asking.start()
        time.sleep(0.5)
        assert not client.calls
        endpoint_queue.release(held)
        asking.join(20)
    assert answers[0].status_code == 200 and len(client.calls) == 1
    after = endpoint_queue.take(key)
    assert endpoint_queue.try_acquire(after)  # and the slot was given back
    endpoint_queue.release(after)


def test_a_closed_stream_ends_the_endpoint_worker_and_the_run(story):
    from api.routers import review as router
    started, let_go = threading.Event(), threading.Event()

    def slow(quote, prompt):
        started.set()
        let_go.wait(20)
        return cut(quote)

    quotes = triage_of(story, 2)
    client = Endpoint(slow, triage=[f'S2 | craft | major | "{quotes[0]}" | flat'])

    class Request:
        async def is_disconnected(self):
            return started.is_set()

    async def closes():
        payload = router.ReviewRequest(active_file=FILE, message="Review", template_id="line-edit", show=3)
        settings = story.st.get_settings()
        ctx = router._prepare_run(payload, settings, None)
        seen = [json.loads(e["data"]) if isinstance(e, dict) else e
                async for e in router._endpoint_review(ctx, client, settings, Request(), None)]
        return ctx.run_id, seen

    run_id, _ = asyncio.run(closes())
    let_go.set()
    run = rr.get_run(run_id)
    assert started.is_set() and run["run"]["status"] == "stopped"
    assert not any(i.get("suggestion_error") or i.get("suggestion_action") for i in run["issues"])


# ---------------------------------------------------------------------------
# The bridge, and leftovers
# ---------------------------------------------------------------------------

def test_the_full_bridge_refuses_to_write_during_a_suggestion():
    import margin_mcp_server as mcp
    with patch.dict(os.environ, {"MARGIN_BRIDGE_READONLY": "1", "MARGIN_BRIDGE_TOOLS": ""}), \
         patch.object(mcp, "is_mcp_enabled", return_value=True):
        tools = mcp.get_available_tools()
    assert set(tools) == set(mcp.TOOL_REGISTRY)
    for name in mcp.WRITING_BRIDGE_TOOLS + mcp.WRITING_STORY_TOOLS:
        assert json.loads(tools[name][0]())["status"] == "refused", name
    assert tools["margin_get_sanitized_document"][0] is mcp.margin_get_sanitized_document


def test_the_bridge_never_hands_explicit_text_to_a_harness_when_the_endpoint_fails():
    import margin_mcp_server as mcp

    def dead(**_):
        raise RuntimeError("Connection refused")

    asked = []
    with patch.object(mcp, "is_mcp_enabled", return_value=True), patch.object(mcp, "call_llm", dead), \
         patch.object(mcp, "call_harness", side_effect=lambda messages, **_: asked.append(messages) or "ok"):
        with pytest.raises(RuntimeError):
            mcp.call_review_llm([{"role": "user", "content": WATER}], "margin_audit_timeline")
        assert not asked
        assert mcp.call_review_llm([{"role": "user", "content": GULLS}], "margin_audit_timeline") == "ok"


def test_what_the_bridge_says_about_an_issue_has_no_explicit_words():
    import margin_mcp_server as mcp
    issue = {"exact_quote": WATER, "diagnosis": "Naked twice.", "evidence": [{"exact_quote": WATER, "file": FILE}],
             "source_ref": {"file": FILE, "excerpt": WATER}}
    with patch.object(mcp, "is_mcp_enabled", return_value=True):
        shown = json.dumps(mcp._sanitize_issue_for_harness(issue)).lower()
    assert "naked" not in shown and MARKER not in shown


@pytest.mark.parametrize("quote", ["glassfern on the sill", "by the glassfern on the sill"])
def test_harmless_words_from_an_explicit_paragraph_are_not_repeated_to_the_harness(story, quote):
    """The endpoint reads the raw chapter, so its audit can quote the clean half of an explicit paragraph."""
    import margin_mcp_server as mcp
    ws = story.st.workspace_dir
    found = json.dumps({"issues": [
        {"chapter": FILE, "category": "style", "severity": "minor", "exact_quote": quote,
         "diagnosis": "Stock: “by the glassfern on the sill”.", "evidence": [{"file": FILE, "exact_quote": "the glassfern"}],
         "source_ref": {"file": FILE, "excerpt": "the glassfern"}},
        {"chapter": FILE, "category": "style", "severity": "minor", "exact_quote": "said nothing.", "diagnosis": "Flat."},
    ], "summary": "Weakest where she stands by the glassfern on the sill."})
    with patch.object(mcp, "get_workspace_dir", return_value=ws), patch.object(mcp, "is_mcp_enabled", return_value=True), \
         patch.object(mcp, "get_current_session_id", return_value="rev_half"), \
         patch.object(mcp, "call_review_llm", return_value=found):
        audit = mcp.margin_audit_style_and_prose(chapter_file=FILE)
    assert MARKER not in audit.lower()
    ordinary = json.loads(audit)["issues"][1]
    assert ordinary["exact_quote"] == "said nothing." and ordinary["suffix"] == ""  # not the next paragraph's words
    saved = json.loads((ws / "outputs/cache/review_sessions/rev_half_issues.json").read_text(encoding="utf-8"))["issues"]
    assert saved[0]["exact_quote"] == quote  # Margin still gets all of it


def test_a_leftover_copy_of_the_old_compose_prompt_does_no_harm(story, tmp_path):
    import shutil
    from api.services import assist_helpers
    source = Path(assist_helpers.__file__).resolve().parents[2] / "prompts"
    mine = tmp_path / "prompts"
    shutil.copytree(source, mine)
    (mine / "review-compose.md").write_text("My own compose prompt.", encoding="utf-8")
    with patch.dict(os.environ, {"MARGIN_PROMPTS_DIR": str(mine)}):
        client = Endpoint()
        _, run = endpoint_review(story, "rev_left", triage_of(story, 1), client)
    assert run["issues"][0]["suggestion_action"] == "cut"
    assert not any("My own compose prompt." in c["system"] for c in client.calls)


def test_both_suggestion_prompts_agree_on_the_answer():
    harness, endpoint = load_simple_prompt("review-suggest.md"), load_simple_prompt("review-suggest-endpoint.md")
    for word in (*rs.SUGGESTION_ACTIONS, *rs.CHANGES, "restates", "alternatives"):
        assert f"`{word}`" in harness and f"`{word}`" in endpoint, word


def test_during_a_review_the_bridge_only_finds_problems(story):
    import margin_mcp_server as mcp
    from api.services.review_pipeline import init_review_session
    ws = story.st.workspace_dir
    init_review_session(ws, "rev_find", cap=9, show=3)
    asked = []

    def model(messages, **_):
        asked.append(messages)
        return json.dumps({"issues": [{"chapter": FILE, "category": "style", "severity": "minor", "exact_quote": WATER,
                                       "diagnosis": "Naked is said twice."}], "summary": "Naked and plain."})

    with patch.object(mcp, "get_workspace_dir", return_value=ws), patch.object(mcp, "is_mcp_enabled", return_value=True), \
         patch.object(mcp, "get_current_session_id", return_value="rev_find"), \
         patch.object(mcp, "call_review_llm", side_effect=model):
        audit = mcp.margin_audit_style_and_prose(chapter_file=FILE)
        again = mcp.margin_audit_style_and_prose(chapter_file=FILE)  # from its cache
        recorded = mcp.margin_record_review_issues(chapter_file=FILE, issues=[
            {"exact_quote": GULLS, "category": "craft", "severity": "minor", "diagnosis": "Flat.",
             "suggested_replacement": "DELEGATE"},
            {"exact_quote": "[INTIMATE SCENE: the water]", "category": "craft", "severity": "minor", "diagnosis": "Flat."}])
    assert len(asked) == 2  # the audit, and the one quote that had to be looked up
    for messages in asked:
        assert all("suggested_replacement" not in m["content"] and "alternatives" not in m["content"] for m in messages)
    for text in (audit, again, recorded):
        assert MARKER not in text.lower() and "naked" not in text.lower()
    assert "[explicit term] and plain." in audit
    issues = json.loads((ws / "outputs/cache/review_sessions/rev_find_issues.json").read_text(encoding="utf-8"))["issues"]
    assert {i["exact_quote"] for i in issues} == {WATER, GULLS}
    assert not any((i.get("suggested_replacement") or "").strip() for i in issues)
