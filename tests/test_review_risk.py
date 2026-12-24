"""Risk labels (docs/design/review-automation.md, step 2a): the level of a suggested fix, what raises
it, and that it follows the wording the author would apply. The story is invented."""
import itertools
from unittest.mock import patch

import pytest

from api.services import review_risk as risk
from api.services import review_runs as rr
from api.services.review_history import SettledIssue
from tests.test_review_pipeline_3a import env  # noqa: F401  (a fixture)
from tests.test_review_suggest import (
    FILE, GULLS, Agent, answer, by_quote, issue_at, review, saved_run, story, with_agent, write_suggestion,  # noqa: F401
)

SAID = "The ferry turned slowly in the channel."
TEXT = (
    "# The Quay\n\n"
    "Tomas had missed the ferry before. Ada Brandt had not.\n\n"
    "***\n\n"
    f"{SAID} It was very slow. Ada watched the wake spread out behind it.\n\n"
    "It was a slow ferry, all told.\n\n"
    "“I never liked boats,” Ada said. She sat down heavily.\n\n"
    "The ferry was slow in turning. Nobody on the quay spoke. Nobody moved.\n\n"
    "— Get in, called the pilot.\n\n"
    "'Don't wait for me,' he said, and meant it.\n\n"
    "The naked bulb swung over the ticket desk.\n\n"
    "Rain came in from the west.\n\n"
    "She counted her change.\n\n"
    "The last bell rang.\n"
)


def explicit(text):
    return "naked" in text.lower()


def level(quote, new="", change="stock_phrase", *, says=None, text=TEXT, settled=(), target=FILE, **issue):
    start = text.index(quote)
    fields = {"suggestion_action": "replace" if new else "cut", "suggested_replacement": new, "change": change, **issue}
    if says is not None:
        fields["restates"] = {"file": FILE, "exact_quote": says, "found": True}
    out = risk.assess(risk.Fix(fields, FILE, text, start, start + len(quote), target), explicit, settled)
    assert out["risk"] == "low" or out["risk_reasons"]
    return out["risk"], " / ".join(out["risk_reasons"])


@pytest.mark.parametrize("change,expected", [
    ("grammar", "low"), ("stock_phrase", "low"), ("filler", "low"), ("rhythm", "medium"), ("voice", "medium"),
    ("image", "medium"), ("dialogue", "medium"), ("fact", "medium"), ("motive", "high"), ("structure", "high"),
    ("", "high"), ("restated", "high"),
])
def test_the_kind_of_change_sets_the_starting_level(change, expected):
    assert level("spread out", "widened", change)[0] == expected


@pytest.mark.parametrize("quote,says,expected,why", [
    ("It was very slow. ", SAID, "low", "right beside it"),
    ("It was a slow ferry, all told.", SAID, "low", "right beside it"),
    ("The ferry was slow in turning. ", SAID, "medium", "in the scene"),
    ("It was very slow. ", "Tomas had missed the ferry before.", "high", "another scene"),
    ("It was very slow. ", "The boat was late again.", "high", "weren't found"),
    ("It was very slow. ", "It was very slow.", "high", "weren't found"),   # only the passage itself
    ("It was very slow. ", "the", "high", "not what"),
    ("“I never liked boats,” ", "It was a slow ferry", "medium", "dialogue"),
])
def test_the_level_of_a_repeat_is_its_distance_from_the_original(quote, says, expected, why):
    got, reasons = level(quote, change="restated", says=says)
    assert got == expected and why in reasons, reasons
    # Calling it something safer doesn't hide what it repeats
    assert risk.LEVELS.index(level(quote, change="filler", says=says)[0]) >= risk.LEVELS.index(expected)


def test_a_repeat_from_another_file_is_high():
    out = level("It was very slow. ", change="restated", restates={"file": "chapters/00.md", "exact_quote": SAID})
    assert out == ("high", "repeats something from another file")


@pytest.mark.parametrize("quote,new,expected,why", [
    ("never liked boats", "hate boats", "medium", "dialogue"),
    ("Get in", "Climb in", "medium", "dialogue"),
    ("wait for me", "wait up", "medium", "dialogue"),
    ("Nobody moved.", "“Well?” someone said.", "medium", "dialogue"),
    ("She sat down heavily.", "She sat.", "low", ""),
    ("Nobody moved.", "Nobody moved for Tomas.", "medium", "name, number or time"),
    ("Nobody moved.", "Tomas stood still.", "medium", "name, number or time"),
    ("Nobody moved.", "Nobody moved for ten breaths.", "medium", "name, number or time"),
    ("Nobody moved.", "Nobody moved until 6.", "medium", "name, number or time"),
    ("Nobody moved.", "Nobody moved until dusk.", "medium", "name, number or time"),
    ("She sat down heavily.", "Then she sat, and the quay was quiet.", "low", ""),
    ("Ada watched", "Ada saw", "low", ""),
    ("Nobody on the quay spoke. Nobody moved.", "", "medium", "more than one sentence"),
    ("Nobody moved.", "Nobody " + "stirred and " * 21, "medium", "more than 40 words"),
    ("bulb swung", "bulb hung", "high", "explicit"),
    ("Rain came in", "Rain blew in", "high", "end of the chapter"),
    ("She counted her change.", "", "high", "end of the chapter"),
])
def test_what_raises_a_low_risk_fix(quote, new, expected, why):
    got, reasons = level(quote, new)
    assert got == expected and why in reasons, reasons


@pytest.mark.parametrize("quote,new,why", [
    ("Nobody moved.", "Everybody moved.", '"not"'),
    ("Ada watched", "She watched", "drops a name"),
    ("Rain came", "It came", "end of the chapter"),
])
def test_losing_a_name_or_a_not_is_never_low(quote, new, why):
    got, reasons = level(quote, new, "grammar")
    assert got != "low" and why in reasons, reasons


def test_a_lost_number_is_never_low():
    text = TEXT.replace("spread out behind", "spread to the third buoy behind")
    assert level("third", "last", "grammar", text=text) == ("medium", "drops a name, number or time")


def test_wording_from_regenerate_or_refine_is_at_least_medium():
    versions = [{"source": s} for s in ("original", "alternative", "regenerate", "refine")]
    got = [level("spread out", "widened", history=versions, history_index=i)[0] for i in range(4)]
    assert got == ["low", "low", "medium", "medium"]


def settled_at(quote, status="dismissed", file=FILE):
    return SettledIssue(status, "", "", "", file, (quote,), "", "", "", "", {})


def test_other_findings_about_the_passage_and_severity_raise_it():
    ruled = settled_at("Nobody on the quay spoke. Nobody moved.")
    assert level("Nobody moved.", "Nobody stirred.", settled=[ruled]) == ("medium", "you settled an earlier finding here")
    for other in (settled_at(ruled.wordings[0], "applied"), settled_at(ruled.wordings[0], file="chapters/02.md"),
                  settled_at("Ada watched the wake")):
        assert level("Nobody moved.", "Nobody stirred.", settled=[other])[0] == "low"
    assert level("Nobody moved.", "Nobody stirred.", severity="critical")[0] == "medium"
    assert level("Nobody moved.", "Nobody stirred.", severity="critical", settled=[ruled])[0] == "high"
    assert level("Nobody moved.", "Nobody stirred.", target="chapters/02.md")[0] == "high"
    assert level("Nobody moved.", "Nobody stirred.", kind="cross_file")[0] == "high"


def test_something_to_decide_first_is_high():
    assert level("Nobody moved.", "x", "grammar", suggestion_action="discuss") == ("high", "needs a decision first")


def test_no_combination_ends_below_its_kind_of_change():
    places = ["Nobody moved.", "never liked boats", "bulb swung", "Rain came in", "It was very slow. "]
    options = itertools.product(places, ["", "Tomas ran."], risk.STARTING_LEVEL, [None, SAID],
                                ["minor", "major", "critical"], [(), [settled_at("Nobody on the quay spoke. Nobody moved.")]])
    for quote, new, change, says, severity, settled in options:
        got = level(quote, new, change, says=says, severity=severity, settled=settled)[0]
        assert risk.LEVELS.index(got) >= risk.STARTING_LEVEL[change]


# ---------------------------------------------------------------------------
# On the issue
# ---------------------------------------------------------------------------

URL = "/api/assist/review/runs/{}/issues/issue_1"


def test_a_review_labels_each_suggestion_and_only_suggestions(story):  # noqa: F811
    bell, lamps = "The bell rang twice.", "The lamps burned low."
    replies = {GULLS: answer("cut", change="filler"), bell: "No idea.",
               lamps: answer(passage=lamps, revised="The lamps guttered.", change="motive")}
    _, run = review(story, Agent(story, "rev_risk", list(replies), lambda quote, *_: replies[quote]))
    assert by_quote(run, GULLS)["risk"] == "low" and "risk" not in by_quote(run, bell)
    assert by_quote(run, lamps)["risk"] == "high"
    assert by_quote(run, lamps)["risk_reasons"][0] == "touches why someone acts"


def test_new_wording_gets_its_own_level_and_drops_the_authors(story):  # noqa: F811
    saved_run(story, "rev_words", [issue_at(GULLS)])
    agent = Agent(story, "rev_words", [], lambda quote, *_: answer("cut", change="filler"))
    assert with_agent(story, agent, lambda: write_suggestion(story, "rev_words")).json()["issue"]["risk"] == "low"
    url = URL.format("rev_words")

    def send(**fields):
        res = story.client.patch(url, json=fields)
        assert res.status_code == 200
        return res.json()

    assert send(risk_override="high")["risk_override"] == "high"
    cut = rr.get_run("rev_words")["issues"][0]
    same = send(suggested_replacement="", suggestion_action="cut", anchors=cut["anchors"])
    assert (same["risk"], same["risk_override"]) == ("low", "high")   # the UI sends the wording along with other changes
    new = send(suggested_replacement="Tomas said, “Look.”", suggestion_action="replace")
    assert new["risk"] == "medium" and "risk_override" not in new
    both = send(suggested_replacement="The wall was bare.", suggestion_action="replace", risk_override="high")
    assert (both["risk"], both["risk_override"]) == ("low", "high")   # chosen for this wording
    assert send(suggested_replacement="Tomas ran.", risk_override=None)["risk_override"] is None
    assert story.client.patch(url, json={"risk_override": "none"}).status_code == 400
    # Edited and accepted in one patch: the label is for what was applied
    applied = send(status="applied", suggested_replacement="The wall said, “No.”")
    assert applied["risk"] == "medium" and "changes dialogue" in applied["risk_reasons"]


def test_a_thread_that_changes_the_passage_or_severity_changes_the_level(story):  # noqa: F811
    from api.services.review_thread_ops import update_run_issue
    saved_run(story, "rev_thread", [issue_at(GULLS)])
    agent = Agent(story, "rev_thread", [], lambda quote, *_: answer("cut", change="filler"))
    with_agent(story, agent, lambda: write_suggestion(story, "rev_thread"))
    assert update_run_issue("rev_thread", "issue_1", {"diagnosis": "Still flat."})["issue"]["risk"] == "low"
    assert update_run_issue("rev_thread", "issue_1", {"severity": "critical"})["issue"]["risk"] == "medium"
    last = [{"file": FILE, "prefix": "", "exact_quote": "The street stayed empty.", "suffix": "", "role": "primary"}]
    assert update_run_issue("rev_thread", "issue_1", {"anchors": last})["issue"]["risk"] == "high"


def test_a_cut_stops_being_low_when_the_text_it_repeats_is_gone(story):  # noqa: F811
    path = story.st.workspace_dir / FILE
    text = path.read_text(encoding="utf-8")
    path.write_text(text.replace(GULLS, f"{GULLS} The gulls kept wheeling."), encoding="utf-8")
    saved_run(story, "rev_pair", [issue_at(
        "The gulls kept wheeling.", suggestion_action="cut", suggested_replacement="", change="restated", risk="low",
        risk_reasons=[], restates={"file": FILE, "exact_quote": GULLS, "found": True})])

    def shown():
        return story.client.get("/api/assist/review/runs/rev_pair").json()["issues"][0]["risk"]

    assert shown() == "low"
    path.write_text(text.replace(GULLS, "The gulls kept wheeling."), encoding="utf-8")   # the author cut the first
    assert shown() == "high"
    unchanged = story.client.patch(URL.format("rev_pair"), json={"suggested_replacement": "", "suggestion_action": "cut"})
    assert unchanged.json()["risk"] == "high"


@pytest.mark.parametrize("said", ["«I went down» he said.", "„I went down“ he said.", "‘I went down,’ he said."])
def test_every_kind_of_quote_mark_is_dialogue(said):
    assert level("went", "walked", text=TEXT.replace("Nobody moved.", said, 1).replace("Nobody on the quay spoke. ", ""),
                 )[0] == "medium"


def test_an_edit_accepted_after_the_chapter_was_saved_has_no_label(story):  # noqa: F811
    saved_run(story, "rev_late", [issue_at("Already replaced.", risk="low", risk_reasons=[], suggested_replacement="A.")])
    late = story.client.patch(URL.format("rev_late"), json={"status": "applied", "suggested_replacement": "B."}).json()
    assert late["suggested_replacement"] == "B." and "risk" not in late


def test_wording_is_never_stored_without_its_own_level(story):  # noqa: F811
    saved_run(story, "rev_fail", [issue_at(GULLS, risk="low", risk_reasons=[], suggested_replacement="A.")])
    with patch("api.routers.review_runs.relabel", side_effect=OSError("locked")):
        res = story.client.patch(URL.format("rev_fail"), json={"suggested_replacement": "Tomas ran."})
    assert res.status_code == 500 and rr.get_run("rev_fail")["issues"][0]["suggested_replacement"] == "A."
    retried = story.client.patch(URL.format("rev_fail"), json={"suggested_replacement": "Tomas ran."})
    assert retried.json()["risk"] != "low"


def test_a_passage_that_moved_is_high_and_older_suggestions_stay_unlabelled(story):  # noqa: F811
    saved_run(story, "rev_gone", [issue_at("Not in the chapter.", risk="low", suggested_replacement="A.")])
    assert story.client.patch(URL.format("rev_gone"), json={"suggested_replacement": "B."}).json()["risk"] == "high"
    saved_run(story, "rev_old", [issue_at(GULLS, suggested_replacement="A.")])
    assert "risk" not in story.client.patch(URL.format("rev_old"), json={"suggested_replacement": "B."}).json()
