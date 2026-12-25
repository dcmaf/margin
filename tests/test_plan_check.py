"""The check of a new draft against its plan: the checklist, the counts, the repair and the report."""
import asyncio
import json
from unittest.mock import patch

import pytest

from api.services import agent_turn, plan_check as pc, plan_check_turn, review_changesets as cs, review_threads as threads, plan_threads
from api.services.plan_docs import parse_plan
from api.services.plan_draft import section_items
from tests.test_plan_draft import DRAFT, Model, NEW, draft_storage, endpoint_draft, outline, write  # noqa: F401
from tests.test_plan_threads import PLAN, agent, edit, env, read, resolve, turn  # noqa: F401
from tests.test_review_threads import of

STORY = "# The letter\n\nMara found the letter at dusk.\n\nTom lied about it. She said nothing.\n\nShe burned it.\n"
FIXED = STORY.replace("She said nothing.", "“You wrote this,” she said.")
PLAN_TEXT = """# Two
- **Chapters:** chapter-2
- **Length:** about 1,000 words, beats 1 to 2 no more than a third

## Outline
1. She finds the letter.
2. Tom lies about it.
3. She burns it.

## Must stay true
- She never cries.
- Tom doesn't know she saw.

## Background
She already forgave him.
"""


def entry(point, verdict="met", **more):
    return {"id": point, "verdict": verdict, **more}


def answer(*entries, limits=()):
    return "```json\n" + json.dumps({"results": list(entries), "limits": list(limits)}) + "\n```"


BEATS = [entry("beat-1", start="Mara found the letter"), entry("beat-2", start="Tom lied about it"),
         entry("beat-3", start="She burned it")]
SILENT = entry("beat-2", "broken", start="Tom lied about it", quote="She said nothing.", note="Mara doesn't answer him.")


# ---------------------------------------------------------------------------
# Pure parts
# ---------------------------------------------------------------------------

def test_the_checklist_follows_the_plans_sections():
    points = pc.checklist(PLAN_TEXT, style=True, preferences=False)
    assert [p.id for p in points] == ["beat-1", "beat-2", "beat-3", "rule-1", "rule-2", "background", "style"]
    assert points[3].text == "She never cries." and points[3].label == "Must stay true 1"
    assert [p.id for p in pc.askable(points, lambda t: "cries" in t)] == [
        "beat-1", "beat-2", "beat-3", "rule-2", "background", "style"]


def test_the_worst_verdict_counts_and_a_cut_off_answer_is_used_as_far_as_it_goes():
    points = pc.checklist(PLAN_TEXT, True, False)
    parsed = pc.parse_answer(answer(entry("style"), entry("style", "broken", note="One."), entry("style", "broken", note="Two."),
                                    entry("nonsense"), entry("rule-1", "maybe")), points, PLAN_TEXT)
    assert set(parsed.results) == {"style"} and parsed.results["style"].note == "One. Two."
    cut = '{"results": [{"id": "beat-1", "verdict": "met"}, {"id": "beat-2", "verd'
    assert set(pc.parse_answer(cut, points, PLAN_TEXT).results) == {"beat-1"}
    assert pc.parse_answer("I liked it.", points, PLAN_TEXT) is None


def test_a_breach_with_a_made_up_quote_is_only_unclear():
    points = pc.checklist(PLAN_TEXT, False, False)
    found = pc.Answer({"rule-1": pc.Result("broken", "She cries.", "Tears ran down her face")})
    _, results = pc.measure(found, points, parse_plan(PLAN, PLAN_TEXT), STORY)
    assert results["rule-1"].verdict == "unclear" and "may be a mistake" in results["rule-1"].note
    assert results["rule-2"].verdict == "not_checked"


@pytest.mark.parametrize("second,verdict", [(20, "met"), (90, "broken")])
def test_margin_counts_the_beats_a_plan_limits(second, verdict):
    story = f"# T\n\nOne begins {'a ' * 8}\n\n***\n\nTwo begins {'b ' * (second - 2)}\n\nThree begins {'c ' * 98}"
    limit = {"first": 1, "last": 2, "max_share": 0.33, "text": "beats 1 to 2 no more than a third"}
    raw = answer(*(entry(f"beat-{i}", start=f"{w} begins") for i, w in enumerate(("One", "Two", "Three"), 1)),
                 limits=[limit, {**limit, "text": "beats 1 to 2 are short"}])
    points = pc.checklist(PLAN_TEXT, False, False)
    parsed = pc.parse_answer(raw, points, PLAN_TEXT)
    assert len(parsed.limits) == 1, "a limit whose words aren't in the plan is ignored"
    every, results = pc.measure(parsed, points, parse_plan(PLAN, PLAN_TEXT), story)
    assert results["limit-1"].verdict == verdict and f"{second + 10} words" in results["limit-1"].note
    assert every[-1].id == "length" and results["length"].verdict == "met"


def test_each_breach_of_a_point_is_listed_and_one_with_a_made_up_quote_dropped():
    points = [pc.Point("style", "Style guides", "Keep them.")]
    raw = answer(*(entry("style", "broken", quote=q, note=n) for q, n in (
        ("Tears ran down", "Made up."), ("She said nothing.", "Silence."), ("She burned it.", "Fire."))))
    _, results = pc.measure(pc.parse_answer(raw, points, ""), points, parse_plan(PLAN, "# Two\n"), STORY)
    assert [b.note for b in results["style"].breaches] == ["Silence.", "Fire."]
    message = pc.repair_message(NEW, parse_plan(PLAN, "# Two\n"), points, results)
    assert "Silence." in message and "“She burned it.”" in message and "Made up." not in message


def test_breaches_with_the_same_note_are_told_apart_by_their_quotes():
    points = [pc.Point("style", "Style guides", "Keep them.")]
    first = {"style": pc.Result("broken", breaches=(pc.Breach("No similes.", "like a ghost"), pc.Breach("No similes.", "as a church")))}
    text = pc.report(points, first, {"style": pc.Result("met")})
    assert "Style guides: No similes. (“like a ghost”)" in text and "(“as a church”)" in text


def test_a_repaired_point_is_sorted_breach_by_breach():
    before = "She said nothing at all to him. He was sad. The rain fell like tears."
    after = "She looked at him with nothing to say. He was sad. The rain fell like tears."
    first = pc.Result("broken", breaches=(pc.Breach("Her silence is explained.", "She said nothing at all to him."),
                                          pc.Breach("Names his feeling.", "He was sad.")))

    def after_repair(*breaches):
        found = pc.outcome(first, pc.Result("broken", breaches=breaches), before, after)
        return [[b.note for b in group] for group in (found.fixed, found.left, found.late)]

    rain = pc.Breach("A stock simile.", "The rain fell like tears.")
    # Untouched and no longer mentioned isn't fixed; there all along and only now found is a late find
    assert after_repair(rain) == [["Her silence is explained."], ["Names his feeling."], ["A stock simile."]]
    # The new wording is wrong too, so the breach it replaced isn't fixed
    worse = pc.Breach("Her silence is still explained.", "She looked at him with nothing to say.")
    assert after_repair(worse, pc.Breach("Names his feeling.", "He was sad.")) == [
        [], ["Her silence is still explained.", "Names his feeling."], []]


def test_paragraph_breaks_come_back_but_verse_stays_together():
    before = "One. Two.\n\nThree.\n\n*Roses are red*\n*Violets are blue*\n\nFour.\n"
    after = before.replace("One. Two.\n\nThree.", "One.\nThree.")
    assert pc.keep_paragraph_breaks(before, after) == before.replace(" Two.", "")
    verse = before.replace("red*", "gone*")
    assert pc.keep_paragraph_breaks(before, verse) == verse
    assert pc.keep_paragraph_breaks("One. Two.\n\nThree. Four.\n", "One.\nFour.\n") == "One.\n\nFour.\n"


def test_a_limit_is_unclear_when_a_beat_cannot_be_found():
    points = pc.checklist(PLAN_TEXT, False, False)
    found = pc.Answer({"beat-1": pc.Result("met", start="Mara found")}, [pc.Limit(1, 2, 100)])
    assert pc.measure(found, points, parse_plan(PLAN, PLAN_TEXT), STORY)[1]["limit-1"].verdict == "unclear"


def test_a_chapter_that_is_too_long_is_reported_but_not_repaired():
    points = pc.checklist(PLAN_TEXT, False, False)
    every, results = pc.measure(pc.Answer({}), points, parse_plan(PLAN, PLAN_TEXT), "word " * 1300)
    assert results["length"].verdict == "broken" and pc.to_repair(every, results) == []


def test_every_beat_is_found_again_when_the_plan_limits_some():
    points = pc.checklist(PLAN_TEXT, False, False) + [pc.Point("limit-1", "Length of beat 1", "")]
    assert [p.id for p in pc.to_recheck(points, [points[3]], True)] == [
        "beat-1", "beat-2", "beat-3", "rule-1"]
    assert [p.id for p in pc.to_recheck(points, [points[3]], False)] == ["rule-1"]


def test_everything_a_section_says_is_a_point():
    text = ("It is winter,\nand dark.\n\n- The bag is blue.\n  It is torn.\n    - On one side.\n\nThe door is locked.\n\n"
            "**Mara**\n\n- Knows it.\n- Hides it.\n\n### Tom\nHe suspects.\n\nWhat Ines knows:\n1. Nothing.\nAt all.")
    assert section_items(text) == [
        "It is winter, and dark.", "The bag is blue.\nIt is torn.\n- On one side.", "The door is locked.",
        "**Mara** Knows it.", "**Mara** Hides it.", "He suspects.", "What Ines knows: Nothing.\nAt all."]
    assert section_items("") == []
    assert section_items("**Nobody finds it.**\n\n**No storms**\n\nShe waits.\n\n### Tom\n") == [
        "**Nobody finds it.**", "**No storms**", "She waits."]


def test_words_beside_a_dash_are_found_and_counted():
    words = pc.words_of("She woke—slowly—and cried... then--at last--slept. Half-dead.")
    assert len(words) == 10
    assert pc.find_words(words, "and cried") == 3 and pc.find_words(words, "slowly — and") == 2


def test_a_beats_start_survives_a_second_entry_without_one():
    raw = answer(entry("beat-1", start="Mara found"), entry("beat-1", "broken", note="Nobody answers."))
    result = pc.parse_answer(raw, pc.checklist(PLAN_TEXT, False, False), PLAN_TEXT).results["beat-1"]
    assert (result.verdict, result.start, result.note) == ("broken", "Mara found", "Nobody answers.")


# ---------------------------------------------------------------------------
# With an agent harness
# ---------------------------------------------------------------------------

@pytest.fixture(autouse=True)
def check_storage(env):  # noqa: F811
    outline(env, ["She finds the letter.", "Tom lies about it.", "She burns it."])
    with patch("api.services.plan_check_turn.storage", env.st):
        yield


def steps(e, *checks, repair=None, draft=STORY, seen=None):
    """A harness that drafts, answers each check in turn, and repairs."""
    left = list(checks)

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        prompt = (argv.stdin_data or b"").decode("utf-8")
        kind = "check" if "MODE: Check." in prompt else "repair" if "MODE: Repair." in prompt else "draft"
        if seen is not None:
            seen.append((kind, prompt))
        if kind == "check":
            reply = left.pop(0)
            await agent(None, *reply)(argv, cwd, stop_event, queue) if isinstance(reply, tuple) else \
                await agent(reply=reply, session="check")(argv, cwd, stop_event, queue)
        elif kind == "repair":
            await agent(repair, "Fixed.")(argv, cwd, stop_event, queue)
        else:
            await agent(lambda: write(e, NEW, draft), "Drafted.")(argv, cwd, stop_event, queue)
    return fake


def done(events):
    return of(events, "thread_done")[0]["turn"]


def test_a_breach_is_repaired_once_and_lands_in_the_same_change_card(env):  # noqa: F811
    calls, seen = [], []
    events = turn(env, steps(env, answer(BEATS[0], SILENT, BEATS[2]), answer(BEATS[1]),
                             repair=lambda: write(env, NEW, FIXED), seen=seen), calls, **DRAFT)
    assert [kind for kind, _ in seen] == ["draft", "check", "repair", "check"]
    assert [(c.get("resume_id"), c.get("read_only"), c["mode"]) for c in calls[1:]] == [
        (None, True, "chat"), ("sess-1", False, "edit"), (None, True, "chat")]
    assert "Mara doesn't answer him." in seen[2][1] and "- beat-1:" not in seen[3][1]
    cards = of(events, "changeset")
    assert len(cards) == 1 and read(env, NEW) == FIXED
    reply = done(events)["reply"]
    assert reply.startswith("Drafted.") and "all 3 points met" in reply
    assert "**Fixed:** Beat 2: Mara doesn't answer him." in reply and '"results"' not in reply
    assert not any('"results"' in e.get("chunk", "") for e in of(events, "chunk"))
    resolve(env, cards[0]["changeset"]["id"], accept=False)
    assert not (env.st.workspace_dir / NEW).exists()


def test_a_cli_that_is_slow_to_close_does_not_stop_the_check(env):  # noqa: F811
    inner = steps(env, answer(*BEATS))

    async def slow_to_close(*args, **kwargs):
        await inner(*args, **kwargs)
        await asyncio.sleep(0.05)     # a real process is cleaned up after its last output

    assert "all 3 points met" in done(turn(env, slow_to_close, **DRAFT))["reply"]


def test_a_draft_that_meets_its_plan_is_not_touched(env):  # noqa: F811
    seen = []
    events = turn(env, steps(env, answer(*BEATS), seen=seen), **DRAFT)
    assert [kind for kind, _ in seen] == ["draft", "check"]
    assert "all 3 points met" in done(events)["reply"]


def test_what_a_repair_leaves_broken_is_reported(env):  # noqa: F811
    events = turn(env, steps(env, answer(BEATS[0], SILENT, BEATS[2]), answer(SILENT),
                             repair=lambda: write(env, NEW, STORY.replace("burned", "tore up"))), **DRAFT)
    reply = done(events)["reply"]
    assert "2 of 3 points met" in reply and "**Not fixed:** Beat 2" in reply


def test_a_breach_found_only_on_the_second_look_is_not_called_unfixed(env):  # noqa: F811
    write(env, PLAN, PLAN_TEXT.replace("- **Length:** about 1,000 words, beats 1 to 2 no more than a third\n", ""))
    spelled, late = [entry("background", "broken", quote=q, note=n) for q, n in (
        ("She said nothing.", "Her silence is explained."), ("She burned it.", "The burning gives her motive away."))]
    events = turn(env, steps(env, answer(*BEATS, entry("rule-1"), entry("rule-2"), spelled), answer(late),
                             repair=lambda: write(env, NEW, FIXED)), **DRAFT)
    reply = done(events)["reply"]
    assert "**Fixed:** Background: Her silence is explained." in reply and "5 of 6 points met" in reply
    assert "**Found only on the second look, so nothing has been changed:** Background: The burning" in reply
    assert "Not fixed" not in reply


def test_a_paragraph_break_the_repair_swallowed_is_put_back(env):  # noqa: F811
    joined = STORY.replace("Tom lied about it. She said nothing.\n\nShe", "Tom lied about it.\nShe")
    events = turn(env, steps(env, answer(BEATS[0], SILENT, BEATS[2]), answer(BEATS[1]),
                             repair=lambda: write(env, NEW, joined)), **DRAFT)
    assert read(env, NEW) == STORY.replace(" She said nothing.", "") and len(of(events, "changeset")) == 1


@pytest.mark.parametrize("reply,reason", [("Looks fine to me.", "couldn't be read"), (("", "s", 1), "exited with code 1")])
def test_a_failed_check_keeps_the_draft_and_says_so(env, reply, reason):  # noqa: F811
    events = turn(env, steps(env, reply), **DRAFT)
    assert done(events)["status"] == "ok" and read(env, NEW) == STORY
    assert "**Not checked against the plan:**" in done(events)["reply"] and reason in done(events)["reply"]
    assert len(of(events, "changeset")) == 1


def test_a_repair_that_throws_the_chapter_away_is_undone(env):  # noqa: F811
    for ruin in (lambda: write(env, NEW, "# The letter\n\nShe burned it.\n"), (env.st.workspace_dir / NEW).unlink):
        events = turn(env, steps(env, answer(SILENT), repair=ruin), **DRAFT)
        assert read(env, NEW) == STORY and "put the draft back" in done(events)["reply"]
        assert "**Not fixed:** Beat 2" in done(events)["reply"]
        resolve(env, of(events, "changeset")[0]["changeset"]["id"], accept=False)


def test_a_repair_that_crashes_does_not_cost_the_draft(env):  # noqa: F811
    inner = steps(env, answer(SILENT))

    async def crash(argv, cwd, stop_event, queue, extra_env=None):
        if "MODE: Repair." in (argv.stdin_data or b"").decode("utf-8"):
            await agent((env.st.workspace_dir / NEW).unlink, "Usage limit.", code=1)(argv, cwd, stop_event, queue)
        else:
            await inner(argv, cwd, stop_event, queue)

    events = turn(env, crash, **DRAFT)
    assert read(env, NEW) == STORY and "put the draft back" in done(events)["reply"]
    assert of(events, "changeset")[0]["changeset"]["files"][0]["path"] == NEW


def test_a_repair_that_could_not_be_checked_again_is_not_called_unfixed(env):  # noqa: F811
    reply = done(turn(env, steps(env, answer(BEATS[0], SILENT, BEATS[2]), "Hm.", repair=lambda: write(env, NEW, FIXED)),
                      **DRAFT))["reply"]
    assert "**Repaired, but not checked again:** Beat 2" in reply and "Not fixed" not in reply
    assert "weren't checked again: the check's answer couldn't be read." in reply


def test_a_check_that_takes_too_long_ends_only_the_check(env):  # noqa: F811
    async def slow(argv, cwd, stop_event, queue, extra_env=None):
        if "MODE: Check." in (argv.stdin_data or b"").decode("utf-8"):
            while not stop_event.is_set():
                await asyncio.sleep(0.01)
            return
        await agent(lambda: write(env, NEW, STORY))(argv, cwd, stop_event, queue)

    with patch.object(plan_check_turn, "CHECK_WALL_CLOCK_S", 0.2):
        events = turn(env, slow, **DRAFT)
    assert done(events)["status"] == "ok" and "it was cut short" in done(events)["reply"]


def test_stopping_the_check_keeps_the_draft(env):  # noqa: F811
    async def stopping(argv, cwd, stop_event, queue, extra_env=None):
        if "MODE: Check." in (argv.stdin_data or b"").decode("utf-8"):
            agent_turn.stop_turn(threads.thread_session_id(env.thread, plan_threads.KEY))
            while not stop_event.is_set():
                await asyncio.sleep(0.01)
            return
        await agent(lambda: write(env, NEW, STORY))(argv, cwd, stop_event, queue)

    events = turn(env, stopping, **DRAFT)
    assert "it was stopped" in done(events)["reply"] and len(of(events, "changeset")) == 1


def test_closing_the_page_during_the_check_keeps_the_card_and_the_turn(env):  # noqa: F811
    async def closing(argv, cwd, stop_event, queue, extra_env=None):
        if "MODE: Check." in (argv.stdin_data or b"").decode("utf-8"):
            await queue.put(("error", asyncio.CancelledError()))
            return
        await steps(env)(argv, cwd, stop_event, queue)

    try:
        turn(env, closing, **DRAFT)
    except BaseException:
        pass
    stored = threads.load_turns(env.thread, plan_threads.KEY)
    assert len(stored) == 1 and stored[0]["reply"].startswith("Drafted.")
    assert "**Not checked against the plan:** it was stopped." in stored[0]["reply"]
    assert [c["id"] for c in cs.list_changesets(env.thread)] == stored[0]["changeset_ids"]


def test_no_check_without_a_draft_or_on_other_turns(env):  # noqa: F811
    seen = []
    assert "gainst the plan" not in done(turn(env, steps(env, draft="# Two\n", seen=seen), **DRAFT))["reply"]
    turn(env, steps(env, seen=seen))
    assert [kind for kind, _ in seen] == ["draft", "draft"]


def test_explicit_plan_text_is_kept_from_a_filtered_harness(env):  # noqa: F811
    edit(env, PLAN, "She burns it.", "She sees his cock.")
    write(env, "prompts/writing-preferences.md", "- Say cock, not member.\n- Keep it plain.\n")
    seen = []
    events = turn(env, steps(env, answer(*BEATS[:2]), seen=seen), endpoint=True, **DRAFT)
    check = next(p for kind, p in seen if kind == "check")
    assert "cock" not in check and "beat-2" in check and "beat-3" not in check
    assert "Keep it plain." in check and "margin_get_sanitized_document" in check
    assert "**Not checked:** Beat 3" in done(events)["reply"]


def test_an_endpoints_explicit_notes_stay_out_of_a_filtered_briefing(env):  # noqa: F811
    note = entry("beat-2", "broken", note="He never shows his cock.")
    endpoint_draft(env, Model("One.", "Two.", "Three.", answer(entry("beat-1"), note)))
    for filtered in (True, False):
        calls = []
        env.st.clear_harness_session(threads.thread_session_id(env.thread, plan_threads.KEY))
        turn(env, calls=calls, endpoint=filtered)
        assert "3 of 3 beats" in calls[0]["prompt"] and ("his cock" in calls[0]["prompt"]) is not filtered


# ---------------------------------------------------------------------------
# With an endpoint
# ---------------------------------------------------------------------------

def test_an_endpoint_draft_is_checked_but_not_changed(env):  # noqa: F811
    write(env, "styles/plain.md", "Never use adverbs.")
    model = Model("Mara found the letter.", "Tom lied. She said nothing.", "She burned it.",
                  answer(entry("beat-1"), entry("beat-2", "broken", note="Mara doesn't answer him."), entry("beat-3"), entry("style")))
    events = endpoint_draft(env, model)
    system, user = model.prompts[-1]
    assert "You check a finished draft" in system and "Tom lied. She said nothing." in user and "Never use adverbs." in user
    reply = done(events)["reply"]
    assert "3 of 3 beats" in reply and "3 of 4 points met" in reply and "**To look at:** Beat 2" in reply
    assert "She said nothing." in read(env, NEW) and len(of(events, "changeset")) == 1


def test_an_endpoint_check_that_fails_keeps_the_draft(env):  # noqa: F811
    events = endpoint_draft(env, Model("One.", "Two.", "Three.", RuntimeError("boom"), RuntimeError("boom")))
    assert done(events)["status"] == "ok" and "Not checked against the plan" in done(events)["reply"]
    assert read(env, NEW).endswith("Three.\n")


def test_a_draft_too_long_for_the_window_says_so(env):  # noqa: F811
    with patch("api.routers.assist.get_active_context_window", return_value=4096):
        reply = done(endpoint_draft(env, Model(*["word " * 1500] * 3)))["reply"]
    assert "don't fit the endpoint's context window" in reply


def test_closing_the_page_during_an_endpoint_check_says_so(env):  # noqa: F811
    async def closing(*_):
        raise asyncio.CancelledError
        yield

    with patch.object(plan_check_turn, "_call_endpoint", closing):
        try:
            endpoint_draft(env, Model("One.", "Two.", "Three."))
        except BaseException:
            pass
    stored = threads.load_turns(env.thread, plan_threads.KEY)
    assert len(stored) == 1 and "**Not checked against the plan:** it was stopped." in stored[0]["reply"]


def test_an_unfinished_endpoint_draft_is_not_checked(env):  # noqa: F811
    reply = done(endpoint_draft(env, Model("One.", RuntimeError("boom"), RuntimeError("boom"))))["reply"]
    assert "gainst the plan" not in reply
