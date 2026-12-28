"""Taking a review letter into the plan, and drafting a new version from the earlier one."""
from unittest.mock import patch

import pytest

from api.services import draft_versions, plan_draft, plan_revise, plan_threads, review_runs as rr
from tests.test_plan_draft import DRAFT, NEW, outline, write
from tests.test_plan_threads import PLAN, agent, edit, env, read, resolve, turn  # noqa: F401 (env is a fixture)
from tests.test_review_threads import of

OLD = "# Two\n\nShe came home by the harbour.\n\n***\n\nTom had the letter. He would not say so.\n"
AGAIN = "# Two\n\nTom had the letter, and Mara asked for it twice.\n"
LETTER = "## Verdict\n\nToo long.\n\n## Top revisions\n\n1. Tom gives way at the first try."
RUN = "rev_letter"


@pytest.fixture(autouse=True)
def storages(env):
    mods = ("plan_draft", "plan_draft_turn", "plan_check_turn", "draft_versions")
    patches = [patch(f"api.services.{m}.storage", env.st) for m in mods]
    for p in patches:
        p.start()
    yield
    for p in patches:
        p.stop()


def seed_review(target=NEW, letter=LETTER):
    rr.create_run({"run_id": RUN, "template_id": "developmental", "template_name": "Developmental pass",
                   "target": target, "status": "complete"})
    rr.save_issues(RUN, [
        {"id": "a", "title": "He yields too soon", "diagnosis": "No resistance.", "status": "pending",
         "anchors": [{"file": target, "exact_quote": "Tom had the letter."}]},
        {"id": "b", "title": "The ending is a joke", "diagnosis": "Undercuts it.", "status": "dismissed",
         "resolution": {"note": "Meant that way."}},
    ], [])
    if letter:
        rr.save_summary(RUN, letter)


def copies(e):
    root = e.st.workspace_dir / draft_versions.DRAFTS_ROOT
    return sorted(p.relative_to(e.st.workspace_dir).as_posix() for p in root.rglob("*.md")) if root.exists() else []


# ---------------------------------------------------------------------------
# Kept versions
# ---------------------------------------------------------------------------

def test_a_version_is_kept_once_under_a_name_a_plan_can_use(env):
    first = draft_versions.save_version("chapters/The end.md", OLD)
    assert first.startswith("outputs/drafts/chapters/The-end-") and read(env, first) == OLD
    assert draft_versions.save_version("chapters/The end.md", OLD.replace("\n", "\r\n")) == first
    second = draft_versions.save_version("chapters/The end.md", AGAIN)
    assert second != first and read(env, first) == OLD
    escaped = first.replace("_", "\\_")
    plan = f"The copy is `{first}`, or {escaped}, not outputs/drafts/../../secret.md or outputs/drafts/gone.md."
    assert draft_versions.named_versions(plan) == [first]


def test_scenes_are_counted_between_breaks():
    text = "# Two\n\nOne two three.\n\n---\n\n* * *\n\nFour five.\n\nSix.\n\n#\n\nSeven.\n"
    assert draft_versions.scenes(text) == [(3, "One two three."), (3, "Four five."), (1, "Seven.")]


# ---------------------------------------------------------------------------
# The letter
# ---------------------------------------------------------------------------

def test_a_letter_goes_into_the_plan_with_what_the_author_settled(env):
    write(env, NEW, OLD)
    seed_review()
    calls = []
    fake = agent(lambda: edit(env, PLAN, "## Decisions", "## Decisions\n\nTom refuses twice."), "Revised.")
    events = turn(env, fake, calls, mode="revise", review_run=RUN, message="Split it in two.")
    prompt = calls[0]["prompt"]
    kept = copies(env)
    assert len(kept) == 1 and read(env, kept[0]) == OLD and kept[0] in prompt
    for part in ("MODE: Revise", LETTER, "He yields too soon: No resistance.", "Tom had the letter.", "Meant that way.",
                 "1. 6 words", ASKS, "Split it in two."):
        assert part in prompt, part
    assert "Undercuts it." not in prompt, "a dismissed finding is not one to act on"
    done = of(events, "thread_done")[0]
    assert done["turn"]["message"].startswith(f"Revise the plan from the Developmental pass letter on {NEW}.")
    assert [f["path"] for f in of(events, "changeset")[0]["changeset"]["files"]] == [PLAN]
    assert read(env, NEW) == OLD


def test_unsaved_edits_are_part_of_the_version_that_is_kept(env):
    write(env, NEW, OLD)
    seed_review()
    turn(env, mode="revise", review_run=RUN, message="", content=AGAIN, active_file=NEW)
    assert [read(env, c) for c in copies(env)] == [AGAIN]


@pytest.mark.parametrize("make, why", [
    (lambda e: None, "no longer in this workspace"),
    (lambda e: (write(e, NEW, OLD), seed_review(letter="")), "no letter"),
    (lambda e: (write(e, NEW, "# Two\n"), seed_review()), "has no text any more"),
    (lambda e: seed_review(target="../secret.md"), "could not be read"),
])
def test_a_letter_that_cannot_be_used_says_why(env, make, why):
    make(env)
    assert why in turn(env, expect=400, mode="revise", review_run=RUN, message="")["detail"]
    assert copies(env) == []


def test_explicit_lines_stay_out_of_the_letter_briefing(env):
    seed_review(letter="## Verdict\n\nFine.\n\nThe SECRET line is weak.")
    rr.save_issues(RUN, [{"id": "a", "title": "Weak", "diagnosis": "The SECRET part.", "status": "pending"},
                         {"id": "b", "title": "Slow", "diagnosis": "Drags.", "status": "pending"}], [])
    letter = plan_revise.load_letter(RUN)
    text = plan_revise.instructions(letter, "SECRET first line.\n\n***\n\nPlain start.", "outputs/drafts/x.md",
                                    lambda t: "SECRET" in t)
    assert "SECRET" not in text and "Drags." in text and "1. 3 words\n" in text and 'from "Plain start."' in text


def test_with_the_filter_on_the_turn_checks_the_letter(env):
    write(env, NEW, OLD)
    seed_review(letter="## Verdict\n\nFine.\n\nThe SECRET line is weak.")
    calls = []
    with patch("margin_mcp_server.has_explicit_terms", side_effect=lambda t: "SECRET" in t):
        turn(env, calls=calls, endpoint=True, mode="revise", review_run=RUN, message="")
    assert "SECRET" not in calls[0]["prompt"] and "Fine." in calls[0]["prompt"]


# ---------------------------------------------------------------------------
# A new version
# ---------------------------------------------------------------------------

REDRAFT = {**DRAFT, "mode": "redraft"}


def test_a_new_version_draws_on_the_old_one_and_can_be_rejected(env):
    outline(env, ["Mara asks for the letter."])
    write(env, NEW, OLD)
    calls = []
    with patch("api.routers.plan_threads.harness_check", return_value=None) as check:
        events = turn(env, agent(lambda: write(env, NEW, AGAIN), "Written."), calls, **REDRAFT)
    assert check.call_args.args[2] == OLD
    kept, prompt = copies(env), calls[0]["prompt"]
    assert len(kept) == 1 and read(env, kept[0]) == OLD
    assert f"EARLIER VERSION: `{kept[0]}`." in prompt and "Write the new one over all of it" in prompt
    done = of(events, "thread_done")[0]["turn"]
    assert done["message"] == f"Write a new version of {NEW} from its plan."
    assert "the version before had 15" in done["reply"]
    change = of(events, "changeset")[0]["changeset"]
    assert [(f["path"], f["kind"]) for f in change["files"]] == [(NEW, "modified")]
    assert resolve(env, change["id"], False).status_code == 200 and read(env, NEW) == OLD


def test_the_old_version_is_never_checked_or_repaired(env):
    outline(env, ["Mara asks for the letter."])
    write(env, NEW, OLD)
    calls = []
    events = turn(env, agent(reply="Which ending do you want?"), calls, **REDRAFT)
    assert len(calls) == 1, "no check of a chapter that wasn't written again"
    assert of(events, "thread_done")[0]["turn"]["reply"] == "Which ending do you want?"


def test_a_chapter_split_off_can_draw_on_the_version_its_plan_names(env):
    kept = draft_versions.save_version("chapters/other.md", OLD)
    outline(env, ["Mara asks for the letter."])
    edit(env, PLAN, "## Decisions", f"## From the earlier draft\n\n`{kept}`\n\n## Decisions")
    calls = []
    turn(env, calls=calls, **DRAFT)
    assert f"EARLIER VERSION: `{kept}`." in calls[0]["prompt"] and "over all of it" not in calls[0]["prompt"]


def test_what_a_new_version_needs(env):
    assert "agent helper" in turn(env, expect=400, **{**REDRAFT, "harness": "none"})["detail"]
    outline(env, ["Mara asks for the letter."])
    assert "has no text yet" in turn(env, expect=400, **REDRAFT)["detail"]
    write(env, NEW, OLD)
    edit(env, PLAN, "1. Mara asks for the letter.", "")
    assert "Outline is empty" in turn(env, expect=400, **REDRAFT)["detail"]
    assert copies(env) == []


def test_the_plan_list_says_which_chapters_can_get_a_new_version(env):
    def listed():
        plan = next(p for p in env.client.get("/api/plans").json()["plans"] if p["path"] == PLAN)
        return plan["to_draft"], plan["to_redraft"]
    assert listed() == ([NEW], [])
    write(env, NEW, OLD)
    assert listed() == ([], [NEW])


def test_the_filter_is_explained_when_it_hides_the_old_version(env):
    plan = plan_draft.draft_plan([PLAN], plan_threads.workspace_plans(), NEW)
    text = plan_draft.harness_instructions(NEW, plan, True, "outputs/drafts/x.md")
    assert "margin_get_sanitized_document" in text and "write that beat new" in text
    assert "EARLIER VERSION" not in plan_draft.harness_instructions(NEW, plan, False)


# ---------------------------------------------------------------------------
# An interview before the new version
# ---------------------------------------------------------------------------

ASKS = "ASK WHAT TO KEEP AND WHAT TO LEAVE OUT"


def test_an_interview_asks_what_to_keep_of_a_chapter_that_has_text(env):
    calls = []
    turn(env, calls=calls, mode="interview", message="")
    assert ASKS not in calls[0]["prompt"] and copies(env) == []

    write(env, NEW, OLD)
    turn(env, calls=calls, mode="interview", message="")
    kept = copies(env)
    assert len(kept) == 1 and read(env, kept[0]) == OLD
    prompt = calls[1]["prompt"]
    assert ASKS in prompt and f"THE EARLIER DRAFT: {NEW} (15 words" in prompt and kept[0] in prompt
    assert '2. 9 words, from "Tom had the letter.' in prompt

    turn(env, calls=calls, mode="answers", message="1. What stays?\nKeep:\n- The harbour")
    assert "RECORD THE ANSWER" in calls[2]["prompt"] and copies(env) == kept


def test_the_other_half_of_a_split_is_asked_about_the_version_its_plan_names(env):
    kept = draft_versions.save_version("chapters/other.md", OLD)
    edit(env, PLAN, "## Decisions", f"## From the earlier draft\n\n`{kept}`\n\n## Decisions")
    calls = []
    turn(env, calls=calls, mode="interview", message="")
    assert ASKS in calls[0]["prompt"] and kept in calls[0]["prompt"] and copies(env) == [kept]


def test_an_interview_keeps_unsaved_edits_and_hides_explicit_openings(env):
    write(env, NEW, OLD)
    calls = []
    with patch("margin_mcp_server.has_explicit_terms", side_effect=lambda t: "SECRET" in t):
        turn(env, calls=calls, endpoint=True, mode="interview", message="",
             content="# Two\n\nSECRET opening.\n", active_file=NEW)
    assert "SECRET" not in calls[0]["prompt"] and "1. 2 words" in calls[0]["prompt"]
    assert [read(env, c) for c in copies(env)] == ["# Two\n\nSECRET opening.\n"]


def test_an_interview_hears_what_the_last_letter_left_open(env):
    seed_review(target="chapters/01-watch.md",
                letter="## Verdict\n\nGood.\n\n## Carried forward\n\n- Not planned yet: who has the key?\n")
    calls = []
    turn(env, calls=calls, mode="interview", message="")
    assert "who has the key?" in calls[0]["prompt"]
    turn(env, calls=calls, message="Go on.")
    assert "who has the key?" not in calls[1]["prompt"]
