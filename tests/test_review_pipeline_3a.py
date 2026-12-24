"""Phase 3a review pipeline (wave 2): template-driven endpoint runs on every tier, funnel and held
findings, quick depth, letters, the anti-rumination guards, server-side caps, harness watchdogs,
session capture, promote and continue, telemetry fields and old-style requests.

Every model call and harness CLI is faked. Chapters and transcripts are synthetic.
"""
import asyncio
import json
import re
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.services import review_runs as rr
from api.services.file_storage import FileStorageService
from api.services.review_letter import LetterSection, assemble_letter, parse_letter
from api.services.review_scenes import review_scenes
from api.services.review_service import (
    MEASURE_PHRASE_LIMIT,
    RepetitionDetector,
    ThinkingGuard,
    estimate_tokens,
    parse_triage_lines,
    number_sentences,
)
from api.services.review_watchdog import HarnessWatchdog, WatchdogLimits, watchdog_limits

PARAGRAPH = (
    "The phone rang in the hall. Mara counted the rings and did not move. "
    "The phone rang again, and the phone kept ringing while the rain fell. "
    "She almost smiled at the sound, a breath she didn't know she was holding. "
    "Outside, the gulls wheeled over the harbour wall."
)
CHAPTER = "# The Call\n\n" + "\n\n".join([PARAGRAPH] * 3) + "\n\n* * *\n\nLater, the harbour was quiet. Mara slept.\n"


def long_chapter(paragraphs: int) -> str:
    body = []
    for i in range(paragraphs):
        body.append(f"Paragraph {i} begins quietly. The tide turned over the stones near pier {i}. "
                    f"Gulls cried above the boats while a bell rang somewhere in the town {i}. "
                    f"Nobody answered the door at house {i}, and the lamps stayed dark until morning.")
    return "# Long\n\n" + "\n\n".join(body) + "\n"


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
        "active_endpoint": "lm", "ignored_ref_files": [], "pinned_ref_files": [], "default_harness": "none",
        **extra,
    }


class Env:
    def __init__(self, tmp_path: Path, settings: dict, chapter: str = CHAPTER):
        self.st = make_storage(tmp_path, settings)
        ws = self.st.workspace_dir
        for rel, text in {
            "chapters/CHAPTERS.md": "- 01-call.md — Mara ignores the phone.\n",
            "chapters/01-call.md": chapter,
            "characters/CHARACTERS.md": "- mara.md — Mara, a lighthouse keeper.\n",
            "characters/mara.md": "# Mara\nQuiet.\n",
            "styles/STYLES.md": "",
        }.items():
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


@pytest.fixture
def env(tmp_path):
    e = Env(tmp_path, endpoint_settings())
    patches = [patch(f"{mod}.storage", e.st) for mod in (
        "api.routers.review", "api.services.review_service", "api.services.review_runs", "api.routers.assist",
        "api.services.review_capabilities", "api.routers.review_runs",
        "api.services.review_threads", "api.services.harness_mcp",
    )]
    patches.append(patch("api.routers.review._log_simple_assist", side_effect=e.fake_log))
    for p in patches:
        p.start()
    yield e
    for p in patches:
        p.stop()


# ---------------------------------------------------------------------------
# Fake endpoint
# ---------------------------------------------------------------------------

TRIAGE_LINES = [
    'S2 | ai_patterns | major | "counted the rings" | stock gesture',
    'S4 | ai_patterns | critical | "a breath she didn\'t know she was holding" | cliché',
    'S5 | craft | minor | "the gulls wheeled" | generic image',
    'S7 | craft | major | "did not move" | telling',
    'S9 | ai_patterns | minor | "almost smiled" | hedge',
]

LETTER_TEXT = (
    "## Verdict\nA tight scene that leans on stock phrasing.\n\n"
    "## AI & formula patterns\nThe held-breath cliché carries too much.\n\n"
    "## Craft notes\nThe gulls are wallpaper.\n\n"
    "## Top revisions\n- tri_F2: fix the cliché first\n"
)


class FakeClient:
    """Streams canned replies by stage and records every call's prompt, max_tokens and reasoning."""

    model = "fake-model"
    last_model_used = "fake-model"
    last_thinking_output = ""

    def __init__(self, triage=None, letter=LETTER_TEXT, letter_finish="stop", compose_fn=None):
        self.calls = []
        self.triage = TRIAGE_LINES if triage is None else triage
        self.letter = letter
        self.letter_finish = letter_finish
        self.compose_fn = compose_fn
        self.last_usage = {}
        self.last_finish_reason = "stop"

    def stage_of(self, system_prompt: str, user_prompt: str) -> str:
        if "USER_INSTRUCTION" in user_prompt:
            return "plan"
        if "TARGET_TEXT" in user_prompt:
            return "triage"
        if "SECTIONS (write each once" in user_prompt:
            return "letter"
        return "compose"

    def reply(self, stage: str, user_prompt: str) -> str:
        if stage == "plan":
            return json.dumps({"chapters_needed": ["01-call.md"], "context_needed": [], "reasoning": "Active only."})
        if stage == "triage":
            quota = int(re.search(r"MAX_FINDINGS:\n(\d+)", user_prompt).group(1))
            sids = set(re.findall(r"\[(S\d+)\]", user_prompt.split("TARGET_TEXT", 1)[1]))
            lines = [line for line in self.triage if line.split(" |")[0] in sids]
            return "\n".join(lines[:quota]) + "\nEND"
        if stage == "letter":
            return self.letter
        refs = re.findall(r"^\[(F\d+)\] sentence:", user_prompt, re.MULTILINE)
        if self.compose_fn:
            return self.compose_fn(refs, user_prompt)
        issues = []
        for ref in refs:
            passage = re.search(rf"\[{ref}\] sentence: S\d+\n(?:.*\n)*?passage: (.*)", user_prompt).group(1)
            revised = re.sub(r"⟦[^⟧]*⟧", "something plainer", passage)
            issues.append({"ref": ref, "diagnosis": "Plainer.", "revised_passage": revised})
        return json.dumps({"issues": issues})

    def generate(self, system_prompt, user_prompt, stream=True, temperature=0.1, max_tokens=None,
                 stop_event=None, reasoning=None, **kwargs):
        stage = self.stage_of(system_prompt, user_prompt)
        self.calls.append({"stage": stage, "system": system_prompt, "user": user_prompt,
                           "max_tokens": max_tokens, "reasoning": reasoning})
        text = self.reply(stage, user_prompt)
        self.last_finish_reason = self.letter_finish if stage == "letter" else "stop"
        self.last_usage = {"prompt_tokens": 10, "completion_tokens": 5}
        for i in range(0, len(text), 40):
            yield ("chunk", text[i:i + 40])

    def generate_to_completion(self, **kwargs):  # streaming always works here
        raise AssertionError("blocking fallback not expected")


def sse(body: str):
    return [json.loads(line[6:]) for line in body.splitlines() if line.startswith("data: ")]


def post_review(env: Env, client: FakeClient, **payload):
    body = {"active_file": "chapters/01-call.md", "message": "Review", **payload}
    with patch("api.routers.review.resolve_simple_assist_client", return_value=client):
        res = env.client.post("/api/assist/review", json=body)
    return res, (sse(res.text) if res.status_code == 200 else [])


def of(events, status):
    return [e for e in events if e.get("status") == status]


def assert_calls_fit(client: FakeClient, window: int):
    for call in client.calls:
        assert call["max_tokens"], f"{call['stage']} call without max_tokens"
        used = estimate_tokens(len(call["system"]) + len(call["user"])) + call["max_tokens"]
        assert used <= window, f"{call['stage']} call needs {used} tokens of a {window}-token window"


# ---------------------------------------------------------------------------
# Endpoint pipeline
# ---------------------------------------------------------------------------

def test_line_edit_run_ranks_holds_composes_presented_and_writes_the_letter(env):
    client = FakeClient()
    res, events = post_review(env, client, template_id="line-edit", show=2, session_id="rev_test_one",
                              author_focus="the cliché")
    assert res.status_code == 200
    assert events[0]["status"] == "run" and events[0]["run_id"] == "rev_test_one"
    assert events[0]["tier"] == "whole" and events[0]["template"]["id"] == "line-edit"
    funnel = of(events, "funnel")[0]["funnel"]
    assert funnel["presented"] == 2 and funnel["held"] >= 3 and funnel["found"] >= 5
    issues = [i for e in of(events, "issues") for i in e["issues"]]
    held = [i for e in of(events, "held") for i in e["held"]]
    assert len(issues) == 2 and all(i["placement"] == "queue" and i["run_id"] == "rev_test_one" for i in issues)
    assert all(h["placement"] == "held" for h in held)
    # Only presented findings were composed, once, in one batch
    compose = [c for c in client.calls if c["stage"] == "compose"]
    assert len(compose) == 1 and len(re.findall(r"^\[F\d+\] sentence", compose[0]["user"], re.MULTILINE)) <= 2
    triage = [c for c in client.calls if c["stage"] == "triage"][0]
    assert triage["reasoning"] == "off" and "MAX_FINDINGS:\n4" in triage["user"]
    assert "REVIEW_CRITERIA:" in triage["user"] and "[ai_patterns]" in triage["user"]
    assert "COMPUTED_FACTS" in triage["user"]
    letter = of(events, "letter")[0]["markdown"]
    assert "## Verdict\n\nA tight scene" in letter
    assert "## Word count\n\n" in letter and "words" in letter.split("## Word count")[1]
    # Repetition belongs to the Repetition & tics template, not the line edit
    assert "## Repetition" not in letter
    letter_call = [c for c in client.calls if c["stage"] == "letter"][0]
    assert letter_call["reasoning"] == "off" and "TOP_REVISIONS" in letter_call["user"]
    assert_calls_fit(client, 32768)
    final = events[-1]
    assert final["status"] == "complete" and final["run_id"] == "rev_test_one"
    with patch("api.services.review_runs.storage", env.st):
        run = rr.get_run("rev_test_one")
        tel = rr.get_telemetry("rev_test_one")
    assert run["run"]["status"] == "complete" and run["summary_markdown"].startswith("## Verdict")
    assert len(run["issues"]) == 2 and len(run["held"]) == len(held)
    assert {s["stage"] for s in tel["stages"]} >= {"metrics", "triage", "rank", "compose", "letter"}
    assert tel["funnel"] == funnel


def test_telemetry_entries_carry_run_fields(env):
    post_review(env, FakeClient(), template_id="line-edit", show=2, session_id="rev_tel")
    computed = [e for e in env.logs if e.get("computed")]
    assert {e["stage"] for e in computed} == {"metrics", "rank"}
    assert all(e["run_id"] == "rev_tel" and e["session_id"] == "rev_tel" for e in computed)
    rank = next(e for e in computed if e["stage"] == "rank")
    assert rank["funnel"]["presented"] == 2
    run_entry = next(e for e in env.logs if e["mode"] == "review")
    assert run_entry["run_id"] == "rev_tel" and run_entry["tier"] == "whole"
    assert run_entry["template"]["id"] == "line-edit" and run_entry["funnel"]["presented"] == 2
    assert run_entry["budget"]["window"] == 32768


def test_quick_depth_triages_only_and_presents_findings_without_suggestions(env):
    client = FakeClient()
    _res, events = post_review(env, client, template_id="line-edit", show=3, depth="quick")
    assert not [c for c in client.calls if c["stage"] == "compose"]
    issues = [i for e in of(events, "issues") for i in e["issues"]]
    assert issues and all(not i.get("suggested_replacement") for i in issues)
    assert events[-1]["status"] == "complete"


def test_old_style_request_is_a_freeform_run(env):
    client = FakeClient(triage=['S2 | style | "counted the rings" | stock gesture'])
    res, events = post_review(env, client, max_issues=3, session_id="old-style-1")
    assert res.status_code == 200
    run = of(events, "run")[0]
    assert run["template"]["id"] == "freeform" and run["run_id"] == "old-style-1"
    triage = [c for c in client.calls if c["stage"] == "triage"][0]
    # Freeform keeps today's triage prompt: the request is the goal, no criteria or facts
    assert "AUTHOR_GOAL:\nReview" in triage["user"] and "REVIEW_CRITERIA" not in triage["user"]
    issues = [i for e in of(events, "issues") for i in e["issues"]]
    assert len(issues) == 1 and issues[0]["suggested_replacement"]
    assert not of(events, "letter")
    with patch("api.services.review_runs.storage", env.st):
        assert rr.get_run("old-style-1")["run"]["show"] == 3


def test_chunked_tier_triages_in_parts_that_fit_the_window(env):
    env.set_settings(endpoint_settings(window=8192, thinking=True))
    (env.st.workspace_dir / "chapters/01-call.md").write_text(long_chapter(90), encoding="utf-8")
    client = FakeClient(triage=[])
    _res, events = post_review(env, client, template_id="line-edit", show=4)
    assert of(events, "run")[0]["tier"] == "chunked"
    triage = [c for c in client.calls if c["stage"] == "triage"]
    assert len(triage) > 1
    assert_calls_fit(client, 8192)


def test_windowed_tier_runs_and_fits(env):
    env.set_settings(endpoint_settings(window=8192, thinking=False))
    (env.st.workspace_dir / "chapters/01-call.md").write_text(long_chapter(22), encoding="utf-8")
    client = FakeClient(triage=['S2 | craft | major | "The tide turned over the stones" | flat'])
    _res, events = post_review(env, client, template_id="line-edit", show=2)
    assert of(events, "run")[0]["tier"] in ("windowed", "whole")
    assert events[-1]["status"] == "complete"
    assert_calls_fit(client, 8192)


def test_minimal_tier_refuses_chapter_scope_and_reviews_a_selection(env):
    env.set_settings(endpoint_settings(window=4096))
    res, _ = post_review(env, FakeClient(), template_id="line-edit")
    assert res.status_code == 400 and "selection or a scene" in res.json()["detail"]
    client = FakeClient()
    res, events = post_review(env, client, template_id="line-edit", show=2,
                              scope={"kind": "selection", "selection_text": PARAGRAPH})
    assert res.status_code == 200 and of(events, "run")[0]["tier"] == "minimal"
    assert [c["stage"] for c in client.calls] == ["triage"]
    assert_calls_fit(client, 4096)
    env.set_settings(endpoint_settings(window=1024))
    res, _ = post_review(env, FakeClient(), scope={"kind": "selection", "selection_text": PARAGRAPH})
    assert res.status_code == 400 and "too small" in res.json()["detail"]


def test_scene_scope_reviews_one_scene_with_anchors_in_the_chapter(env):
    client = FakeClient(triage=['S1 | craft | major | "the harbour was quiet" | flat'])
    _res, events = post_review(env, client, template_id="line-edit", show=2, depth="quick",
                               scope={"kind": "scenes", "scene_indexes": [1]})
    triage = [c for c in client.calls if c["stage"] == "triage"][0]
    assert "Later, the harbour was quiet." in triage["user"] and "phone" not in triage["user"].split("TARGET_TEXT")[1]
    issue = [i for e in of(events, "issues") for i in e["issues"] if i["id"].startswith("tri_")][0]
    anchor = issue["anchors"][0]
    assert CHAPTER[anchor["offset"]:anchor["offset"] + len(anchor["exact_quote"])] == anchor["exact_quote"]
    assert anchor["scene"]["index"] == 1


def test_context_length_error_steps_down_one_tier_once(env):
    class TooLong(FakeClient):
        failed = False

        def generate(self, system_prompt, user_prompt, **kwargs):
            if self.stage_of(system_prompt, user_prompt) == "triage" and not self.failed:
                TooLong.failed = True
                raise RuntimeError("This model's maximum context length is 4096 tokens")
            yield from super().generate(system_prompt, user_prompt, **kwargs)

        def generate_to_completion(self, **kwargs):
            # The blocking fallback gets the same answer from the endpoint
            raise RuntimeError("This model's maximum context length is 4096 tokens")

    client = TooLong()
    _res, events = post_review(env, client, template_id="line-edit", show=2)
    final = events[-1]
    assert final["status"] == "complete", final
    assert any("retried as windowed" in n for n in final["notes"])


def test_truncated_letter_keeps_finished_sections(env):
    client = FakeClient(letter="## Verdict\nSolid but stock.\n\n## AI & formula patterns\nThe held breath is", letter_finish="length")
    _res, events = post_review(env, client, template_id="line-edit", show=2)
    letter = of(events, "letter")[0]["markdown"]
    assert "## Verdict\n\nSolid but stock." in letter
    assert "## AI & formula patterns\n\n(not generated)" in letter
    assert "## Craft notes\n\n(not generated)" in letter
    # Margin's own sections never depend on the model
    assert "(not generated)" not in letter.split("## Word count")[1]
    assert "- tri_" in letter.split("## Top revisions")[1] or "- mech_" in letter.split("## Top revisions")[1]


def test_letter_parse_caps_words_and_ignores_a_repeated_heading():
    sections = [LetterSection("verdict", "Verdict", "summary", False, 5),
                LetterSection("craft", "Craft notes", "issues", False, 50)]
    text = "## Verdict\none two three four five six seven\n## Craft notes\nGood.\n## Verdict\nagain"
    parsed = parse_letter(text, sections, truncated=False)
    assert parsed["verdict"] == "one two three four five …"
    assert parsed["craft"] == "Good."
    md = assemble_letter(sections, {}, None, [])
    assert md.count("(not generated)") == 2


# ---------------------------------------------------------------------------
# Rumination guards
# ---------------------------------------------------------------------------

FILLER = "Thinking about the passage and what it needs in this scene. " * 30


def test_detector_trips_on_self_measurement_loops_but_not_one_mention():
    detector = RepetitionDetector(measure_limit=MEASURE_PHRASE_LIMIT)
    loop = FILLER + "\n".join([
        "Draft: She waited by the door.", "That's 6 words, too long, shorten it again.",
        "Let me count again.", "Still 5 words, too long. Let me recount.", "Trim it again.",
        "Still 5 words, let me count the words once more.", "Shorten it further? Let me recount.",
    ])
    tripped, reason = detector.check(loop)
    assert tripped and "Self-measurement" in reason
    once = FILLER + "The chapter is 3,900 words; that's 400 words over the target, which the facts already say."
    assert detector.check(once) == (False, "")


def test_benign_word_count_mentions_do_not_trip_and_compose_never_checks_measures():
    benign = FILLER + "\n".join(["The opening line, it's 12 words, works.", "The reply is about 14 words.",
                                  "Still 15 words in the middle paragraph.", "Now 16 words remain in the close."])
    assert RepetitionDetector(measure_limit=MEASURE_PHRASE_LIMIT).check(benign) == (False, "")
    loop = FILLER + "\n".join(["Let me recount."] * (MEASURE_PHRASE_LIMIT + 2))
    assert RepetitionDetector().check(loop) == (False, "")                    # compose/triage: no measure check
    assert RepetitionDetector(measure_limit=MEASURE_PHRASE_LIMIT).check(loop)[0] is True


def test_detector_trips_on_letter_section_cycling_but_not_one_pass():
    detector = RepetitionDetector(section_headings=["Verdict", "Craft notes"])
    once = "## Verdict\nGood.\n\n## Craft notes\n- One.\n"
    assert detector.check(once) == (False, "")
    cycling = once + "\n## Verdict\nActually, let me restate.\n"
    tripped, reason = detector.check(cycling)
    assert tripped and "Verdict" in reason
    guard = ThinkingGuard(detector, max_chars=100000)
    assert guard.check_output(cycling) and guard.check_output(once) is None
    # A plain sentence mentioning the word is not a heading
    assert detector.check("## Verdict\nThe verdict: craft notes matter.\nVerdict is fine.\n") == (False, "")


def test_letter_guard_cuts_a_cycling_letter(env):
    cycling = "## Verdict\nFine.\n\n## AI & formula patterns\nSome.\n\n## Verdict\nFine again.\n\n## Craft notes\nMore."
    _res, events = post_review(env, FakeClient(letter=cycling), template_id="line-edit", show=2)
    letter = of(events, "letter")[0]["markdown"]
    assert letter.count("## Verdict") == 1 and "Fine again" not in letter


def test_triage_lines_accept_an_optional_severity():
    chapter = number_sentences("c.md", "She ran. He hid behind the old door.")
    found = parse_triage_lines('S2 | craft | major | "the old door" | vague\nS1 | style | "She ran" | flat', chapter)
    assert [(f.sid, f.severity, f.quote) for f in found] == [("S2", "major", "the old door"), ("S1", "minor", "She ran")]


# ---------------------------------------------------------------------------
# Server-side caps and the summary tool (MCP bridge)
# ---------------------------------------------------------------------------

@pytest.fixture
def mcp(tmp_path):
    import margin_mcp_server as m
    from api.services.review_pipeline import init_review_session
    ws = tmp_path / "mcpws"
    (ws / "chapters").mkdir(parents=True)
    (ws / "chapters" / "01.md").write_text("Alpha ran home. Beta sat still. Gamma sang loudly.", encoding="utf-8")
    init_review_session(ws, "rev_cap", cap=2, show=1)
    with patch.object(m, "get_workspace_dir", return_value=ws), \
         patch.object(m, "get_current_session_id", return_value="rev_cap"), \
         patch.object(m, "call_review_llm", side_effect=AssertionError("no delegation expected")):
        yield m, ws


def finding(quote):
    return {"category": "ai_patterns", "severity": "critical", "exact_quote": quote, "diagnosis": "Flat."}


def test_record_review_issues_enforces_the_found_cap(mcp):
    m, ws = mcp
    first = json.loads(m.margin_record_review_issues(chapter_file="chapters/01.md", issues=[
        finding("Alpha ran home."), finding("Beta sat still."), finding("Gamma sang loudly.")]))
    assert first["status"] == "cap_reached" and first["recorded"] == 2 and first["refused_count"] == 1
    assert first["instruction"] == "Stop recording; finish with your summary."
    again = json.loads(m.margin_record_review_issues(chapter_file="chapters/01.md", issues=[finding("Gamma sang loudly.")]))
    assert again == {"status": "cap_reached", "recorded": 2, "instruction": "Stop recording; finish with your summary."}
    saved = json.loads((ws / "outputs/cache/review_sessions/rev_cap_issues.json").read_text(encoding="utf-8"))
    assert len(saved["issues"]) == 2 and saved["cap"] == 2
    # Replacement optional, template categories and critical severity kept
    assert saved["issues"][0]["category"] == "ai_patterns" and saved["issues"][0]["severity"] == "critical"
    assert saved["issues"][0]["suggested_replacement"] == ""


def test_record_review_summary_limits_words_and_writes_the_run_letter(mcp):
    m, ws = mcp
    (ws / "outputs/reviews/rev_cap").mkdir(parents=True)
    (ws / "outputs/reviews/rev_cap/run.json").write_text("{}", encoding="utf-8")
    too_long = json.loads(m.margin_record_review_summary(markdown="word " * 1501))
    assert too_long["status"] == "rejected" and too_long["instruction"].startswith("Too long")
    ok = json.loads(m.margin_record_review_summary(markdown="## Verdict\nGood."))
    assert ok["status"] == "recorded"
    assert (ws / "outputs/reviews/rev_cap/summary.md").read_text(encoding="utf-8").startswith("## Verdict")
    assert (ws / "outputs/cache/review_sessions/rev_cap_summary.md").exists()
    assert "margin_record_review_summary" in m.TOOL_REGISTRY and "margin_record_review_summary" in m.TOOL_SCHEMAS


# ---------------------------------------------------------------------------
# Harness runs: watchdogs, session capture, results
# ---------------------------------------------------------------------------

def claude_text(text):
    return json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}) + "\n"


def claude_tool(name, inp):
    return json.dumps({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": name, "input": inp}]}}) + "\n"


def harness_env(env: Env, watchdogs: dict, bridge: bool = False):
    env.set_settings(endpoint_settings(review_watchdogs=watchdogs))
    return [patch("api.services.harness_env.which_harness", return_value="/bin/claude"),
            patch("api.routers.review.is_endpoint_configured", return_value=bridge)]


def run_harness_review(env: Env, fake, watchdogs=None, bridge: bool = False, **payload):
    patches = harness_env(env, watchdogs or {}, bridge)
    patches.append(patch("api.routers.review.run_harness", side_effect=fake))
    for p in patches:
        p.start()
    try:
        body = {"active_file": "chapters/01-call.md", "message": "Review", "harness": "claude-code", **payload}
        res = env.client.post("/api/assist/review", json=body)
    finally:
        for p in patches:
            p.stop()
    return sse(res.text)


async def until_stopped(stop_event, queue, every=0.01, emit=None):
    for _ in range(2000):
        if stop_event.is_set():
            break
        if emit:
            await queue.put(("chunk", emit()))
        await asyncio.sleep(every)
    await queue.put(("done", 0))


def record_issue(env: Env, run_id: str, quote: str):
    path = env.st.workspace_dir / "outputs/cache/review_sessions" / f"{run_id}_issues.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["issues"].append({"chapter": "chapters/01-call.md", "category": "craft", "severity": "major",
                           "exact_quote": quote, "diagnosis": "Flat.", "suggested_replacement": ""})
    path.write_text(json.dumps(data), encoding="utf-8")


def test_watchdog_stops_a_harness_looping_on_one_tool(env):
    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        await queue.put(("chunk", json.dumps({"type": "system", "session_id": "sess-123"}) + "\n"))
        record_issue(env, extra_env["MARGIN_SESSION_ID"], "the gulls wheeled over the harbour wall")
        await until_stopped(stop_event, queue, emit=lambda: claude_tool("Read", {"file_path": "chapters/01-call.md"}))

    events = run_harness_review(env, fake, {"repeat_tool_limit": 3}, session_id="rev_loop", template_id="line-edit",
                                depth="quick")
    dog = of(events, "watchdog")[0]
    assert "Read" in dog["reason"] and "more than 3 times" in dog["reason"] and dog["recorded"] == 1
    final = events[-1]
    assert final["status"] == "complete" and final["run_id"] == "rev_loop" and final["harness_session_id"] == "sess-123"
    issues = [i for e in of(events, "issues") for i in e["issues"]]
    assert any("gulls wheeled" in i["exact_quote"] for i in issues)
    with patch("api.services.review_runs.storage", env.st):
        meta = rr.get_run("rev_loop")["run"]
        tel = rr.get_telemetry("rev_loop")
    assert meta["status"] == "stopped" and meta["harness_session_id"] == "sess-123"
    assert any("watchdog" in n for n in meta["notes"])
    harness_stage = next(s for s in tel["stages"] if s["stage"] == "harness")
    assert harness_stage["guard_trips"] and harness_stage["guard_trips"][0]["salvaged"] is True
    entry = next(e for e in env.logs if e["mode"] == "review_harness")
    assert entry["guard"]["tripped"] and entry["guard"]["source"] == "harness_watchdog"


def test_watchdog_stops_a_silent_harness(env):
    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        await until_stopped(stop_event, queue)

    events = run_harness_review(env, fake, {"no_progress_s": 0.2})
    assert "no progress" in of(events, "watchdog")[0]["reason"]
    assert events[-1]["status"] == "complete"


def test_watchdog_text_limit_applies_whenever_the_recording_bridge_is_attached(env):
    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        for _ in range(40):  # ~12k characters of JSON-fence style output, no recording tools
            await queue.put(("chunk", claude_text("A very long letter paragraph. " * 10)))
            await asyncio.sleep(0.005)
        await queue.put(("done", 0))

    # The bridge (and its recording tools) is attached with or without an endpoint
    for endpoint in (True, False):
        events = run_harness_review(env, fake, {"output_chars": 2000}, bridge=endpoint)
        assert "without recording a finding" in of(events, "watchdog")[0]["reason"]
    # Only when the bridge can't be attached is there no recording tool to expect
    with patch("api.routers.review.create_ephemeral_mcp_config", side_effect=OSError("disk full")):
        events = run_harness_review(env, fake, {"output_chars": 2000}, bridge=False)
    assert not of(events, "watchdog") and events[-1]["status"] == "complete"


def test_watchdog_enforces_the_wall_clock(env):
    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        await until_stopped(stop_event, queue, every=0.02, emit=lambda: claude_text("."))

    events = run_harness_review(env, fake, {"wall_clock_s": 0.3, "output_chars": 10 ** 9})
    assert "run time limit" in of(events, "watchdog")[0]["reason"]


def test_watchdog_unit_limits_and_settings():
    now = [0.0]
    dog = HarnessWatchdog(WatchdogLimits(wall_clock_s=10, no_progress_s=5, repeat_tool_limit=2, output_chars=50),
                          clock=lambda: now[0])
    dog.on_tool({"tool": "Read", "detail": "a", "state": "running"})
    dog.on_tool({"tool": "Read", "detail": "a", "state": "done"})
    dog.on_tool({"tool": "Read", "detail": "b"})
    assert dog.check() is None
    now[0] = 4.0
    dog.on_output("x" * 10)
    assert dog.check() is None
    now[0] = 9.5
    assert "no progress" in dog.check()
    limits = watchdog_limits({"review_watchdogs": {"wall_clock_s": 60, "claude-code": {"repeat_tool_limit": 5}}}, "claude-code")
    assert limits.wall_clock_s == 60 and limits.repeat_tool_limit == 5 and limits.no_progress_s == 240


def test_harness_letter_comes_from_the_summary_with_margin_sections(env):
    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        sid = extra_env["MARGIN_SESSION_ID"]
        folder = env.st.workspace_dir / "outputs/cache/review_sessions"
        (folder / f"{sid}_summary.md").write_text("## Verdict\nStrong.\n\n## Word count\nAbout a thousand.\n", encoding="utf-8")
        record_issue(env, sid, "a breath she didn't know she was holding")
        session = json.loads((folder / f"{sid}_issues.json").read_text(encoding="utf-8"))
        assert session["cap"] == 4 and session["replacement_optional"] is True
        prompt = argv.stdin_data.decode("utf-8")
        assert "USER REVIEW REQUEST:" in prompt and "SHOW: 2 issues" in prompt and "COMPUTED FACTS" in prompt
        await queue.put(("done", 0))

    events = run_harness_review(env, fake, template_id="line-edit", show=2, depth="quick")
    letter = of(events, "letter")[0]["markdown"]
    assert "Strong." in letter and "About a thousand" not in letter
    assert re.search(r"## Word count\n\n\d+ words", letter)


# ---------------------------------------------------------------------------
# Promote and Continue
# ---------------------------------------------------------------------------

def test_promote_writes_a_suggestion_and_moves_the_finding_to_the_queue(env):
    _res, events = post_review(env, FakeClient(), template_id="line-edit", show=1, session_id="rev_promote")
    held = [h for e in of(events, "held") for h in e["held"] if h["id"].startswith("tri_")]
    target = held[0]
    client = FakeClient()
    with patch("api.routers.review.resolve_simple_assist_client", return_value=client):
        res = env.client.post(f"/api/assist/review/runs/rev_promote/held/{target['id']}/promote")
    promoted = sse(res.text)
    issue = of(promoted, "issues")[0]["issues"][0]
    assert issue["id"] == target["id"] and issue["placement"] == "queue" and issue["suggested_replacement"]
    assert promoted[-1]["status"] == "complete" and promoted[-1]["written"] is True
    assert [c["stage"] for c in client.calls] == ["compose"] and client.calls[0]["max_tokens"]
    with patch("api.services.review_runs.storage", env.st):
        run = rr.get_run("rev_promote")
    assert target["id"] in {i["id"] for i in run["issues"]} and target["id"] not in {i["id"] for i in run["held"]}
    assert env.client.post("/api/assist/review/runs/rev_promote/held/nope/promote").status_code == 404


def promote_first_held(env, run_id, client):
    with patch("api.services.review_runs.storage", env.st):
        target = rr.get_run(run_id)["held"][0]
    with patch("api.routers.review.resolve_simple_assist_client", return_value=client):
        res = env.client.post(f"/api/assist/review/runs/{run_id}/held/{target['id']}/promote")
    with patch("api.services.review_runs.storage", env.st):
        run = rr.get_run(run_id)
    assert target["id"] in {i["id"] for i in run["issues"]} and target["id"] not in {i["id"] for i in run["held"]}
    return sse(res.text)[-1]


def test_promote_in_a_letter_template_moves_the_finding_without_a_suggestion_or_a_warning(env):
    post_review(env, FakeClient(), template_id="developmental", show=1, min_severity="minor", session_id="rev_letter")
    client = FakeClient()
    last = promote_first_held(env, "rev_letter", client)
    assert last["status"] == "complete" and last["written"] is False and last["note"] is None
    assert client.calls == []


def test_promote_says_so_when_the_model_writes_no_suggestion(env):
    post_review(env, FakeClient(), template_id="line-edit", show=1, session_id="rev_blank")
    last = promote_first_held(env, "rev_blank", FakeClient(compose_fn=lambda *a, **k: '{"issues": []}'))
    assert last["written"] is False and "did not return a usable one" in last["note"]


def test_promote_reports_a_failed_model_call_as_a_failed_call(env):
    post_review(env, FakeClient(), template_id="line-edit", show=1, session_id="rev_down")

    def refuse(*_a, **_k):
        raise RuntimeError("Connection refused by the model server")

    client = FakeClient(compose_fn=refuse)
    client.generate_to_completion = refuse  # the blocking fallback reaches the same dead server
    last = promote_first_held(env, "rev_down", client)
    assert last["written"] is False and "Connection refused by the model server" in last["note"]
    assert "usable" not in last["note"]


def test_promote_says_the_quote_is_gone_and_calls_no_model(env):
    post_review(env, FakeClient(), template_id="line-edit", show=1, session_id="rev_moved")
    client = FakeClient()
    with patch("api.routers.review.locate_refine_target", return_value=None):
        last = promote_first_held(env, "rev_moved", client)
    assert last["written"] is False and "no longer in the chapter" in last["note"]
    assert client.calls == []


def test_promote_reports_a_harness_error(env):
    with patch("api.services.review_runs.storage", env.st):
        rr.create_run({"run_id": "rev_hfail", "template_id": "line-edit", "target": "chapters/01-call.md",
                       "tier": "agent", "harness": "claude-code", "show": 3, "status": "complete", "depth": "full"})
        rr.save_issues("rev_hfail", [], [{"id": "issue_1", "kind": "span", "severity": "minor", "anchors": [
            {"file": "chapters/01-call.md", "prefix": "", "exact_quote": "Mara slept.", "suffix": "",
             "role": "primary"}]}])
    patches = harness_env(env, {}) + [
        patch("api.routers.review._run_harness_call", side_effect=RuntimeError("Harness is not logged in"))]
    for p in patches:
        p.start()
    try:
        last = promote_first_held(env, "rev_hfail", FakeClient())
    finally:
        for p in patches:
            p.stop()
    assert last["written"] is False and "Harness is not logged in" in last["note"]


def test_continue_resumes_the_stored_session_and_merges_new_findings(env):
    with patch("api.services.review_runs.storage", env.st):
        rr.create_run({"run_id": "rev_cont", "template_id": "line-edit", "target": "chapters/01-call.md",
                       "tier": "agent", "harness": "claude-code", "harness_session_id": "sess-9", "show": 3,
                       "status": "stopped", "depth": "quick"})
        rr.save_issues("rev_cont", [{"id": "issue_1", "kind": "span", "severity": "major", "anchors": [
            {"file": "chapters/01-call.md", "prefix": "", "exact_quote": "Mara slept.", "suffix": "", "role": "primary"}]}], [])
    seen = {}

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        seen["argv"] = list(argv)
        seen["prompt"] = argv.stdin_data.decode("utf-8")
        record_issue(env, "rev_cont", "Mara counted the rings")
        await queue.put(("done", 0))

    patches = harness_env(env, {}) + [patch("api.routers.review.run_harness", side_effect=fake)]
    for p in patches:
        p.start()
    try:
        res = env.client.post("/api/assist/review/runs/rev_cont/continue")
    finally:
        for p in patches:
            p.stop()
    events = sse(res.text)
    assert "--resume" in seen["argv"] and "sess-9" in seen["argv"] and seen["prompt"] == "Finish recording, then stop."
    new = [i for e in of(events, "issues") for i in e["issues"]]
    assert len(new) == 1 and new[0]["id"].startswith("cont_") and "counted the rings" in new[0]["exact_quote"]
    assert events[-1]["status"] == "complete" and events[-1]["run_id"] == "rev_cont"
    with patch("api.services.review_runs.storage", env.st):
        run = rr.get_run("rev_cont")
    assert len(run["issues"]) == 2 and run["run"]["status"] == "complete"


def test_continue_needs_a_harness_session(env):
    with patch("api.services.review_runs.storage", env.st):
        rr.create_run({"run_id": "rev_nosess", "target": "chapters/01-call.md"})
    assert env.client.post("/api/assist/review/runs/rev_nosess/continue").status_code == 400
    assert env.client.post("/api/assist/review/runs/missing_run/continue").status_code == 404


def test_stop_endpoint_reaches_a_run_by_either_id(env):
    from api.routers.review import _register_stop, _unregister_stop, _active_stop_events
    import threading
    evt = threading.Event()
    keys = _register_stop(evt, "rev_x", "client-session")
    env.client.post("/api/assist/review/stop/client-session")
    assert evt.is_set() and _active_stop_events["rev_x"] is evt
    _unregister_stop(keys, evt)
    assert "rev_x" not in _active_stop_events and "client-session" not in _active_stop_events


# ---------------------------------------------------------------------------
# Scenes
# ---------------------------------------------------------------------------

def test_review_scenes_split_at_headings_and_breaks_without_windowing():
    big = "\n\n".join(["Line of a very long scene that keeps going on and on." * 10] * 20)
    text = f"# One\n\nFirst scene.\n\n* * *\n\nSecond scene.\n\n## Two\n\n{big}\n"
    scenes = review_scenes(text)
    assert [s["index"] for s in scenes] == [0, 1, 2]
    assert scenes[0]["heading"] == "One" and scenes[1]["heading"] == "One" and scenes[2]["heading"] == "Two"
    assert scenes[0]["start_line"] == 3 and scenes[0]["end_line"] == 3
    assert set(scenes[0]) == {"index", "heading", "start_line", "end_line"}


def test_scenes_endpoint(env):
    res = env.client.get("/api/assist/review/scenes", params={"file": "chapters/01-call.md"})
    assert res.status_code == 200
    scenes = res.json()["scenes"]
    assert [s["index"] for s in scenes] == [0, 1] and scenes[0]["heading"] == "The Call"
    assert env.client.get("/api/assist/review/scenes", params={"file": "chapters/none.md"}).status_code == 404
    assert env.client.get("/api/assist/review/scenes", params={"file": "../x.md"}).status_code == 403


def test_full_depth_harness_writes_each_suggestion_in_a_fork_of_the_review(env):
    calls = []

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        args = list(argv)
        calls.append(args)
        if "--fork-session" in args:
            prompt = argv.stdin_data.decode("utf-8")
            assert "MODE: Suggest" in prompt and "\ncounted the rings\n" in prompt
            reply = {"action": "replace", "passage": "Mara counted the rings and did not move.",
                     "revised": "Mara listened to the rings and did not move.", "alternatives": [],
                     "reason": "Plainer.", "change": "stock_phrase", "restates": None}
            await queue.put(("chunk", claude_text(json.dumps(reply))))
        else:
            await queue.put(("chunk", json.dumps({"type": "system", "session_id": "sess-full"}) + "\n"))
            record_issue(env, extra_env["MARGIN_SESSION_ID"], "counted the rings")
        await queue.put(("done", 0))

    events = run_harness_review(env, fake, template_id="line-edit", show=2, depth="full")
    assert len(calls) == 2 and calls[1][calls[1].index("--resume") + 1] == "sess-full"
    shown = [i for e in of(events, "issues") for i in e["issues"]]
    assert shown and not any(i.get("suggested_replacement") for i in shown)  # shown before any is written
    written = [e["issue"] for e in of(events, "suggestion")]
    assert len(written) == 1 and written[0]["exact_quote"] == "counted"
    assert written[0]["suggestion_action"] == "replace" and written[0]["suggestion_reason"] == "Plainer."
    assert events[-1]["status"] == "complete"


def test_bridge_harness_writes_suggestions_on_the_endpoint(env):
    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        record_issue(env, extra_env["MARGIN_SESSION_ID"], "counted the rings")
        await queue.put(("done", 0))

    client = FakeClient()
    patches = harness_env(env, {}) + [
        patch("api.routers.review.run_harness", side_effect=fake),
        patch("api.routers.review.is_endpoint_configured", return_value=True),
        patch("api.routers.review.create_ephemeral_mcp_config", return_value=None),
        patch("api.routers.review.resolve_simple_assist_client", return_value=client),
    ]
    for p in patches:
        p.start()
    try:
        res = env.client.post("/api/assist/review", json={
            "active_file": "chapters/01-call.md", "harness": "claude-code", "template_id": "line-edit", "show": 2})
    finally:
        for p in patches:
            p.stop()
    events = sse(res.text)
    assert [c["stage"] for c in client.calls] == ["compose"] and client.calls[0]["max_tokens"]
    issues = [i for e in of(events, "issues") for i in e["issues"]]
    assert any(i.get("suggested_replacement") for i in issues)


# ---------------------------------------------------------------------------
# Review fixes: salvage, dedupe, validation before the stream, stop status, safe errors
# ---------------------------------------------------------------------------

def test_computed_entries_are_labelled_and_can_be_left_out_of_the_log_list(env):
    post_review(env, FakeClient(), template_id="line-edit", show=2, session_id="rev_lbl")
    computed = [e for e in env.logs if e.get("computed")]
    assert computed and all(e["instruction"].startswith("[Computed]") and e["mode"] == "review_computed" for e in computed)
    from api.routers import assist
    entries = [{"id": "a", "computed": True}, {"id": "b"}]
    with patch.object(assist.storage, "get_simple_ai_logs", return_value=entries, create=True):
        assert [e["id"] for e in assist.get_simple_logs(include_computed=False)] == ["b"]
        assert len(assist.get_simple_logs()) == 2


def test_harness_exit_with_recorded_findings_is_salvaged_as_stopped(env):
    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        await queue.put(("chunk", json.dumps({"type": "system", "session_id": "sess-7"}) + "\n"))
        record_issue(env, extra_env["MARGIN_SESSION_ID"], "the gulls wheeled over the harbour wall")
        await queue.put(("done", 1))

    events = run_harness_review(env, fake, session_id="rev_exit", template_id="line-edit", depth="quick")
    issues = [i for e in of(events, "issues") for i in e["issues"]]
    assert any("gulls wheeled" in i["exact_quote"] for i in issues)
    assert events[-1]["status"] == "complete" and events[-1]["partial"] is True
    with patch("api.services.review_runs.storage", env.st):
        run = rr.get_run("rev_exit")
    assert run["run"]["status"] == "stopped" and run["run"]["harness_session_id"] == "sess-7"
    assert any("Continue resumes" in n for n in run["run"]["notes"]) and len(run["issues"]) >= 1


def test_harness_exit_without_findings_fails_with_a_path_free_message(env):
    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        await queue.put(("chunk", "Traceback: cannot open /home/someone/secret/dir/file.py and C:\\Users\\me\\x.txt\n"))
        await queue.put(("done", 2))

    events = run_harness_review(env, fake, session_id="rev_fail", template_id="line-edit", depth="quick")
    err = events[-1]
    assert err["status"] == "error" and "/home/someone" not in err["detail"] and "C:\\Users" not in err["detail"]
    with patch("api.services.review_runs.storage", env.st):
        meta = rr.get_run("rev_fail")["run"]
    assert meta["status"] == "failed" and "/home/someone" not in " ".join(meta["notes"])


def test_user_stop_marks_a_harness_run_stopped(env):
    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        stop_event.set()
        await queue.put(("done", 0))

    events = run_harness_review(env, fake, session_id="rev_userstop", template_id="line-edit", depth="quick")
    assert events[-1]["status"] == "complete"
    with patch("api.services.review_runs.storage", env.st):
        assert rr.get_run("rev_userstop")["run"]["status"] == "stopped"


def test_safe_error_scrubs_absolute_paths_and_hides_os_errors():
    from api.services.error_text import safe_error
    assert "/var/data" not in safe_error(RuntimeError("failed at /var/data/ws/outputs/x.json: boom"), log=False)
    assert "Users" not in safe_error(RuntimeError(r"bad C:\Users\me\ws\a.md"), log=False)
    assert safe_error(PermissionError("/secret/path"), log=False) == "A file operation failed."
    assert safe_error(ValueError("short and sweet"), log=False) == "short and sweet"
    assert len(safe_error(ValueError("x " * 1000), log=False)) <= 300


def test_continue_dedupes_on_the_original_quote_after_the_span_was_rewritten():
    from api.routers.review import _new_findings
    from api.services.review_pipeline import merge_composed
    original = {"id": "tri_F1", "kind": "span", "anchors": [{"file": "chapters/01-call.md", "exact_quote": "almost smiled"}]}
    built = {"chapter": "chapters/01-call.md", "prefix": "She ", "exact_quote": "She smiled a little at the sound",
             "suffix": ".", "suggested_replacement": "She smiled."}
    presented = merge_composed(original, built)
    assert presented["source_quote"] == "almost smiled" and presented["exact_quote"] != "almost smiled"
    rediscovered = {"id": "issue_1", "anchors": [{"file": "chapters/01-call.md", "exact_quote": "almost smiled"}]}
    brand_new = {"id": "issue_2", "anchors": [{"file": "chapters/01-call.md", "exact_quote": "did not move"}]}
    run = {"issues": [presented], "held": []}
    fresh = _new_findings(run, [rediscovered, brand_new])
    assert [f["anchors"][0]["exact_quote"] for f in fresh] == ["did not move"]


def test_continue_merges_funnel_counts_and_uses_the_stored_override(env):
    from api.routers.review import _merge_funnels, _request_from_run
    assert _merge_funnels({"found": 5, "presented": 3, "held": 2}, {"found": 2, "presented": 1, "held": 1}) == \
        {"found": 7, "presented": 4, "held": 3}
    assert _merge_funnels(None, {"found": 1}) == {"found": 1} and _merge_funnels({"found": 1}, None) == {"found": 1}
    _res, events = post_review(env, FakeClient(), template_id="line-edit", show=1, session_id="rev_ovr",
                               prompt_override="Review only dialogue.", focus_sections=["craft"])
    assert events[-1]["status"] == "complete"
    with patch("api.services.review_runs.storage", env.st):
        meta = rr.get_run("rev_ovr")["run"]
    assert meta["prompt_override"] == "Review only dialogue." and meta["template_hash"]
    again = _request_from_run(meta)
    assert again.prompt_override == "Review only dialogue." and again.focus_sections == ["craft"]


def test_promote_and_continue_fail_with_http_errors_before_the_stream(env):
    with patch("api.services.review_runs.storage", env.st):
        rr.create_run({"run_id": "rev_gone", "template_id": "no-such-template", "target": "chapters/01-call.md",
                       "tier": "agent", "harness": "claude-code", "harness_session_id": "s1", "status": "stopped"})
        rr.save_issues("rev_gone", [], [{"id": "h1", "kind": "span", "anchors": [
            {"file": "chapters/01-call.md", "exact_quote": "Mara slept."}]}])
    with patch("api.routers.review.resolve_simple_assist_client", return_value=FakeClient()):
        promote = env.client.post("/api/assist/review/runs/rev_gone/held/h1/promote")
    cont = env.client.post("/api/assist/review/runs/rev_gone/continue")
    for res in (promote, cont):
        assert res.status_code in (400, 404, 409) and "/tmp" not in res.text and res.text.strip()


def test_the_suggestion_turn_keeps_the_bridge_the_review_had(env):
    """Resuming the review's session without the bridge makes Claude Code record its tools as removed,
    and issue threads forked from that session then say they cannot mark an issue resolved."""
    seen = []

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        args = [str(a) for a in argv]
        config = args[args.index("--mcp-config") + 1] if "--mcp-config" in args else None
        seen.append({"resumed": "--resume" in args, "forked": "--fork-session" in args, "config": config, "env": extra_env or {},
                     "attached": bool(config and Path(config).exists()),
                     "allowed": "--allowedTools=mcp__margin-nsfw-bridge" in args,
                     "permissions": args[args.index("--permission-mode") + 1]})
        if "--resume" not in args:
            record_issue(env, "rev_bridge", "Mara counted the rings")
            await queue.put(("chunk", json.dumps({"type": "system", "session_id": "sess-b"}) + "\n"))
        await queue.put(("done", 0))

    run_harness_review(env, fake, session_id="rev_bridge", template_id="line-edit", depth="full")
    review, *suggestions = seen
    assert suggestions[0]["resumed"] and suggestions[0]["forked"]
    for turn in suggestions:  # the fork, and the retry its empty answer brings
        assert turn["attached"] and turn["allowed"] and turn["config"] == review["config"]
        assert turn["env"]["MARGIN_SESSION_ID"] == "rev_bridge"
        assert turn["env"]["ENABLE_TOOL_SEARCH"] == "false"
        assert turn["permissions"] == "default" and review["permissions"] == "acceptEdits"  # may not edit files
    assert not Path(review["config"]).exists()  # still cleaned up when the run ends


@pytest.mark.parametrize("mode", ["discuss", "propose", "apply"])
@pytest.mark.parametrize("endpoint", [True, False])
def test_threads_say_the_issue_tools_are_connected(mode, endpoint):
    """Conversations from before the fix still carry the notice that the tools were removed."""
    from api.routers.review_threads import _bridge_directive
    assert "Ignore any earlier notice in this conversation that they were removed" in _bridge_directive(mode, endpoint)
