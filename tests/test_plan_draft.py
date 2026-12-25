"""Drafting a chapter from its plan, with an agent harness or an endpoint, and the chat-to-Edit handoff."""
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from api.routers import assist
from api.services import plan_draft, plan_threads
from tests.test_plan_threads import PLAN, WORDING, agent, edit, env, read, resolve, turn  # noqa: F401 (env is a fixture)
from tests.test_review_threads import of, sse

NEW = "chapters/chapter-2.md"
DRAFT = {"mode": "draft", "chapter": NEW, "message": ""}


def write(e, rel, text):
    path = e.st.workspace_dir / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def outline(e, beats):
    edit(e, PLAN, WORDING, "\n".join(f"{i}. {b}" for i, b in enumerate(beats, 1)))


class Model:
    """An endpoint that answers each beat from `replies` (an exception is raised, text is streamed)."""
    model = last_model_used = "m"
    last_usage = {"prompt_tokens": 10, "completion_tokens": 5}

    def __init__(self, *replies, finish="stop", after=None):
        self.replies, self.finish, self.after, self.prompts = list(replies), finish, after, []
        self.last_finish_reason = finish

    def _next(self, system, user):
        self.prompts.append((system, user))
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        if self.after:
            self.after(len(self.prompts))
        return reply

    def generate(self, system_prompt, user_prompt, stream=True, stop_event=None, **_):
        self.stop_event = stop_event
        yield ("chunk", self._next(system_prompt, user_prompt))

    def generate_to_completion(self, system_prompt="", user_prompt="", **_):
        self.prompts.pop()
        return self._next(system_prompt, user_prompt)


def endpoint_draft(e, model, expect=200, **body):
    with patch("api.routers.assist.resolve_simple_assist_client", return_value=model):
        res = e.client.post(f"/api/plans/threads/{e.thread}/turn", json={**DRAFT, "harness": "none", **body})
    assert res.status_code == expect, res.text
    return sse(res.text) if expect == 200 else res.json()["detail"]


# ---------------------------------------------------------------------------
# Reading a plan
# ---------------------------------------------------------------------------

def test_beats_are_the_outlines_top_level_items():
    text = " 1. **The table.** She waits.\n    - He is late.\n 2. He lies.\n\n10. She knows.\n"
    assert plan_draft.outline_beats(text) == ["**The table.** She waits.\n- He is late.", "He lies.", "She knows."]
    assert plan_draft.outline_beats("She waits.\n\nHe lies.") == ["She waits.", "He lies."]
    assert plan_draft.outline_beats("") == []


def test_a_cut_off_beat_ends_at_a_sentence():
    assert plan_draft.to_last_sentence('She sat. "No," he said. Then the') == 'She sat. "No," he said.'
    assert plan_draft.to_last_sentence("no end here") == "no end here"


def test_small_windows_keep_the_story_and_say_what_was_left_out(env):
    plan = f"# P\n\n## Facts\n\nIt is dusk.\n\n## Knowledge\n\n{'k ' * 9000}\n"
    story = "\n\n".join(f"Paragraph {i}. " + "word " * 40 for i in range(80))
    prompt = plan_draft.beat_prompt(plan, ["One", "Two"], 1, story, "", [("styles/a.md", "s " * 9000)], 4096)
    assert prompt.left_out == ["Knowledge", "styles/a.md"]
    assert "It is dusk." in prompt.user and "Paragraph 79." in prompt.user and "Paragraph 0." not in prompt.user
    assert (len(prompt.system) + len(prompt.user)) / 3.5 + prompt.max_tokens <= 4096


def test_an_outline_too_long_for_the_window_is_refused(env):
    with pytest.raises(plan_draft.DraftError, match="too long for this endpoint"):
        plan_draft.beat_prompt("", ["x" * 9000], 0, "", "", [], 4096)


def test_references_are_the_files_the_plan_names(env):
    for rel in ("characters/mara-quill.md", "characters/tom.md", "characters/ines.md", "styles/plain.md",
                "lore/secret.md"):
        write(env, rel, rel)
    with patch("api.services.plan_draft.storage", env.st):
        found = plan_draft.reference_files("Mara argues with Tom.", {"characters/tom.md"}, ["lore/secret.md"])
    assert [rel for rel, _ in found] == ["lore/secret.md", "styles/plain.md", "characters/mara-quill.md"]


# ---------------------------------------------------------------------------
# What may be drafted
# ---------------------------------------------------------------------------

@pytest.fixture(autouse=True)
def draft_storage(env):
    with patch("api.services.plan_draft.storage", env.st), patch("api.services.plan_draft_turn.storage", env.st), \
         patch("api.services.plan_check_turn.storage", env.st):
        yield


def test_only_an_empty_chapter_of_this_conversations_plans_is_drafted(env):
    assert "None of this conversation's plans" in turn(env, expect=400, **{**DRAFT, "chapter": "chapters/01-watch.md"})["detail"]
    unsaved = {"content": "# Two\n\nShe came home.", "active_file": NEW}
    assert "already has text" in turn(env, expect=400, **DRAFT, **unsaved)["detail"]
    write(env, NEW, "# Two\n\nShe came home.\n")
    assert "already has text" in turn(env, expect=400, **DRAFT)["detail"]
    assert read(env, NEW) == "# Two\n\nShe came home.\n"


def test_the_plan_list_says_which_chapters_can_be_drafted(env):
    edit(env, PLAN, "chapter-2", "chapter-2, 01-watch, plans/story-arc.md, ../x.md")

    def to_draft():
        return {p["path"]: p["to_draft"] for p in env.client.get("/api/plans").json()["plans"]}[PLAN]

    assert to_draft() == [NEW]
    write(env, NEW, "# Two\n\nShe came home.\n")
    assert to_draft() == []
    edit(env, PLAN, "Exploring", "Dropped")
    write(env, NEW, "# Two\n")
    assert to_draft() == []


@pytest.mark.parametrize("chapter", ["../outside.md", "plans/story-arc.md", "outputs/x.md"])
def test_a_draft_stays_in_the_story_folders(env, chapter):
    edit(env, PLAN, "chapter-2", chapter)
    turn(env, expect=400, **{**DRAFT, "chapter": chapter})


# ---------------------------------------------------------------------------
# Agent harness
# ---------------------------------------------------------------------------

def test_a_harness_draft_is_told_how_to_write_and_lands_as_a_change_card(env):
    write(env, "prompts/writing-preferences.md", "- Never call the lamp a beacon.\n")
    calls = []
    events = turn(env, agent(lambda: write(env, NEW, "# The letter\n\nDusk.\n")), calls, **DRAFT)
    prompt = calls[0]["prompt"]
    assert f"into `{NEW}`" in prompt and "WHEN YOU WRITE NEW STORY FROM A PLAN" in prompt
    assert "Never call the lamp a beacon." in prompt and calls[0]["mode"] == "edit"
    assert not of(events, "write_warning")
    done = of(events, "thread_done")[0]["turn"]
    assert done["mode"] == "draft" and done["message"] == f"Draft {NEW} from its plan."
    card = of(events, "changeset")[0]["changeset"]
    assert [f["path"] for f in card["files"]] == [NEW]
    resolve(env, card["id"], accept=False)
    assert not (env.st.workspace_dir / NEW).exists()


def test_a_harness_draft_that_also_changes_other_files_is_reported(env):
    def writes():
        write(env, NEW, "# The letter\n\nDusk.\n")
        edit(env, PLAN, "Exploring", "Drafted")

    warning = of(turn(env, agent(writes), **DRAFT), "write_warning")[0]
    assert warning["paths"] == [PLAN] and f"other than {NEW}" in warning["message"]


def test_drafts_get_more_time_than_other_turns(env):
    limits = []
    from api.services import agent_turn
    real = agent_turn.HarnessWatchdog
    with patch("api.services.agent_turn.HarnessWatchdog", side_effect=lambda lim: limits.append(lim) or real(lim)):
        turn(env, **DRAFT)
        turn(env)
    assert limits[0].wall_clock_s == 1800 and limits[0].no_progress_s == 600
    assert limits[1].wall_clock_s == agent_turn.THREAD_WALL_CLOCK_S


# ---------------------------------------------------------------------------
# Endpoint
# ---------------------------------------------------------------------------

def test_an_endpoint_writes_the_chapter_beat_by_beat(env):
    outline(env, ["She finds the letter.", "Tom lies about it."])
    edit(env, PLAN, "## Facts", "## Facts\n\nThe letter is blue.")
    model = Model("# Beat one\n\nThe letter was blue.", "```\nTom shrugged.\n```")
    events = endpoint_draft(env, model, message="Keep it tense.")
    assert read(env, NEW) == "# Chapter 2: The letter\n\nThe letter was blue.\n\nTom shrugged.\n"
    first, second = (user for _, user in model.prompts[:2])
    assert "The letter is blue." in first and "Keep it tense." in first and ">> 1. She finds" in first
    assert "STORY SO FAR:\nThe letter was blue." in second and "the last one" in second
    done = of(events, "thread_done")[0]["turn"]
    assert done["status"] == "ok" and "2 of 2 beats" in done["reply"]
    assert len(of(events, "changeset")) == 1


def test_an_endpoint_draft_keeps_the_chapters_own_heading_and_reject_restores_it(env):
    outline(env, ["She finds the letter."])
    write(env, NEW, "# Two\n")
    events = endpoint_draft(env, Model("It was blue."))
    assert read(env, NEW) == "# Two\n\nIt was blue.\n"
    resolve(env, of(events, "changeset")[0]["changeset"]["id"], accept=False)
    assert read(env, NEW) == "# Two\n"


def test_an_endpoint_needs_an_outline(env):
    edit(env, PLAN, WORDING, "")
    assert "Outline, which is empty" in endpoint_draft(env, Model(), expect=400)


def test_an_endpoint_still_cannot_discuss(env):
    assert "need an agent helper" in endpoint_draft(env, Model(), expect=400, mode="discuss", message="Hello")


def test_drafting_without_an_endpoint_says_so(env):
    outline(env, ["She finds the letter."])
    with patch("api.routers.assist.resolve_simple_assist_client", side_effect=HTTPException(400, "No endpoint.")):
        res = env.client.post(f"/api/plans/threads/{env.thread}/turn", json={**DRAFT, "harness": "none"})
    assert res.status_code == 400


def test_finished_beats_survive_an_error(env):
    outline(env, ["One.", "Two.", "Three."])
    events = endpoint_draft(env, Model("First.", RuntimeError("boom"), RuntimeError("boom")))
    done = of(events, "thread_done")[0]["turn"]
    assert done["status"] == "cut_short" and "1 of 3 beats" in done["reply"] and "stopped early" in done["reply"]
    assert read(env, NEW).endswith("First.\n")


def test_stopping_keeps_whole_beats_only(env):
    outline(env, ["One.", "Two."])
    model = Model("First.", "Second.")
    model.after = lambda n: model.stop_event.set() if n == 2 else None
    done = of(endpoint_draft(env, model), "thread_done")[0]["turn"]
    assert done["status"] == "stopped" and read(env, NEW).endswith("First.\n")


def test_a_window_smaller_than_its_setting_is_retried_with_less(env):
    outline(env, ["One."])
    too_long = RuntimeError("maximum context length is 4096 tokens")
    done = of(endpoint_draft(env, Model(too_long, too_long, "First.")), "thread_done")[0]["turn"]
    assert done["status"] == "ok" and "smaller than its setting" in done["reply"]


def test_text_written_meanwhile_is_not_overwritten(env):
    outline(env, ["One."])
    model = Model("First.", after=lambda n: write(env, NEW, "# Two\n\nMine.\n"))
    events = endpoint_draft(env, model)
    done = of(events, "thread_done")[0]["turn"]
    assert read(env, NEW) == "# Two\n\nMine.\n" and not of(events, "changeset")
    assert done["reply"] == "First." and "was not saved" in done["note"]


# ---------------------------------------------------------------------------
# Chat hands changes over to Edit mode
# ---------------------------------------------------------------------------

def harness_prompt(e, **body):
    seen = {}

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        seen["prompt"] = (argv.stdin_data or b"").decode("utf-8")
        await queue.put(("done", 0))

    with patch("api.services.harness_env.which_harness", return_value="/bin/claude"), \
         patch("api.routers.assist.is_endpoint_configured", return_value=False), \
         patch("api.routers.assist.run_harness", side_effect=fake):
        res = e.client.post("/api/assist/simple", json={"message": "Go on", "harness": "claude-code", **body})
    assert res.status_code == 200
    return seen["prompt"]


def test_only_harness_chat_is_told_about_edit_mode(env):
    assert "Apply in Edit mode" in harness_prompt(env, mode="chat")
    assert "Apply in Edit mode" not in harness_prompt(env, mode="edit")
    system, _, _ = assist._compose_chat_prompts(assist.SimpleAssistRequest(message="Hi"), "Hi")
    assert "Apply in Edit mode" not in system


def test_the_agreed_text_reaches_the_edit_with_its_paragraphs(env):
    prompt = harness_prompt(env, mode="edit", agreed_text="Change it to:\n\nShe sat.\n\nShe stood.")
    assert "AGREED_TEXT" in prompt and "She sat.\n\nShe stood." in prompt
    assert "AGREED_TEXT" not in harness_prompt(env, mode="edit")


def test_edit_mode_gets_drafting_rules_only_when_there_are_plans(env):
    assert "WHEN YOU WRITE NEW STORY FROM A PLAN" in harness_prompt(env, mode="edit")
    for f in (env.st.workspace_dir / "plans").glob("*.md"):
        f.unlink()
    assert "WHEN YOU WRITE NEW STORY FROM A PLAN" not in harness_prompt(env, mode="edit")


def test_chapter_plans_have_the_sections_a_draft_needs():
    from api.services.plan_docs import render_plan
    text = render_plan("T", "chapter", "chapter-9")
    assert [line[3:] for line in text.splitlines() if line.startswith("## ")][:5] == [
        "Purpose", "Background", "Facts", "Knowledge", "Outline"]
    assert plan_threads.MODES == ("discuss", "update", "draft", "redraft", "revise", "interview", "answers")


# ---------------------------------------------------------------------------
# Chapter length
# ---------------------------------------------------------------------------

def set_length(e, value):
    edit(e, PLAN, "- **Length:**", f"- **Length:** {value}")


def test_a_harness_draft_is_given_the_length_as_a_soft_limit(env):
    calls = []
    turn(env, calls=calls, **DRAFT)
    assert "LENGTH: aim" not in calls[0]["prompt"]
    set_length(env, "about 3,500 words")
    turn(env, calls=calls, **DRAFT)
    assert "about 3,500 words" in calls[1]["prompt"] and "up to about 4,000 is fine" in calls[1]["prompt"]


def test_an_endpoint_shares_the_length_between_beats_as_it_goes(env):
    outline(env, ["One.", "Two.", "Three."])
    set_length(env, "300 words")
    model = Model("word " * 150, "word " * 50, "word " * 250)
    done = of(endpoint_draft(env, model), "thread_done")[0]["turn"]
    asked = [next(line for line in user.splitlines() if line.startswith("LENGTH:")) for _, user in model.prompts[:3]]
    assert asked == ["LENGTH: about 100 words", "LENGTH: about 80 words", "LENGTH: about 100 words"]
    assert "longer than the plan's Length of about 300 words" in done["reply"]


def test_an_endpoint_without_a_length_is_not_given_one(env):
    outline(env, ["One."])
    model = Model("It was blue.")
    endpoint_draft(env, model)
    assert "\nLENGTH:" not in model.prompts[0][1]


def test_a_long_beat_gets_room_but_never_more_than_the_window_allows(env):
    roomy = plan_draft.beat_prompt("", ["One"], 0, "", "", [], 32000, 1750)
    assert roomy.max_tokens == 3500 and "LENGTH: about 1,750 words" in roomy.user
    small = plan_draft.beat_prompt("", ["One"], 0, "", "", [], 4096, 1750)
    assert small.max_tokens == 1024 and "LENGTH: about 682 words" in small.user


def test_margin_counts_a_harness_drafts_words(env):
    def draft(text):
        events = turn(env, agent(lambda: write(env, NEW, text), reply="Drafted, about 900 words."), **DRAFT)
        return of(events, "thread_done")[0]["turn"]["reply"]

    assert draft("# The letter\n\nDusk came early.\n\n---\n").endswith("**Counted by Margin:** 3 words.")
    write(env, NEW, "# The letter\n")
    set_length(env, "3,500 words")
    assert draft("# The letter\n\nDusk came.\n").endswith("2 words; the plan's Length is about 3,500.")
    write(env, NEW, "# The letter\n")
    assert "Counted by Margin" not in draft("# The letter\n")
