"""What later chapters are planned to do: who reads it in a review, and what a letter hands on to planning.

Every model call is faked; the story is made up and lives in a temp workspace.
"""
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from api.routers import review as review_router
from api.routers import review_threads as router_mod
from api.routers.review_runs import harness_directive
from api.services import plans_ahead as ahead
from api.services import review_pipeline as pipeline
from api.services import review_runs as rr
from api.services.review_letter import letter_sections
from api.services.review_templates import app_reviews_dir, get_template, render_template
from tests.test_plan_rulings import read, write
from tests.test_review_threads import TARGET, env as thread_env  # noqa: F401

NEXT = "plans/02-plan.md"
NEXT_TEXT = ("# The rope\n\n- **Status:** Agreed\n- **Chapters:** 02\n\n## Purpose\n\nAnswers who cut the rope.\n\n"
             "## Background\n\nTom is ashamed.\n\n## Outline\n\n1. Mara finds the knife.\n2. Tom owns up.\n")
LATER = "# The tower\n\n- **Chapters:** 10\n\n## Purpose\n\nThe tower falls.\n\n## Outline\n\n1. A crack.\n"
ARC = "plans/story-arc.md"
ARC_TEXT = "# Arc\n\n## The ending\n\nThey leave.\n\n## Threads to pay off\n\n- **The lamp.** Mara admits it in 10.\n"
LETTER = ("## Verdict\n\nGood.\n\n## Carried forward\n\n- Who cut the rope: planned for 02.\n"
          "- Not planned yet: does Ada keep the key?\n\n## Notes\n\nOther.\n")


@pytest.fixture
def env(thread_env):  # noqa: F811
    mods = ("plan_rulings", "plans_ahead", "plan_threads", "review_history")
    patches = [patch(f"api.services.{m}.storage", thread_env.st) for m in mods if hasattr(__import__(
        f"api.services.{m}", fromlist=["storage"]), "storage")]
    for p in patches:
        p.start()
    yield thread_env
    for p in patches:
        p.stop()


def template(env, name="developmental"):
    return get_template(name, app_reviews_dir(), env.st.workspace_dir)


def review(run_id, target, letter, at):
    rr.create_run({"run_id": run_id, "template_id": "developmental", "template_name": "Developmental pass",
                   "target": target, "status": "complete", "created_at": at})
    rr.save_issues(run_id, [], [])
    if letter:
        rr.save_summary(run_id, letter)


# --- What a review is told -------------------------------------------------------------------------

def test_the_next_plan_comes_with_its_outline_and_later_ones_with_their_purpose(env):
    write(env, NEXT, NEXT_TEXT)
    write(env, "plans/10-plan.md", LATER)
    write(env, ARC, ARC_TEXT)
    note = ahead.ahead_note(TARGET)
    assert "Answers who cut the rope." in note and "Mara finds the knife." in note and "Tom owns up." in note
    assert "The tower falls." in note and "A crack." not in note
    assert "**The lamp.** Mara admits it in 10." in note
    assert "Tom is ashamed" not in note and "They leave." not in note       # motives and the ending stay out
    assert note.index("knife") < note.index("tower falls")
    assert "intentions, not events" in note


def test_only_plans_for_later_chapters_count(env):
    write(env, "plans/01-plan.md", NEXT_TEXT.replace("02\n", f"{TARGET}\n"))
    write(env, "plans/00-plan.md", NEXT_TEXT.replace("02\n", "00\n"))
    write(env, "plans/03-plan.md", NEXT_TEXT.replace("02\n", "03\n").replace("Agreed", "Dropped"))
    write(env, "plans/topic.md", "# Idea\n\n## Purpose\n\nMaybe a storm.\n")
    assert ahead.ahead_note(TARGET) == ""
    assert ahead.ahead_note("") == ""


def test_explicit_lines_keep_their_place_and_what_does_not_fit_is_said(env):
    write(env, NEXT, NEXT_TEXT.replace("Tom owns up.", "Tom shows his cock.").replace("Answers who cut the rope.", "The cock."))
    note = ahead.ahead_note(TARGET, is_private=pipeline.harness_private_text(True))
    assert "knife" in note and "cock" not in note
    assert f"purpose: {ahead.HIDDEN}" in note and f"beat 2: {ahead.HIDDEN}" in note and "chapters/02.md" in note
    small = ahead.ahead_note(TARGET, max_chars=len(ahead.INTRO) + 160)
    assert len(small) <= len(ahead.INTRO) + 160 and "left out" in small
    assert ahead.ahead_note(TARGET, max_chars=50) == ""


def test_only_the_developmental_pass_reads_ahead(env):
    reads = {t: template(env, t).reads_ahead for t in ("developmental", "line-edit", "continuity", "freeform")}
    assert reads == {"developmental": True, "line-edit": False, "continuity": False, "freeform": False}
    write(env, NEXT, NEXT_TEXT)

    def ctx(name):
        return SimpleNamespace(tpl=template(env, name), target=TARGET, focus_sections=[], out_of_scope=[], settled=[],
                               scope={"kind": "chapter"}, full_text="Text.", text="Text.")
    assert "Mara finds the knife." in pipeline.review_limits(ctx("developmental"))
    assert "knife" not in pipeline.review_limits(ctx("line-edit"))


def test_the_harness_header_lists_the_plans(env):
    tpl = template(env)
    header = harness_directive({"tpl": tpl, "values": {"target": TARGET}, "settings": {}, "scope_label": "whole chapter",
                                "focus_sections": [], "show": 8, "min_severity": "major", "roles_summary": "", "facts": "",
                                "text": "", "ahead": "PLANS AHEAD: x"})
    assert "PLANS AHEAD: x" in header


def test_the_developmental_letter_carries_open_threads_forward(env):
    tpl = template(env)
    body = render_template(tpl, {"target": TARGET})
    assert "- Carried forward:" in body and "Not planned yet:" in body
    labels = [s.label for s in letter_sections(tpl)]
    assert labels[-1] == ahead.CARRIED_LABEL
    # An endpoint writes its letter from the findings alone, so it can't know what the chapter leaves open
    assert ahead.CARRIED_LABEL not in [s.label for s in review_router._endpoint_letter_sections(tpl, [])]


# --- A thread on that review -----------------------------------------------------------------------

def test_threads_of_a_review_that_reads_ahead_get_the_plans_too(env):
    write(env, NEXT, NEXT_TEXT)
    env.make_run()
    review("rev_dev", TARGET, "", "2026-01-01T00:00:00+00:00")

    def first(run_id):
        req = router_mod.ReviewThreadRequest(run_id=run_id, issue_id="general", message="What is open?")
        return router_mod._harness_prompt(run_id, rr.get_run(run_id), "general", req, None, [], False)[0]
    assert "Mara finds the knife." in first("rev_dev")
    assert "knife" not in first("rev_t")                                    # a line edit


# --- Handing open threads on to planning -----------------------------------------------------------

def test_an_interview_gets_what_the_chapters_before_left_open(env):
    review("rev_old", TARGET, LETTER.replace("Ada", "Nobody"), "2026-01-01T00:00:00+00:00")
    review("rev_new", TARGET, LETTER, "2026-01-02T00:00:00+00:00")
    review("rev_line", TARGET, "## Verdict\n\nFine.\n", "2026-01-03T00:00:00+00:00")
    review("rev_after", "chapters/05-Later.md", LETTER.replace("Ada", "Later"), "2026-01-04T00:00:00+00:00")
    text = ahead.left_open_note(["chapters/02.md"])
    assert "does Ada keep the key?" in text and TARGET in text
    assert "Nobody" not in text and "Later keep" not in text and "Other." not in text
    assert "Later keep" in ahead.left_open_note([])                         # a story arc: every chapter
    assert ahead.left_open_note([TARGET]) == ""


def test_explicit_open_threads_stay_out_of_a_filtered_interview(env):
    review("rev_new", TARGET, LETTER.replace("the key", "his cock out"), "2026-01-02T00:00:00+00:00")
    text = ahead.left_open_note(["chapters/02.md"], pipeline.harness_private_text(True))
    assert "rope" in text and "cock" not in text
