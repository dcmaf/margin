"""Phase 3b issue threads: storage, briefings, harness Discuss turns (resume, watchdog, write
warning), endpoint turns (budget per tier, rolling summary, context-length retry), the endpoint
queue, shared prompt parts, ad-hoc issues and the routes.

Every harness CLI and model call is faked; chapters and conversations are synthetic.
"""
import asyncio
import json
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.routers import review_threads as router_mod
from api.services import agent_turn
from api.services import review_runs as rr
from api.services import review_threads as threads
from api.services.endpoint_queue import EndpointQueue
from api.services.file_storage import FileStorageService
from api.services.review_service import estimate_tokens
from api.services.review_thread_context import (
    SUMMARY_EVERY,
    build_thread_prompt,
    fit_history,
    parse_summary,
    passage_window,
    summary_plan,
)

PARAGRAPHS = [
    "Mara climbed the lighthouse stairs at dusk. The lamp room smelled of oil and salt.",
    "She knelt on the runner in the hallway and listened to the storm against the glass.",
    "Down in the harbour, the boats knocked together like loose teeth.",
    "By midnight the wind had dropped, and the bell on the point rang once.",
]
CHAPTER = "# Night Watch\n\n" + "\n\n".join(PARAGRAPHS) + "\n"
TARGET = "chapters/01-watch.md"


def make_storage(tmp_path: Path, settings: dict) -> FileStorageService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    st = FileStorageService.__new__(FileStorageService)
    st.base_dir, st.workspace_dir, st.outputs_dir = tmp_path, ws, ws / "outputs"
    st.settings_path = tmp_path / "settings.json"
    st.settings_path.write_text(json.dumps(settings), encoding="utf-8")
    return st


def endpoint_settings(window: int = 32768, thinking: bool = False, **extra) -> dict:
    return {
        "endpoints": {"lm": {"name": "LM", "model": "m", "url": "http://localhost:1", "context_window": window,
                             "is_thinking": thinking}},
        "active_endpoint": "lm", "ignored_ref_files": ["lore/secret.md"], "pinned_ref_files": [],
        "default_harness": "none", **extra,
    }


def issue(iid, **kw):
    base = {"id": iid, "kind": "span", "title": f"Title {iid}", "category": "continuity", "severity": "major",
            "diagnosis": "She would not kneel on the runner; in chapter 3 she sat on the carpet.",
            "anchors": [{"file": TARGET, "prefix": "She ", "exact_quote": "knelt on the runner", "suffix": " in the",
                         "role": "primary"}]}
    base.update(kw)
    return base


class Env:
    def __init__(self, tmp_path: Path, settings: dict, chapter: str = CHAPTER):
        self.st = make_storage(tmp_path, settings)
        ws = self.st.workspace_dir
        for rel, text in {TARGET: chapter, "chapters/CHAPTERS.md": "- 01-watch.md — Night watch.\n"}.items():
            (ws / rel).parent.mkdir(parents=True, exist_ok=True)
            (ws / rel).write_text(text, encoding="utf-8")
        self.logs = []
        self.client = TestClient(app)

    def set_settings(self, settings: dict) -> None:
        self.st.settings_path.write_text(json.dumps(settings), encoding="utf-8")

    def fake_log(self, **kwargs):
        entry = {"id": f"log_{len(self.logs) + 1}", **kwargs}
        self.logs.append(entry)
        return entry

    def make_run(self, run_id="rev_t", issues=None, held=None):
        rr.create_run({"run_id": run_id, "template_id": "line-edit", "template_name": "Line edit",
                       "target": TARGET, "tier": "whole", "status": "complete"})
        rr.save_issues(run_id, issues if issues is not None else [issue("iss_a"), issue("iss_b", title="Heckles")],
                       held or [])
        return run_id


@pytest.fixture
def env(tmp_path):
    e = Env(tmp_path, endpoint_settings())
    patches = [patch(f"{mod}.storage", e.st) for mod in (
        "api.routers.review_threads", "api.services.agent_turn", "api.services.review_threads",
        "api.services.review_runs",
        "api.services.review_changesets",
        "api.routers.assist", "api.services.review_capabilities", "api.services.review_service",
    )]
    patches += [
        patch("api.routers.assist._log_simple_assist", side_effect=e.fake_log),
        patch("api.services.agent_turn.write_shared_session_marker"),
        patch("api.services.agent_turn.clear_shared_session_marker"),
    ]
    for p in patches:
        p.start()
    yield e
    for p in patches:
        p.stop()
    agent_turn.active_turns.clear()


def sse(body: str):
    return [json.loads(line[6:]) for line in body.splitlines() if line.startswith("data: ")]


def of(events, status):
    return [e for e in events if e.get("status") == status]


# ---------------------------------------------------------------------------
# Storage, ids, briefing
# ---------------------------------------------------------------------------

def test_session_ids_are_filename_safe_and_match_run_log_cleanup(env):
    assert threads.thread_session_id("rev_t", "iss_a") == "thr_rev_t__iss_a"
    odd = threads.thread_session_id("rev_t", "iss:a/b")
    assert ":" not in odd and "/" not in odd and odd.startswith("thr_rev_t__iss-a")
    assert threads.thread_session_id("rev_t", "iss:a") != threads.thread_session_id("rev_t", "iss-a")


def test_turns_append_number_and_survive_a_torn_line(env):
    run_id = env.make_run()
    threads.append_turn(run_id, "iss_a", {"message": "one", "reply": "r1"})
    threads.append_turn(run_id, "iss_a", {"message": "two", "reply": "r2", "status": "bogus"})
    path = threads.threads_dir(run_id) / "t-iss_a.jsonl"
    with open(path, "a", encoding="utf-8") as fh:
        fh.write('{"turn": 3, "messa')                       # a crash mid-write
    turns = threads.load_turns(run_id, "iss_a")
    assert [t["turn"] for t in turns] == [1, 2] and turns[1]["status"] == "ok"
    listed = threads.list_threads(run_id)
    assert listed[0]["issue_id"] == "iss_a" and listed[0]["turns"] == 2
    assert listed[0]["session_id"] == "thr_rev_t__iss_a"


def test_harness_briefing_carries_issue_decisions_and_blocked_paths(env):
    run_id = env.make_run()
    rr.update_issue(run_id, "iss_b", {"status": "resolved",
                                      "resolution": {"note": "Heckles now name the team.", "changeset_ids": [],
                                                     "at": "2026-12-07T10:00:00+00:00"}})
    run = rr.get_run(run_id)
    text = threads.harness_briefing(run_id, run, "iss_a")
    assert "ONE issue" in text and '"id": "iss_a"' in text and "knelt on the runner" in text
    assert '"Heckles": resolved, Heckles now name the team.' in text
    assert "lore/secret.md" in text and "{{" not in text
    general = threads.harness_briefing(run_id, run, threads.GENERAL)
    assert "General thread" in general and "[iss_a] Title iss_a" in general and '"id"' not in general


def test_decisions_stay_within_their_cap(env):
    many = [issue(f"iss_{i}", status="resolved",
                  resolution={"note": "x" * 200, "changeset_ids": [], "at": f"2026-12-07T10:{i:02d}:00"})
            for i in range(30)]
    run_id = env.make_run(issues=[issue("iss_a")] + many)
    text = threads.decisions_from_other_threads(run_id, rr.get_run(run_id), "iss_a")
    assert 0 < len(text) <= threads.DECISIONS_MAX_CHARS
    assert text.splitlines()[0].startswith('- "Title iss_29"')         # latest first


def test_shared_parts_are_stored_once_and_reassemble(env):
    run_id = env.make_run()
    logged, parts = threads.logged_prompt(run_id, [("briefing", "BRIEF", True), ("message", "hello", False)])
    logged2, parts2 = threads.logged_prompt(run_id, [("briefing", "BRIEF", True), ("message", "again", False)])
    assert parts[0]["hash"] == parts2[0]["hash"]
    assert len(list((rr.run_dir(run_id) / "telemetry" / "parts").iterdir())) == 1
    rebuilt = logged.replace(threads.part_marker("briefing", parts[0]["hash"]), threads.read_part(run_id, parts[0]["hash"]))
    assert rebuilt == "BRIEF\n\nhello"
    with pytest.raises(ValueError):
        threads.read_part(run_id, "../../settings")


# ---------------------------------------------------------------------------
# Harness turns
# ---------------------------------------------------------------------------

def claude_line(obj):
    return json.dumps(obj) + "\n"


def claude_text(text):
    return claude_line({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}})


def claude_tool(name, inp):
    return claude_line({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": name, "input": inp}]}})


def post_thread(env, fake, *, bridge=False, argv_log=None, **payload):
    captured = argv_log if argv_log is not None else []
    real = router_mod.assist._resolve_harness_argv

    def spy(harness_id, prompt, cwd, **kw):
        captured.append({"prompt": prompt, **kw})
        return real(harness_id, prompt, cwd, **kw)

    body = {"run_id": "rev_t", "issue_id": "iss_a", "message": "That doesn't fit; it is only Wednesday.",
            "harness": "claude-code", **payload}
    with patch("api.services.harness_env.which_harness", return_value="/bin/claude"), \
         patch("api.services.agent_turn.is_endpoint_configured", return_value=bridge), \
         patch("api.routers.assist.run_harness", side_effect=fake), \
         patch("api.routers.review_threads.assist._resolve_harness_argv", side_effect=spy):
        res = env.client.post("/api/assist/review/thread", json=body)
    return res, (sse(res.text) if res.status_code == 200 else [])


def test_discuss_turns_brief_once_then_resume_the_same_harness_session(env):
    env.make_run()

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        assert extra_env["MARGIN_SESSION_ID"] == "thr_rev_t__iss_a"
        await queue.put(("chunk", claude_line({"type": "system", "session_id": "sess-thr-1"})))
        await queue.put(("chunk", claude_text("Put her on the carpet instead.")))
        await queue.put(("done", 0))

    calls = []
    res, events = post_thread(env, fake, argv_log=calls, selected_text="knelt on the runner")
    assert res.status_code == 200, res.text
    assert events[0]["status"] == "thread_start" and events[0]["turn"] == 1
    done = of(events, "thread_done")[0]
    assert done["turn"]["reply"] == "Put her on the carpet instead." and done["turn"]["status"] == "ok"
    assert done["issue"]["status"] == "in_discussion" and done["issue"]["thread_id"] == "thr_rev_t__iss_a"
    first = calls[0]
    assert first["mode"] == "chat" and first["resume_id"] is None
    assert "ONE issue" in first["prompt"] and "MODE: Discuss" in first["prompt"]
    assert "SELECTED TEXT:\nknelt on the runner" in first["prompt"]
    assert env.st.get_harness_session("thr_rev_t__iss_a", "claude-code") == "sess-thr-1"

    res, events = post_thread(env, fake, argv_log=calls, message="Try another version.")
    second = calls[1]
    assert second["resume_id"] == "sess-thr-1" and "ONE issue" not in second["prompt"]
    assert "AUTHOR:\nTry another version." in second["prompt"]
    assert [t["turn"] for t in threads.load_turns("rev_t", "iss_a")] == [1, 2]

    entry = env.logs[0]
    assert entry["mode"] == "review_thread" and entry["run_id"] == "rev_t" and entry["issue_id"] == "iss_a"
    assert entry["stage"] == "thread_turn" and entry["session_id"] == "thr_rev_t__iss_a"
    roles = [p["role"] for p in entry["context_parts"]]
    # Without an endpoint the bridge is still attached, with its search and issue tools only
    assert roles == ["bridge", "briefing", "ruling_offer"] and "[[margin-part:briefing:" in entry["user_prompt"]
    assert "SEARCH & ISSUES" in first["prompt"] and "margin_search" in first["prompt"]
    assert first.get("mcp_config_path"), "the bridge config is passed to the harness"
    assert "FINDING EARLIER DETAILS" in first["prompt"] and 'up_to_chapter="chapters/' in first["prompt"]
    # Later turns carry no briefing part
    assert [p["role"] for p in env.logs[1].get("context_parts") or []] == ["bridge", "ruling_offer"]


def test_a_write_during_discuss_is_reported(env):
    env.make_run()

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        await queue.put(("chunk", claude_tool("Edit", {"file_path": TARGET, "old_string": "a", "new_string": "b"})))
        await queue.put(("chunk", claude_text("Done.")))
        await queue.put(("done", 0))

    _, events = post_thread(env, fake)
    warning = of(events, "write_warning")[0]
    assert TARGET in warning["paths"][0]
    assert of(events, "thread_done")[0]["turn"]["written_paths"]


def test_thread_watchdog_stops_a_looping_turn_and_keeps_the_reply(env):
    env.make_run()
    env.set_settings(endpoint_settings(review_watchdogs={"repeat_tool_limit": 2}))

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        await queue.put(("chunk", claude_text("Looking at the hallway scene.")))
        for _ in range(2000):
            if stop_event.is_set():
                break
            await queue.put(("chunk", claude_tool("Read", {"file_path": TARGET})))
            await asyncio.sleep(0.005)
        await queue.put(("done", 0))

    _, events = post_thread(env, fake)
    dog = of(events, "watchdog")[0]
    assert "Read" in dog["reason"]
    turn = of(events, "thread_done")[0]["turn"]
    assert turn["status"] == "watchdog" and turn["reply"].startswith("Looking at") and "Read" in turn["note"]
    assert env.logs[0]["guard"]["tripped"] is True


def test_thread_wall_clock_defaults_to_five_minutes_and_can_be_set(env):
    assert agent_turn.thread_limits({}, "claude-code").wall_clock_s == 300
    custom = {"review_watchdogs": {"wall_clock_s": 900, "claude-code": {"thread_wall_clock_s": 120}}}
    assert agent_turn.thread_limits(custom, "claude-code").wall_clock_s == 120


def test_a_failed_turn_keeps_the_message_and_reports_the_exit(env):
    env.make_run()

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        await queue.put(("chunk", claude_text("partial")))
        await queue.put(("done", 2))

    _, events = post_thread(env, fake)
    err = of(events, "error")[0]
    assert "exited with code 2" in err["detail"]
    turns = threads.load_turns("rev_t", "iss_a")
    assert turns[-1]["status"] == "failed" and turns[-1]["message"].startswith("That doesn't fit")
    assert "rev_t" not in "".join(agent_turn.active_turns)          # released


def test_route_rejections(env):
    env.make_run()
    post = lambda **kw: env.client.post("/api/assist/review/thread", json={
        "run_id": "rev_t", "issue_id": "iss_a", "message": "Hi", "harness": "claude-code", **kw})
    assert post(message="   ").status_code == 400
    assert post(issue_id="nope").status_code == 404
    assert post(run_id="rev_missing").status_code == 404
    assert post(harness="not-a-harness").status_code == 400
    agent_turn.active_turns["thr_rev_t__iss_a"] = None
    assert post().status_code == 409
    agent_turn.active_turns.clear()
    stop = env.client.post("/api/assist/review/thread/thr_rev_t__iss_a/stop")
    assert stop.json() == {"status": "ok", "running": False}


# ---------------------------------------------------------------------------
# Endpoint turns
# ---------------------------------------------------------------------------

SUMMARY_REPLY = (
    "DECISIONS: Lena sits on the carpet, not the runner\n"
    "REJECTED: 'knelt by the door' (too stagey); 'crouched on the stairs' (wrong floor)\n"
    "CONSTRAINTS: it is only Wednesday"
)


class FakeClient:
    model = "fake-model"
    last_model_used = "fake-model"
    last_thinking_output = ""

    def __init__(self, reply="Try: She sat on the carpet, back to the wall.", error_once=None, finish="stop"):
        self.calls = []
        self.reply = reply
        self.error_once = error_once
        self.finish = finish
        self.last_usage = {}
        self.last_finish_reason = "stop"

    def generate(self, system_prompt, user_prompt, stream=True, temperature=0.1, max_tokens=None,
                 stop_event=None, reasoning=None, **kwargs):
        stage = "summary" if "three labeled fields" in system_prompt else "turn"
        self.calls.append({"stage": stage, "system": system_prompt, "user": user_prompt,
                           "max_tokens": max_tokens, "reasoning": reasoning})
        if self.error_once and stage == "turn":
            raise RuntimeError(self.error_once)
        text = SUMMARY_REPLY if stage == "summary" else self.reply
        self.last_finish_reason = self.finish if stage == "turn" else "stop"
        self.last_usage = {"prompt_tokens": 10, "completion_tokens": 5}
        for i in range(0, len(text), 30):
            yield ("chunk", text[i:i + 30])

    def generate_to_completion(self, **kwargs):
        # stream_model_call falls back to a blocking call when the stream fails before any text;
        # an endpoint that rejected the prompt's length rejects it there too
        if self.error_once:
            err, self.error_once = self.error_once, None
            raise RuntimeError(err)
        raise AssertionError("blocking fallback not expected")


def post_endpoint(env, client, **payload):
    body = {"run_id": "rev_t", "issue_id": "iss_a", "message": "Why does the runner matter?", **payload}
    with patch("api.routers.review_threads.assist.resolve_simple_assist_client", return_value=client):
        res = env.client.post("/api/assist/review/thread", json=body)
    return res, (sse(res.text) if res.status_code == 200 else [])


def test_endpoint_turn_streams_the_reply_with_the_passage_and_logs_its_budget(env):
    env.make_run()
    client = FakeClient()
    res, events = post_endpoint(env, client, selected_text="knelt on the runner")
    assert res.status_code == 200, res.text
    assert "".join(e["chunk"] for e in of(events, "chunk")).startswith("Try: She sat")
    turn = of(events, "thread_done")[0]["turn"]
    assert turn["status"] == "ok" and turn["tier"] == "whole"
    user = client.calls[0]["user"]
    assert "ISSUE:" in user and "PASSAGE (chapters/01-watch.md)" in user and "knelt on the runner" in user
    assert "AUTHOR'S SELECTION:\nknelt on the runner" in user and "AUTHOR:\nWhy does the runner matter?" in user
    entry = env.logs[0]
    assert entry["stage"] == "thread_turn" and entry["tier"] == "whole"
    assert entry["budget"]["window"] == 32768 and entry["budget"]["used"] > 0
    assert {p["role"] for p in entry["context_parts"]} == {"briefing", "passage"}


@pytest.mark.parametrize("window,thinking", [(8192, False), (8192, True), (16384, True), (131072, False)])
def test_endpoint_prompt_fits_every_window(env, window, thinking):
    long = "# Long\n\n" + "\n\n".join(
        f"Paragraph {i}. The tide turned over the stones near pier {i}. Gulls cried above the boats." for i in range(400)
    ) + "\n\nShe knelt on the runner in the hallway.\n"
    (env.st.workspace_dir / TARGET).write_text(long, encoding="utf-8")
    env.set_settings(endpoint_settings(window=window, thinking=thinking))
    env.make_run()
    for n in range(12):
        threads.append_turn("rev_t", "iss_a", {"message": f"Question {n} " + "why " * 60, "reply": "Because " * 120})
    client = FakeClient()
    _, events = post_endpoint(env, client)
    call = client.calls[0]
    used = estimate_tokens(len(call["system"]) + len(call["user"])) + call["max_tokens"]
    assert call["max_tokens"] and used <= window, f"{used} tokens for a {window} window"
    assert "knelt on the runner" in call["user"]
    assert of(events, "thread_done")


def test_rolling_summary_keeps_rejected_versions_for_later_turns(env):
    env.make_run()
    for n in range(SUMMARY_EVERY):
        threads.append_turn("rev_t", "iss_a", {"message": f"Version {n}?", "reply": f"Draft {n}."})
    client = FakeClient()
    post_endpoint(env, client)
    summary = threads.load_summary("rev_t", "iss_a")
    assert summary and "crouched on the stairs" in summary["rejected"] and summary["upto"] >= SUMMARY_EVERY - 1
    summary_call = next(c for c in client.calls if c["stage"] == "summary")
    assert summary_call["reasoning"] == "off" and summary_call["max_tokens"]
    client2 = FakeClient()
    post_endpoint(env, client2, message="One more try.")
    user = client2.calls[0]["user"]
    assert "REJECTED: 'knelt by the door' (too stagey)" in user
    # Summarized turns are not repeated verbatim
    assert "Version 0?" not in user
    assert any(e["stage"] == "thread_summary" for e in env.logs)


def test_context_length_error_retries_one_tier_lower(env):
    env.make_run()
    client = FakeClient(error_once="This model's maximum context length is 4096 tokens")
    _, events = post_endpoint(env, client)
    turn = of(events, "thread_done")[0]["turn"]
    assert turn["tier"] == "windowed" and "context window setting" in turn["note"]
    assert len([c for c in client.calls if c["stage"] == "turn"]) == 2


def test_a_length_cut_reply_is_kept_and_marked(env):
    env.make_run()
    _, events = post_endpoint(env, FakeClient(finish="length"))
    turn = of(events, "thread_done")[0]["turn"]
    assert turn["status"] == "cut_short" and turn["reply"] and "length limit" in turn["note"]


def test_general_thread_lists_open_issues(env):
    env.make_run()
    client = FakeClient(reply="Two issues are still open.")
    _, events = post_endpoint(env, client, issue_id="general", message="What's still open?")
    user = client.calls[0]["user"]
    assert "General thread" in user and "[iss_a] Title iss_a" in user and "[iss_b] Heckles" in user
    assert of(events, "thread_done")[0]["issue"] is None


def test_no_endpoint_is_a_400_before_the_stream(env):
    env.make_run()
    env.set_settings({"ignored_ref_files": [], "pinned_ref_files": []})
    res = env.client.post("/api/assist/review/thread", json={"run_id": "rev_t", "issue_id": "iss_a", "message": "Hi"})
    assert res.status_code == 400


# ---------------------------------------------------------------------------
# Pure context helpers
# ---------------------------------------------------------------------------

def test_passage_window_is_whole_paragraphs_around_the_anchor():
    anchors = issue("x")["anchors"]
    text, (lo, hi) = passage_window(CHAPTER, anchors, TARGET, max_chars=200)
    assert "knelt on the runner" in text and len(text) <= 200 + 12
    # Whole paragraphs only, with markers where the chapter continues
    body = [p for p in text.split("\n\n") if p != "[…]"]
    assert all(p in CHAPTER.split("\n\n") for p in body)
    assert text.startswith("[…]") == (lo > 0) and text.endswith("[…]") == (hi < len(CHAPTER.strip().split("\n\n")) - 1)
    none_text, none_range = passage_window(CHAPTER, [{"exact_quote": "not here"}], TARGET, 500)
    assert none_text == "" and none_range is None


def test_history_keeps_the_newest_turns_that_fit():
    turns = [{"turn": i, "message": f"m{i}", "reply": "r" * 100} for i in range(1, 11)]
    text, dropped = fit_history(turns, 500)
    assert "m10" in text and "m1\n" not in text and dropped > 0


def test_parse_summary_needs_decisions_and_rejected():
    assert parse_summary(SUMMARY_REPLY)["constraints"] == "it is only Wednesday"
    assert parse_summary("**DECISIONS:** a\n**REJECTED:** none")["constraints"] == "none"
    assert parse_summary("Here is a summary of the conversation.") is None


def test_summary_plan_waits_for_enough_turns_or_an_overflow():
    turns = [{"turn": i} for i in range(1, 5)]
    assert summary_plan(turns, None, overflowed=False) is None
    assert summary_plan(turns, None, overflowed=True) == 2
    many = [{"turn": i} for i in range(1, SUMMARY_EVERY + 1)]
    assert summary_plan(many, None, overflowed=False) == SUMMARY_EVERY - 2
    assert summary_plan(many, {"upto": SUMMARY_EVERY - 2}, overflowed=False) is None


def test_minimal_tier_prompt_uses_the_compact_issue_and_a_small_passage():
    tp = build_thread_prompt(
        system="S", tier="minimal", window=6000, thinking=False, meta={"target": TARGET},
        issue=issue("x"), issue_json_full='{"long": "' + "x" * 3000 + '"}', issue_json_compact='{"id":"x"}',
        decisions="", open_issues="", chapter_text=CHAPTER, chapter_file=TARGET, turns=[], summary=None,
        message="Hi", selected_text=None,
    )
    assert '{"id":"x"}' in tp.user and "x" * 100 not in tp.user and len(tp.passage) <= 1500 + 12


# ---------------------------------------------------------------------------
# Endpoint queue
# ---------------------------------------------------------------------------

def test_endpoint_queue_serves_in_order_and_skips_abandoned_tickets():
    q = EndpointQueue()
    a, b, c = q.take("lm"), q.take("lm"), q.take("lm")
    assert q.try_acquire(a) and not q.try_acquire(b)
    assert q.position(b) == 1 and q.position(c) == 2
    q.release(b)                                  # b gave up while waiting
    assert q.position(c) == 1
    q.release(a)
    assert q.try_acquire(c)
    other = q.take("other-endpoint")
    assert q.try_acquire(other)                   # queues are per endpoint
    q.release(c)
    q.release(c)                                  # releasing twice is harmless
    d = q.take("lm")
    assert q.try_acquire(d)


# ---------------------------------------------------------------------------
# Routes: threads, ad-hoc issues, parts, deletion
# ---------------------------------------------------------------------------

def test_thread_routes_and_adhoc_issue(env):
    env.make_run()
    threads.append_turn("rev_t", "iss_a", {"message": "Hi", "reply": "Hello"})
    listed = env.client.get("/api/assist/review/runs/rev_t/threads").json()
    assert listed[0]["issue_id"] == "iss_a" and listed[0]["running"] is False
    got = env.client.get("/api/assist/review/runs/rev_t/threads/iss_a").json()
    assert got["turns"][0]["reply"] == "Hello" and got["summary"] is None
    assert env.client.get("/api/assist/review/runs/rev_t/threads/general").json()["turns"] == []
    assert env.client.get("/api/assist/review/runs/rev_t/threads/nope").status_code == 404

    made = env.client.post("/api/assist/review/runs/rev_t/issues", json={
        "file": TARGET, "prefix": "the ", "exact_quote": "boats knocked together", "suffix": " like",
        "note": "Is this simile too much?"})
    assert made.status_code == 200
    new = made.json()["issue"]
    assert new["kind"] == "passage" and new["origin"] == "author" and new["placement"] == "queue"
    assert new["anchors"][0]["exact_quote"] == "boats knocked together" and new["diagnosis"].startswith("Is this")
    bad = env.client.post("/api/assist/review/runs/rev_t/issues", json={"file": "../x.md", "exact_quote": "a"})
    assert bad.status_code == 400
    assert env.client.post("/api/assist/review/runs/rev_t/issues",
                           json={"file": ".hidden/x.md", "exact_quote": "a"}).status_code == 400


def test_part_route_and_run_deletion_remove_thread_data(env):
    env.make_run()
    _, parts = threads.logged_prompt("rev_t", [("briefing", "BRIEF TEXT", True)])
    digest = parts[0]["hash"]
    assert env.client.get(f"/api/assist/review/runs/rev_t/telemetry/parts/{digest}").json()["text"] == "BRIEF TEXT"
    assert env.client.get("/api/assist/review/runs/rev_t/telemetry/parts/zz").status_code == 400
    threads.append_turn("rev_t", "iss_a", {"message": "Hi", "reply": "Hello"})
    logs = env.st.workspace_dir / "outputs" / "ai_logs"
    logs.mkdir(parents=True, exist_ok=True)
    (logs / "thr_rev_t__iss_a.json").write_text("[]", encoding="utf-8")
    rr.delete_run("rev_t")
    assert not (logs / "thr_rev_t__iss_a.json").exists()
    assert not rr.run_dir("rev_t").exists()


def test_writing_turns_carry_the_fact_check_rule_every_time():
    for mode in ("propose", "apply"):
        sent = threads.turn_message(mode, "Make it six years.", None, [])
        assert "FACT CHECK" in sent and "margin_search" in sent and "name the chapter" in sent
        assert sent.startswith("MODE: ") and sent.endswith("AUTHOR:\nMake it six years.")


def test_discuss_turns_check_facts_only_when_offering_wording():
    sent = threads.turn_message("discuss", "Why six?", None, [])
    assert "FACT CHECK: only if your reply offers wording" in sent
    assert "margin_search" in sent and "name the chapter" in sent
    assert "Do not edit, create or delete files" in sent
    assert sent.startswith("MODE: Discuss") and sent.endswith("AUTHOR:\nWhy six?")
    for mode in ("propose", "apply"):
        assert "only if your reply offers wording" not in threads.turn_message(mode, "Do it.", None, [])


def test_briefing_asks_for_short_search_queries(env):
    env.make_run()
    briefing = threads.harness_briefing("rev_t", threads.review_runs.get_run("rev_t"), "iss_a")
    assert "three to five distinctive words" in briefing
