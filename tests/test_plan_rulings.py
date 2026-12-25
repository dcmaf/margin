"""Rulings from review threads: saving a line to the plan, undoing it, and who reads it afterwards.

Every model call is faked; the story is made up and lives in a temp workspace.
"""
import json
from unittest.mock import patch

import pytest

from api.routers import review_threads as router_mod
from api.services import plan_rulings as pr
from api.services import review_pipeline as pipeline
from api.services import review_risk as risk
from api.services import review_runs as rr
from api.services import review_threads as threads
from api.services.review_templates import app_reviews_dir, get_template
from tests.test_review_threads import TARGET, env as thread_env, issue as thread_issue  # noqa: F401

PLAN = "plans/01-watch-plan.md"
ARC = "plans/story-arc.md"
RULING = "She never says how long the lamp has been out."
PLAN_TEXT = (f"# Night watch\n\n- **Status:** Agreed\n- **Chapters:** {TARGET}\n\n## Background\n\nShe broke the lamp herself.\n\n"
             "## Must stay true\n\n**Mara**\n\n- Mara stays indoors.\n\n## Ruled out\n\n- *(nothing yet)*\n- A rescue at sea.\n")
BASE = "/api/assist/review/runs/rev_t"


@pytest.fixture
def env(thread_env):  # noqa: F811
    with patch("api.services.plan_rulings.storage", thread_env.st):
        thread_env.make_run()
        yield thread_env


def write(env, rel, text):
    path = env.st.workspace_dir / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def read(env, rel):
    return (env.st.workspace_dir / rel).read_text(encoding="utf-8")


def save(env, text=RULING, path=PLAN, section=pr.MUST, issue="iss_a", **extra):
    return env.client.post(f"{BASE}/threads/{issue}/rulings",
                           json={"turn": 1, "text": text, "path": path, "section": section, **extra})


# --- One line in a document ------------------------------------------------------------------------

@pytest.mark.parametrize("text, expected", [
    ("# P\n\n## A\n\n- one\n\n## B\n", "# P\n\n## A\n\n- new\n- one\n\n## B\n"),
    ("# P\n\n## A\n\n## B\n\nx\n", "# P\n\n## A\n\n- new\n\n## B\n\nx\n"),
    ("# P\n\n## a ##\nProse.\n", "# P\n\n## a ##\n\n- new\n\nProse.\n"),
    ("# P\n", "# P\n\n## A\n\n- new\n"),
    ("", "## A\n\n- new\n"),
])
def test_a_line_goes_first_in_its_section(text, expected):
    assert pr.insert_line(text, "A", "- new") == expected


def test_a_line_without_a_section_goes_last():
    assert pr.insert_line("# Prefs\n\n- one\n", "", "- new") == "# Prefs\n\n- one\n- new\n"
    assert pr.insert_line("# Prefs\n", "", "- new") == "# Prefs\n\n- new\n"


def test_removing_finds_the_line_the_editor_rewrote_but_not_a_changed_one():
    assert pr.remove_line("## A\n\n* snake\\_case (2026-01-01)\n- b\n", "- snake_case (2026-01-01)") == "## A\n\n- b\n"
    assert pr.remove_line("## A\n\n- changed\n", "- new") is None


# --- Saving and undoing ----------------------------------------------------------------------------

def test_a_ruling_is_one_dated_line_and_can_be_undone(env):
    write(env, PLAN, PLAN_TEXT)
    res = save(env, "- She never says\nhow long the lamp has been out.", offered=True, edited=True)
    assert res.status_code == 200
    record = res.json()["ruling"]
    assert record["line"].startswith(f"- {RULING} (20") and record["edited"] and record["offered"]
    assert f"## Must stay true\n\n{record['line']}\n\n**Mara**\n\n- Mara stays indoors." in read(env, PLAN)
    assert res.json()["updated_file"] == {"path": PLAN, "before": PLAN_TEXT, "after": read(env, PLAN)}
    assert env.client.get(f"{BASE}/rulings").json()["rulings"] == [record]

    assert save(env, RULING.upper()).status_code == 409                              # already there
    undone = env.client.post(f"{BASE}/rulings/{record['id']}/undo")
    assert undone.json()["ruling"]["status"] == "undone" and read(env, PLAN) == PLAN_TEXT
    assert env.client.post(f"{BASE}/rulings/{record['id']}/undo").status_code == 400
    assert save(env).status_code == 200                                               # and saved again


def test_undo_leaves_a_line_the_author_changed_and_their_later_edits(env):
    write(env, PLAN, PLAN_TEXT)
    record = save(env).json()["ruling"]
    write(env, PLAN, read(env, PLAN).replace("A rescue at sea.", "A rescue at sea. Or a fire."))
    env.client.post(f"{BASE}/rulings/{record['id']}/undo")
    assert "Or a fire." in read(env, PLAN) and RULING not in read(env, PLAN)
    record = save(env).json()["ruling"]
    write(env, PLAN, read(env, PLAN).replace("how long", "since when"))
    res = env.client.post(f"{BASE}/rulings/{record['id']}/undo")
    assert res.status_code == 409 and "Edit it in" in res.json()["detail"]
    assert "since when" in read(env, PLAN)


def test_a_missing_plan_is_offered_and_made(env):
    kinds = [(p["kind"], p["path"], p["exists"]) for p in env.client.get(f"{BASE}/rulings").json()["places"]]
    assert kinds == [("chapter", "", False), ("story", ARC, False), ("prose", "prompts/writing-preferences.md", False)]
    made = save(env, path="").json()["ruling"]
    assert made["path"] == PLAN and made["created"] and RULING in read(env, PLAN) and TARGET in read(env, PLAN)
    assert "01-watch-plan.md" in read(env, "plans/PLANS.md")
    env.client.post(f"{BASE}/rulings/{made['id']}/undo")
    assert (env.st.workspace_dir / PLAN).is_file()                                    # the plan stays
    assert save(env, path=ARC, section=pr.RULED_OUT).status_code == 200
    prose = save(env, "No similes about weather.", path="prompts/writing-preferences.md", section="").json()["ruling"]
    assert prose["line"] == "- No similes about weather."


@pytest.mark.parametrize("fields", [
    {"text": "  \n "}, {"text": "x" * 501}, {"path": TARGET}, {"path": "../out.md"}, {"section": "Outline"},
    {"path": "plans/other.md"},
])
def test_only_a_ruling_in_a_known_place_is_saved(env, fields):
    write(env, PLAN, PLAN_TEXT)
    assert save(env, **fields).status_code == 400
    assert read(env, PLAN) == PLAN_TEXT and pr.load_records("rev_t") == []


def test_blocked_plans_are_neither_offered_nor_read(env):
    write(env, PLAN, PLAN_TEXT)
    settings = json.loads(env.st.settings_path.read_text(encoding="utf-8"))
    env.set_settings({**settings, "ignored_ref_files": [PLAN]})
    assert all(p.path != PLAN for p in pr.places(TARGET)) and pr.rulings_for(TARGET) == []
    assert save(env).status_code == 400
    assert save(env, path="").status_code == 409 and read(env, PLAN) == PLAN_TEXT


def test_nothing_is_written_while_a_conversation_changes_files(env):
    write(env, PLAN, PLAN_TEXT)
    ticket = pr.workspace_write_lease.take("thr_x", "Another")
    try:
        assert save(env).status_code == 409 and read(env, PLAN) == PLAN_TEXT
    finally:
        pr.workspace_write_lease.release(ticket)
    assert save(env).status_code == 200


def test_not_now_is_remembered(env):
    env.client.post(f"{BASE}/threads/iss_a/rulings/decline", json={"turn": 2})
    [record] = pr.load_records("rev_t")
    assert (record["status"], record["turn"], record["offered"]) == ("declined", 2, True)
    assert env.client.post(f"{BASE}/threads/nope/rulings/decline", json={"turn": 2}).status_code == 404


# --- Who reads them --------------------------------------------------------------------------------

def test_only_rulings_reach_a_review_and_placeholders_do_not(env):
    write(env, PLAN, PLAN_TEXT)
    write(env, ARC, "# Arc\n\n## The ending\n\nThe tower falls.\n\n## Ruled out\n\n- A rescue at sea.\n- Ghosts.\n")
    note = pr.rulings_note(TARGET)
    assert note.startswith("THE AUTHOR'S RULINGS")
    assert note.split("\n")[1:] == ["- Must stay true: **Mara** Mara stays indoors.", "- Ruled out: A rescue at sea.",
                                    "- Ruled out: Ghosts."]
    assert "broke the lamp" not in note and "tower falls" not in note
    assert pr.rulings_note("chapters/02-other.md").split("\n")[1:] == ["- Ruled out: A rescue at sea.", "- Ruled out: Ghosts."]
    assert pr.rulings_note(TARGET, max_chars=50) == ""


def test_only_a_structural_review_gets_the_plans_decisions(env):
    write(env, PLAN, "# Two\n- **Chapters:** chapter-2\n\n## Must stay true\n- She never cries.\n\n"
                     "## Decisions\n- 2026-01-02: The chapter ends on the joke, because the next one opens on its cost.\n")
    chapter = "chapters/chapter-2.md"
    assert "ends on the joke" not in pr.rulings_note(chapter)
    note = pr.rulings_note(chapter, decisions=True)
    assert "- Decisions: 2026-01-02: The chapter ends on the joke" in note and "never whether to choose otherwise" in note
    assert "and Decisions" in pr.unfit_note(chapter, len(pr.INTRO) + len(pr.DECISIONS_INTRO) + 30, decisions=True)[0]
    reads = {t: get_template(t, app_reviews_dir(), env.st.workspace_dir).reads_decisions
             for t in ("developmental", "line-edit", "continuity")}
    assert reads == {"developmental": True, "line-edit": False, "continuity": False}


def test_a_filtered_harness_gets_no_explicit_ruling(env):
    write(env, PLAN, PLAN_TEXT + "- He never shows his cock.\n")
    private = pipeline.harness_private_text(True)
    assert "cock" in pr.ruling_lines(TARGET)
    assert "cock" not in pr.ruling_lines(TARGET, is_private=private) and "rescue" in pr.ruling_lines(TARGET, is_private=private)
    assert pr.ruling_lines("chapters/gone.md", is_private=private) == ""


def test_threads_get_the_rulings_and_how_to_offer_one(env):
    write(env, PLAN, PLAN_TEXT)
    run = rr.get_run("rev_t")
    req = router_mod.ReviewThreadRequest(run_id="rev_t", issue_id="iss_a", message="She would never leave.")
    first, _, _ = router_mod._harness_prompt("rev_t", run, "iss_a", req, None, [], False)
    later, logged, _ = router_mod._harness_prompt("rev_t", run, "iss_a", req, "sess", [{"turn": 1, "at": "2099-01-01T00:00:00"}], False)
    assert "Ruled out: A rescue at sea." in first and "```margin-ruling" in first
    assert "rescue" not in later and "```margin-ruling" in later and later.endswith("She would never leave.")
    assert "margin-ruling" not in logged                                              # stored once, as a part

    def endpoint(tier):
        return router_mod._build_prompt("rev_t", run, "iss_a", req, tier, 32768, False, "Text.", [], None)
    assert "Ruled out: A rescue at sea." in endpoint("whole").user and "margin-ruling" in endpoint("whole").system
    assert "margin-ruling" not in endpoint("minimal").system


def test_a_thread_that_goes_on_from_its_suggestion_hears_what_was_settled_since(env):
    rr.update_run("rev_t", {"created_at": "2020-01-01T00:00:00+00:00"})
    write(env, PLAN, PLAN_TEXT)
    rr.update_issue("rev_t", "iss_b", {"status": "resolved", "resolution": {"note": "He keeps the key.", "at": "2026-01-01"}})
    req = router_mod.ReviewThreadRequest(run_id="rev_t", issue_id="iss_a", message="Fix it.")
    prompt, _, _ = router_mod._harness_prompt("rev_t", rr.get_run("rev_t"), "iss_a", req, "sess", [], False)
    assert "Ruled out: A rescue at sea." in prompt and "He keeps the key." in prompt
    assert "FILES CHANGED" in prompt and TARGET in prompt.split("FILES CHANGED")[1]
    assert "REVIEW RUN:" not in prompt                                                # not briefed twice


def test_a_small_endpoint_drops_other_decisions_before_the_rulings(env):
    write(env, PLAN, PLAN_TEXT)
    others = [thread_issue(f"iss_{i}", title=f"Point {i}", status="resolved", resolution={"note": "Settled. " * 10, "at": "2026-01-01"})
              for i in range(30)]
    env.make_run("rev_small", [thread_issue("iss_a"), *others])
    req = router_mod.ReviewThreadRequest(run_id="rev_small", issue_id="iss_a", message="Why?")
    tp = router_mod._build_prompt("rev_small", rr.get_run("rev_small"), "iss_a", req, "minimal", 2200, False, "Text.", [], None)
    assert "Settled." not in tp.user and "Briefing shortened" in " ".join(tp.notes)
    assert "Ruled out: A rescue at sea." in tp.user and router_mod.RULINGS_CUT_NOTE not in tp.notes
    write(env, PLAN, PLAN_TEXT + "".join(f"- Rule {i} {'word ' * 40}\n" for i in range(20)))
    tp = router_mod._build_prompt("rev_small", rr.get_run("rev_small"), "iss_a", req, "minimal", 2200, False, "Text.", [], None)
    assert tp.notes.count(router_mod.RULINGS_CUT_NOTE) == 1


def test_a_rule_in_bold_is_a_ruling(env):
    write(env, PLAN, PLAN_TEXT.replace("**Mara**\n\n- Mara stays indoors.",
                                       "**Mara**\n\n- Mara stays indoors.\n\n**Nobody finds the letter.**\n\n**No storms.**"))
    assert pr.ruling_lines(TARGET).split("\n")[:3] == [
        "- Must stay true: **Mara** Mara stays indoors.", "- Must stay true: **Nobody finds the letter.**",
        "- Must stay true: **No storms.**"]


def test_every_section_gets_a_share_and_the_run_says_what_did_not_fit(env):
    rules = "".join(f"- Rule {i} {'word ' * 45}\n" for i in range(30))
    write(env, PLAN, PLAN_TEXT.replace("- Mara stays indoors.\n", rules))
    lines, left = pr.fit_rulings(TARGET)
    assert "Ruled out: A rescue at sea." in lines and "Rule 0" in lines and len(lines) <= pr.BLOCK_MAX_CHARS
    assert left == 31 - len(lines.split("\n")) > 0
    [note] = pr.unfit_note(TARGET)
    assert "of your rulings for this chapter didn't fit" in note
    write(env, PLAN, PLAN_TEXT)
    assert pr.unfit_note(TARGET) == [] and pr.fit_rulings(TARGET)[1] == 0


def test_a_ruling_is_not_saved_where_nothing_reads_it(env):
    prefs = "prompts/writing-preferences.md"
    text = "# Prefs\n\n" + "- Plain words.\n" * 500
    write(env, prefs, text)
    res = save(env, "No similes about weather.", path=prefs, section="")
    assert res.status_code == 409 and "first 6,000 characters" in res.json()["detail"]
    assert read(env, prefs) == text and pr.load_records("rev_t") == []


def test_suggestions_get_the_rulings(env):
    write(env, PLAN, PLAN_TEXT)
    briefing = threads.harness_briefing("rev_t", rr.get_run("rev_t"), "iss_a", rulings=pr.ruling_lines(TARGET))
    assert "THE AUTHOR'S RULINGS FOR THIS CHAPTER" in briefing and "A rescue at sea." in briefing
    assert "RULINGS" not in threads.harness_briefing("rev_t", rr.get_run("rev_t"), "iss_a")
    assert pr.with_rulings("- d", TARGET).endswith("A rescue at sea.\n\n- d") and pr.with_rulings("", "") == ""


@pytest.mark.parametrize("category, held", [("Against a ruling", True), ("against_a_ruling", True), ("ruling", False), (None, False)])
def test_a_finding_against_a_ruling_is_held(category, held):
    assert pr.is_against_ruling(category) is held


def test_the_run_note_names_every_reason():
    funnel = {"settled": 1, "out_of_scope": 2, "against_ruling": 1}
    assert pipeline.set_aside_note(funnel) == ("Findings set aside in the held list: 1 already settled in an earlier review, "
                                               "2 outside this review type and 1 against one of your rulings.")
    assert pipeline.set_aside_note({}) == ""


@pytest.mark.parametrize("ruling, touches", [
    ("Mara never explains the lantern in the window.", True),
    ("Mara and Tomas stay friends.", False),            # only names in common
    ("The lantern is brass.", False),                   # one word in common
])
def test_a_fix_that_touches_a_ruling_goes_up_a_level(ruling, touches):
    text = "Calm.\n\nMara put the lantern near the window, slowly, for Tomas.\n\nA.\n\nB.\n\nC.\n\nThen Mara sat with Tomas."
    quote = "put the lantern near the window, slowly, for Tomas"
    start = text.index(quote)
    issue = {"change": "stock_phrase", "suggested_replacement": "set the lantern by the window for Tomas"}
    fix = risk.Fix({**issue, "exact_quote": quote}, TARGET, text, start, start + len(quote))
    out = risk.assess(fix, lambda _: False, (), [ruling])
    assert (out["risk"] == "medium") is touches
    assert ("touches something you've ruled on" in out["risk_reasons"]) is touches


def test_a_quoted_reply_leaves_the_offer_out():
    assert threads.reply_text({"reply": "Yes.\n\n```margin-ruling\n{\"ruling\": \"x\"}\n```"}) == "Yes."
    assert threads.reply_text({"reply": "Yes.\n```margin-ruling\n{"}) == "Yes." and threads.reply_text({}) == ""
