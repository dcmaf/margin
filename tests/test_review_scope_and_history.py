"""Repeat reviews: findings the author settled are not raised again, and a review type keeps to its scope."""
import json
from pathlib import Path
from unittest.mock import patch

import pytest

import margin_mcp_server as mcp
from api.services import review_history as rh
from api.services import review_runs as rr
from api.services import review_templates as rt
from api.services.review_service import number_sentences
from tests.test_review_pipeline_3a import (
    CHAPTER, FakeClient, endpoint_settings, env, of, post_review, record_issue, run_harness_review,  # noqa: F401
)

TARGET = "chapters/01-call.md"
QUOTE = "Outside, the gulls wheeled over the harbour wall."
APP_REVIEWS = Path(__file__).resolve().parent.parent / "prompts" / "reviews"


def issue(**extra):
    return {"id": "i1", "chapter": TARGET, "exact_quote": QUOTE, "category": "style", "section": "craft",
            "diagnosis": "The gulls are generic wallpaper imagery.", "status": "resolved", **extra}


def settle(run_id="rev_old", template="line-edit", target=TARGET, **extra):
    rr.create_run({"run_id": run_id, "template_id": template, "target": target})
    rr.save_issues(run_id, [issue(**extra)], [])


def queue_and_held(events):
    return ([i for e in of(events, "issues") for i in e["issues"]], [i for e in of(events, "held") for i in e["held"]])


# --- History -------------------------------------------------------------------------------------

def test_load_settled_takes_closed_issues_of_the_same_file_only(env):
    settle("rev_a", status="dismissed")
    settle("rev_open", status="pending")
    settle("rev_other", target="chapters/02-other.md")
    assert [s.status for s in rh.load_settled(TARGET)] == ["dismissed"]
    assert rh.load_settled(TARGET, exclude_run="rev_a") == []


@pytest.mark.parametrize("new, repeat", [
    ({}, True),
    ({"exact_quote": "the gulls wheeled over the harbour wall", "category": "prose"}, True),      # trimmed quote, reworded
    ({"category": "grammar", "section": "", "diagnosis": "Comma after the introductory adverb."}, False),
    ({"exact_quote": "Mara counted the rings and did not move."}, False),
    ({"chapter": "chapters/02-other.md"}, False),
])
def test_is_repeat_needs_the_same_passage_and_problem(new, repeat):
    old = rh._settled(issue(), {"template_id": "developmental"})
    assert rh.is_repeat(issue(**new), [old], "line-edit") is repeat


def test_the_authors_accepted_wording_is_not_flagged_again():
    old = rh._settled(issue(status="applied", suggested_replacement="Gulls fought over scraps on the wall."),
                      {"template_id": "line-edit"})
    assert rh.is_repeat(issue(exact_quote="Gulls fought over scraps on the wall."), [old], "line-edit")


def test_short_quotes_must_sit_in_the_same_place():
    old = rh._settled(issue(exact_quote="almost", prefix="She ", suffix=" smiled at"), {"template_id": "line-edit"})
    assert rh.is_repeat(issue(exact_quote="almost", prefix="and She ", suffix=" smiled at"), [old], "line-edit")
    assert not rh.is_repeat(issue(exact_quote="almost", prefix="It was ", suffix=" dawn when"), [old], "line-edit")


def test_counted_findings_return_only_when_the_count_grows():
    counted = lambda n: issue(exact_quote="phone", metric={"kind": "word", "text": "phone", "count": n})  # noqa: E731
    old = rh._settled(counted(9), {"template_id": "repetition"})
    assert rh.is_repeat(counted(9), [old], "repetition") and rh.is_repeat(counted(6), [old], "repetition")
    assert not rh.is_repeat(counted(12), [old], "repetition")


def test_settled_block_is_bounded_and_keeps_private_quotes_out():
    old = [rh._settled(issue(exact_quote=f"Quoted passage number {n} in full."), {}) for n in range(100)]
    block = rh.settled_block(old, "", max_chars=1500)
    assert 0 < len(block) <= 1500
    private = rh.settled_block([rh._settled(issue(), {})], CHAPTER, is_private=lambda t: "gulls" in t)
    assert "gulls" not in private and "paragraph 3 | style | resolved" in private
    assert rh.settled_block([], CHAPTER) == ""


def test_endpoint_review_lists_settled_findings_and_holds_repeats(env):
    settle(exact_quote="the harbour was quiet", status="dismissed")
    sid = next(x.sid for x in number_sentences(TARGET, CHAPTER).sentences if "was quiet" in CHAPTER[x.start:x.end])
    client = FakeClient(triage=['S2 | ai_patterns | major | "counted the rings" | stock gesture',
                                f'{sid} | craft | critical | "the harbour was quiet" | generic image'])
    _res, events = post_review(env, client, template_id="line-edit", show=5)
    triage = next(c for c in client.calls if c["stage"] == "triage")["user"]
    assert "ALREADY SETTLED" in triage and "OUT OF SCOPE: pacing" in triage
    queue, held = queue_and_held(events)
    assert any("counted the rings" in i.get("source_quote", "") for i in queue)
    assert not any("harbour was quiet" in i["exact_quote"] for i in queue)
    assert [i["held_reason"] for i in held if "harbour was quiet" in i["exact_quote"]] == ["settled"]


@pytest.mark.parametrize("harness", ["claude-code", "none"])
def test_preview_shows_the_limits_the_run_sends(env, harness):
    settle()
    with patch("api.services.harness_env.which_harness", return_value="/bin/claude"), \
            patch("api.routers.review_runs.is_endpoint_configured", return_value=False):
        res = env.client.post("/api/assist/review/templates/render",
                              json={"template_id": "line-edit", "target_file": TARGET, "harness": harness})
    first = res.json()["stages"][0]
    assert first["stage"] == ("harness" if harness != "none" else "triage")
    assert "OUT OF SCOPE: pacing" in first["user_prompt"] and "ALREADY SETTLED" in first["user_prompt"]
    assert "gulls wheeled over" in first["user_prompt"]


def test_harness_repeat_and_off_topic_findings_are_held_with_a_note(env):
    settle()
    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        run_id = extra_env["MARGIN_SESSION_ID"]
        record_issue(env, run_id, QUOTE)
        record_issue(env, run_id, "Mara counted the rings and did not move.")
        record_issue(env, run_id, "Later, the harbour was quiet.")
        path = env.st.workspace_dir / "outputs/cache/review_sessions" / f"{run_id}_issues.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        assert "ALREADY SETTLED" in data["review_limits"] and "OUT OF SCOPE" in data["review_limits"]
        data["issues"][2]["category"] = "pacing"
        path.write_text(json.dumps(data), encoding="utf-8")
        await queue.put(("done", 0))

    events = run_harness_review(env, fake, session_id="rev_new", template_id="line-edit", depth="quick")
    queue, held = queue_and_held(events)
    model_queue = [i["exact_quote"] for i in queue if i.get("origin") != "mechanical"]
    assert model_queue == ["Mara counted the rings and did not move."]
    assert {i["held_reason"] for i in held} >= {"settled", "out_of_scope"}
    assert any("1 already settled in an earlier review and 1 outside this review type" in n for n in events[-1]["notes"])
    funnel = of(events, "funnel")[0]["funnel"]
    assert funnel["settled"] == 1 and funnel["out_of_scope"] == 1


# --- Scope ---------------------------------------------------------------------------------------

def template(name="line-edit"):
    return rt.parse_template((APP_REVIEWS / f"{name}.md").read_text(encoding="utf-8"), f"{name}.md", "app")


@pytest.mark.parametrize("genre, gone, kept", [
    ("romance", ["Tension and pacing", "Chapter hook", "Continuity"], ["POV discipline"]),
    ("fiction", ["Scene purpose", "Motivation", "Chapter hook", "Continuity"], ["Point of view", "Dialogue", "Specificity"]),
])
def test_line_edit_drops_structural_craft_checks(tmp_path, genre, gone, kept):
    craft = rt.load_includes(template(), tmp_path, genre)
    assert not [g for g in gone if g in craft] and all(k in craft for k in kept)
    developmental = rt.load_includes(template("developmental"), tmp_path, genre)
    assert all(g in developmental for g in gone)


def test_author_focus_brings_a_topic_back_into_scope(tmp_path):
    tpl = template()
    assert "pacing" not in rt.active_out_of_scope(tpl, "Watch the pacing in scene two")
    assert "Tension and pacing" in rt.load_includes(tpl, tmp_path, "romance", author_focus="Watch the pacing")


def test_out_of_scope_matches_the_topic_not_a_lookalike():
    tpl = template()
    topics = tpl.out_of_scope
    assert rt.is_out_of_scope("Pacing", tpl, topics) and rt.is_out_of_scope("pacing-tension", tpl, topics)
    assert not rt.is_out_of_scope("sentence structure", tpl, topics) and not rt.is_out_of_scope("rhythm", tpl, topics)
    dev = template("developmental")
    assert not rt.is_out_of_scope("pacing", dev, ["pacing"])   # one of its own sections


@pytest.mark.parametrize("name", ["line-edit", "developmental", "continuity", "character-voice", "repetition"])
def test_no_template_excludes_its_own_sections(name):
    tpl = template(name)
    assert tpl.out_of_scope and not {s["key"] for s in tpl.sections} & set(tpl.out_of_scope)


# --- Bridge --------------------------------------------------------------------------------------

def test_style_audit_gets_the_limits_and_does_not_replay_an_older_cache(tmp_path, monkeypatch):
    chapter = tmp_path / TARGET
    chapter.parent.mkdir(parents=True)
    chapter.write_text(CHAPTER, encoding="utf-8")
    limits, systems = {"text": ""}, []
    monkeypatch.setenv("MARGIN_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setattr(mcp, "get_workspace_dir", lambda: tmp_path)
    monkeypatch.setattr(mcp, "_session_run_settings", lambda *a: {"review_limits": limits["text"], "recorded": 0})
    monkeypatch.setattr(mcp, "get_active_endpoint_info", lambda: ("http://localhost:1", "m"))
    monkeypatch.setattr(mcp, "log_mcp_delegation_event", lambda **k: None)

    def fake_llm(messages, **kwargs):
        systems.append(messages[0]["content"])
        return json.dumps({"issues": []})

    monkeypatch.setattr(mcp, "call_review_llm", fake_llm)
    for text in ("", "", "OUT OF SCOPE: pacing"):
        limits["text"] = text
        mcp.margin_audit_style_and_prose(chapter_file=TARGET)
    assert len(systems) == 2 and "OUT OF SCOPE: pacing" in systems[1] and "LIMITS" not in systems[0]


# --- Rulings from the plan -----------------------------------------------------------------------

def test_a_review_is_told_the_rulings_and_holds_what_argues_against_one(env):
    plan = env.st.workspace_dir / "plans" / "01-call-plan.md"
    plan.parent.mkdir(exist_ok=True)
    plan.write_text(f"# P\n\n- **Chapters:** {TARGET}\n\n## Outline\n\n1. Secret beat.\n\n## Ruled out\n\n- A talking gull.\n",
                    encoding="utf-8")
    seen = {}

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        seen.setdefault("prompt", (argv.stdin_data or b"").decode("utf-8"))
        path = env.st.workspace_dir / "outputs/cache/review_sessions" / "rev_rule_issues.json"
        if path.is_file():
            data = json.loads(path.read_text(encoding="utf-8"))
            seen["limits"] = data["review_limits"]
            data["issues"] = [{"chapter": TARGET, "category": "against a ruling", "severity": "major", "exact_quote": QUOTE,
                               "diagnosis": "A gull should talk."}]
            path.write_text(json.dumps(data), encoding="utf-8")
        await queue.put(("done", 0))

    with patch("api.services.plan_rulings.storage", env.st):
        events = run_harness_review(env, fake, session_id="rev_rule", template_id="line-edit", depth="quick")
    assert "- Ruled out: A talking gull." in seen["prompt"] and "Secret beat" not in seen["prompt"]
    assert "A talking gull." in seen["limits"]
    queue, held = queue_and_held(events)
    assert not any("talk" in i["diagnosis"] for i in queue)
    assert [i["held_reason"] for i in held if "talk" in i["diagnosis"]] == ["against_ruling"]
