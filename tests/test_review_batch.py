"""The Review fixes window (docs/design/review-automation.md, step 2b): applying several fixes, what
is skipped, and undoing one without touching later edits. The story is invented; no model is called."""
from unittest.mock import patch

import pytest

from api.services import review_batch as batch
from api.services import review_changesets as cs
from api.services import review_runs as rr
from api.services import review_suggest
from tests.test_review_threads import TARGET, env as thread_env  # noqa: F401

SLOW = "The ferry turned slowly in the channel."
AGAIN = "It took its time in turning there."
PARAGRAPHS = [
    "Nobody on the quay spoke. The gulls circled overhead.",
    f"{SLOW} Water slapped the pilings.",
    AGAIN,
    "She sat down heavily on the bench.",
    "“I never liked boats,” she said.",
    "Rain came in from the west.",
    "The lamps were lit.",
    "She counted her change.",
    "The last bell rang.",
]
CHAPTER = "# The Quay\n\n" + "\n\n".join(PARAGRAPHS) + "\n"
BASE = "/api/assist/review/runs/rev_f/fixes"


@pytest.fixture
def env(thread_env):  # noqa: F811
    with patch("api.services.plan_rulings.storage", thread_env.st):
        write(thread_env, CHAPTER)
        yield thread_env


def write(env, text):
    (env.st.workspace_dir / TARGET).write_text(text, encoding="utf-8", newline="\n")


def read(env):
    return (env.st.workspace_dir / TARGET).read_text(encoding="utf-8")


def fix(iid, quote, new="", change="stock_phrase", says=None, **extra):
    out = {"id": iid, "kind": "span", "title": iid, "category": "craft", "severity": "minor", "status": "pending",
           "chapter": TARGET, "exact_quote": quote, "suggested_replacement": new, "change": change, "risk": "low",
           "suggestion_action": "replace" if new else "cut",
           "anchors": [{"file": TARGET, "prefix": "", "exact_quote": quote, "suffix": "", "role": "primary"}], **extra}
    if says:
        out["restates"] = {"file": TARGET, "exact_quote": says, "found": True}
    return out


GULLS = fix("gulls", "circled overhead", "wheeled")
BENCH = fix("bench", "sat down heavily on", "dropped onto")
SPEECH = fix("speech", "never liked boats", "hate boats", risk="medium")


def make_run(env, *issues):
    rr.create_run({"run_id": "rev_f", "template_id": "line-edit", "target": TARGET, "tier": "whole", "status": "complete"})
    rr.save_issues("rev_f", [dict(i) for i in issues], [])


def ticked(issue, **extra):
    return {"issue_id": issue["id"], "risk": issue["risk"], "action": issue["suggestion_action"],
            "exact_quote": issue["exact_quote"], "replacement": issue["suggested_replacement"], **extra}


def apply(env, *issues, status=200, **extra):
    res = env.client.post(f"{BASE}/apply", json={"fixes": [ticked(i, **extra) for i in issues]})
    assert res.status_code == status, res.text
    return res.json()


def undo(env, manifest, status=200):
    res = env.client.post(f"{BASE}/{manifest['id']}/undo")
    assert res.status_code == status, res.text
    return res.json()


def why(out):
    return {s["issue_id"]: s["reason"] for s in out["skipped"]}


def status_of(iid):
    return next(i["status"] for i in rr.get_run("rev_f")["issues"] if i["id"] == iid)


# --- Applying --------------------------------------------------------------------------------------

def test_ticked_fixes_go_in_together_with_a_changeset_each(env):
    make_run(env, GULLS, BENCH, SPEECH)
    out = apply(env, GULLS, BENCH, SPEECH)
    after = CHAPTER.replace("circled overhead", "wheeled").replace("sat down heavily on", "dropped onto") \
        .replace("never liked boats", "hate boats")
    assert read(env) == after and out["skipped"] == []
    assert out["updated_files"] == [{"path": TARGET, "before": CHAPTER, "after": after}]
    assert [m["issue_id"] for m in out["applied"]] == ["gulls", "bench", "speech"]
    assert {m["batch_id"] for m in out["applied"]} == {out["batch_id"]}
    assert all(m["status"] == "accepted" and len(m["files"][0]["hunks"]) == 1 for m in out["applied"])
    assert {i["status"] for i in out["issues"]} == {"applied"} == {status_of("gulls"), status_of("speech")}


def test_one_fix_per_paragraph(env):
    second = fix("quiet", "Nobody on the quay spoke.", "The quay was still.", risk="medium")
    make_run(env, GULLS, second)
    out = apply(env, GULLS, second)
    assert why(out) == {"quiet": batch.SAME_PARAGRAPH} and status_of("quiet") == "pending"
    assert apply(env, second)["skipped"] == []  # the next batch takes it


def test_a_fix_is_checked_against_what_the_ones_before_it_left(env):
    """Either line can go because the other says it. Once one has, the other can't."""
    first = fix("first", f"{SLOW} ", change="restated", says=AGAIN)
    second = fix("second", AGAIN, change="restated", says=SLOW)
    make_run(env, first, second)
    out = apply(env, first, second)
    assert [m["issue_id"] for m in out["applied"]] == ["first"]
    assert "High risk now" in why(out)["second"] and AGAIN in read(env)


@pytest.mark.parametrize("change, reason", [
    (lambda i: i.update(status="dismissed"), batch.CLOSED),
    (lambda i: i.update(suggested_replacement="soared"), batch.REWORDED),
    (lambda i: i.update(suggestion_action="cut"), batch.REWORDED),
    (lambda i: i.update(risk_override="high"), "It is High risk now."),
    (lambda i: i.update(change="rhythm"), "Its risk went up to Medium"),
    (lambda i: i.update(id="other"), batch.GONE),
])
def test_what_changed_since_the_window_opened_is_skipped(env, change, reason):
    issue = {**GULLS}
    change(issue)
    make_run(env, issue, BENCH)
    out = apply(env, GULLS, BENCH)
    assert why(out)["gulls"].startswith(reason) and [m["issue_id"] for m in out["applied"]] == ["bench"]
    assert "circled overhead" in read(env)


def test_a_passage_the_author_changed_is_skipped(env):
    make_run(env, GULLS, BENCH)
    write(env, CHAPTER.replace("circled overhead", "were gone"))
    out = apply(env, GULLS, BENCH)
    assert why(out) == {"gulls": batch.MOVED} and "were gone" in read(env)


def test_the_authors_own_lower_level_counts(env):
    ending = fix("ending", "Rain came in", "Rain blew in", change="rhythm", risk="medium", risk_override="low")
    make_run(env, ending)
    assert apply(env, ending)["skipped"] == []


@pytest.mark.parametrize("fails", ["api.services.review_changesets._atomic_write_json",
                                   "api.services.review_changesets._write_workspace_file"])
def test_a_failed_write_leaves_that_fix_out_and_says_so(env, fails):
    make_run(env, GULLS, BENCH)
    real, calls = getattr(cs, fails.rsplit(".", 1)[1]), []

    def once(*args):
        calls.append(args)
        if len(calls) == 1:
            raise OSError("disk full")
        return real(*args)

    with patch(fails, side_effect=once):
        out = apply(env, GULLS, BENCH)
    assert why(out) == {"gulls": batch.NOT_SAVED} and [m["issue_id"] for m in out["applied"]] == ["bench"]
    assert read(env) == CHAPTER.replace("sat down heavily on", "dropped onto")


def test_nothing_is_written_while_a_thread_is_writing(env):
    make_run(env, GULLS)
    ticket = cs.workspace_write_lease.take("thr", "a thread")
    try:
        assert "conversation" in apply(env, GULLS, status=409)["detail"]
    finally:
        cs.workspace_write_lease.release(ticket)
    assert read(env) == CHAPTER
    apply(env, GULLS)
    assert not cs.workspace_write_lease.is_held()


@pytest.mark.parametrize("text, quote, after", [
    ("One.\n\nTwo.\n\nThree.\n", "Two.", "One.\n\nThree.\n"),
    ("One.\n\nTwo.\n\nThree.\n", "Three.", "One.\n\nTwo.\n"),
    ("One.\n\nTwo.\n", "One.", "Two.\n"),
    ("One. Two.\n\nThree.\n", " Two.", "One.\n\nThree.\n"),
    ("- one\n- two\n- three\n", "two", "- one\n- three\n"),
    ("One.\n\n> Two.\n\nThree.\n", "Two.", "One.\n\nThree.\n"),
    ("One.\n\n*Two.*\n\nThree.\n", "Two.", "One.\n\nThree.\n"),
])
def test_a_cut_leaves_no_empty_paragraph(text, quote, after):
    start = text.index(quote)
    assert batch.splice(review_suggest.Target(TARGET, text, start, start + len(quote)), "") == after


NODS = "Mara waited and she nodded.\n\n1. A rope.\n\nTom asked [her](http://a.b/c) again, and *at last* she nodded.\n\nThe end."
FILLER = "\n\n".join(f"Filler paragraph {n}." for n in range(4))


@pytest.mark.parametrize("before, after, expected", [
    # The words before the passage were rewritten, so its saved context fits only the other place
    ("Mara waited and she nodded.\n\nA rope.\n\nTom asked her again, and at last ", ".\n\nThe end.\n\nFiller",
     "and *at last* she gave in."),
    ("Mara waited and ", ".\n\nA rope.\n\nTom asked her", "Mara waited and she gave in."),
])
def test_a_fix_goes_where_the_window_showed_it(env, before, after, expected):
    write(env, f"{NODS}\n\n{FILLER}\n")
    nod = fix("nod", "she nodded", "she gave in")
    nod["anchors"][0].update(prefix="Tom asked her twice, and at last ", suffix=".")
    make_run(env, nod)
    out = apply(env, {**nod, "risk": "medium"}, beside={"before": before, "after": after})
    assert out["skipped"] == [] and expected in read(env) and read(env).count("she nodded") == 1


def test_a_fix_whose_place_cannot_be_told_is_skipped(env):
    text = f"{NODS}\n\n{FILLER}\n"
    write(env, text)
    nod = fix("nod", "she nodded", "she gave in", risk="medium")
    nod["anchors"][0].update(suffix=".")
    make_run(env, nod)
    assert why(apply(env, nod)) == {"nod": batch.UNSURE}
    assert why(apply(env, nod, beside={"before": "Quite other words", "after": "."})) == {"nod": batch.UNSURE}
    assert read(env) == text


def test_places_move_along_with_the_fixes_before_them(env):
    """The same words in two paragraphs, both fixed, after a cut that moves them."""
    write(env, f"It rained.\n\nMara said she nodded.\n\nTom said she nodded.\n\n{FILLER}\n")
    rain = fix("rain", "It rained.", change="filler", risk="medium")
    one, two = fix("one", "she nodded", "she sat", risk="medium"), fix("two", "she nodded", "she left", risk="medium")
    one["anchors"][0].update(prefix="Mara said ")
    two["anchors"][0].update(prefix="Tom said ")
    make_run(env, rain, one, two)
    beside = {"rain": ("", "Mara said"), "one": ("It rained.\n\nMara said ", ".\n\nTom said she nodded."),
              "two": ("Mara said she nodded.\n\nTom said ", ".\n\nFiller paragraph 0.")}
    fixes = [ticked(i, beside=dict(zip(("before", "after"), beside[i["id"]]))) for i in (rain, one, two)]
    res = env.client.post(f"{BASE}/apply", json={"fixes": fixes}).json()
    assert res["skipped"] == [] and read(env) == f"Mara said she sat.\n\nTom said she left.\n\n{FILLER}\n"


# --- Undoing ---------------------------------------------------------------------------------------

def test_each_fix_can_be_undone_alone(env):
    cut = fix("cut", AGAIN, change="filler")
    make_run(env, GULLS, cut, {**BENCH, "status": "in_discussion"})
    context = {"before": "pilings.", "after": "She sat", "block": True}
    out = apply(env, GULLS, cut, BENCH, cut_context=context)
    gulls, line, bench = out["applied"]
    assert [i.get("cut_context") for i in out["issues"]] == [None, context, None]
    assert AGAIN not in read(env)
    out = undo(env, line)
    assert AGAIN in read(env) and "wheeled" in read(env) and "dropped onto" in read(env)
    assert out["conflict"] is None and out["changeset"]["status"] == "rejected" and out["issues"][0]["status"] == "pending"
    assert out["issues"][0]["cut_context"] is None
    undo(env, bench)
    assert status_of("bench") == "in_discussion"
    undo(env, gulls)
    assert read(env) == CHAPTER
    assert undo(env, gulls)["updated_files"] == []  # twice is harmless


def test_undo_keeps_edits_made_elsewhere_and_around_a_cut(env):
    cut = fix("cut", AGAIN, change="filler")
    make_run(env, cut)
    line = apply(env, cut)["applied"][0]
    edited = read(env).replace("Water slapped", "Black water slapped").replace("She sat down", "Ada sat down")
    write(env, "# The Quay\n\nA new first line.\n\n" + edited.split("\n\n", 1)[1])
    assert undo(env, line)["conflict"] is None
    assert f"Black water slapped the pilings.\n\n{AGAIN}\n\nAda sat down" in read(env) and "A new first line." in read(env)


def test_undo_never_overwrites_a_paragraph_edited_since(env):
    make_run(env, GULLS)
    gulls = apply(env, GULLS)["applied"][0]
    write(env, read(env).replace("wheeled", "wheeled and screamed"))
    before = read(env)
    out = undo(env, gulls)
    assert out["conflict"] == {"now": "Nobody on the quay spoke. The gulls wheeled and screamed.", "before": PARAGRAPHS[0]}
    assert read(env) == before and status_of("gulls") == "applied" and out["changeset"]["status"] == "accepted"
    write(env, CHAPTER)  # put back by hand: nothing left to write, and the finding is open again
    assert undo(env, gulls)["conflict"] is None and status_of("gulls") == "pending"


def test_undo_of_a_cut_stops_when_something_was_written_in_its_place(env):
    cut = fix("cut", AGAIN, change="filler")
    make_run(env, cut)
    line = apply(env, cut)["applied"][0]
    write(env, read(env).replace("\n\nShe sat down", "\n\nIt barely moved.\n\nShe sat down"))
    out = undo(env, line)
    assert out["conflict"] == {"now": "It barely moved.", "before": AGAIN} and AGAIN not in read(env)


def test_neighbouring_paragraphs_are_not_both_cut(env):
    one, two = fix("one", AGAIN, change="filler"), fix("two", "She sat down heavily on the bench.", change="filler")
    make_run(env, one, two)
    assert why(apply(env, one, two)) == {"two": batch.NEXT_TO_CUT}


def test_a_neighbour_of_a_cut_can_be_changed_with_it(env):
    cut = fix("cut", AGAIN, change="filler")
    slow = fix("slow", "Water slapped", "Water knocked at")
    make_run(env, slow, cut, BENCH)
    applied = apply(env, slow, cut, BENCH)["applied"]
    assert len(applied) == 3
    for manifest in (applied[1], applied[0], applied[2]):
        assert undo(env, manifest)["conflict"] is None
    assert read(env) == CHAPTER


def test_an_undo_follows_a_renamed_chapter(env):
    make_run(env, GULLS)
    gulls = apply(env, GULLS)["applied"][0]
    moved = env.st.workspace_dir / "chapters/02-moved.md"
    (env.st.workspace_dir / TARGET).rename(moved)
    undo(env, gulls, status=404)
    cs.record_rename_in_changesets(TARGET, "chapters/02-moved.md")
    undo(env, gulls)
    assert moved.read_text(encoding="utf-8") == CHAPTER


def test_only_the_batchs_own_undo_can_take_a_fix_out(env):
    make_run(env, GULLS)
    gulls = apply(env, GULLS)["applied"][0]
    res = env.client.post(f"/api/assist/review/changesets/{gulls['id']}/resolve", json={"accept": False})
    assert res.status_code == 400 and "wheeled" in read(env)
    assert env.client.post(f"{BASE}/cs_nothing/undo").status_code == 404
    assert env.client.post(f"{BASE}/..%2Fx/undo").status_code in (400, 404)


def test_undo_among_identical_paragraphs(env):
    write(env, f"Go.\n\nNo.\n\nNo.\n\nNo.\n\n{FILLER}\n")
    after = f"Go.\n\nNo.\n\nNever.\n\nNo.\n\n{FILLER}\n"
    make_run(env, GULLS)
    manifest = cs.apply_fix("rev_f", "gulls", TARGET, read(env), after, {"batch_id": "bat_x"})
    write(env, f"Go.\n\nNever.\n\nStop.\n\nNo.\n\n{FILLER}\n")
    assert undo(env, manifest)["conflict"] is None
    assert read(env) == f"Go.\n\nNo.\n\nStop.\n\nNo.\n\n{FILLER}\n"


@pytest.mark.parametrize("fails", ["api.services.review_runs._store_issues",
                                   "api.services.review_changesets._write_workspace_file",
                                   "api.services.review_changesets._atomic_write_json"])
def test_an_undo_that_fails_changes_nothing_and_can_be_tried_again(env, fails):
    make_run(env, GULLS)
    gulls = apply(env, GULLS)["applied"][0]
    fixed = read(env)
    module, name = (rr if "review_runs" in fails else cs), fails.rsplit(".", 1)[1]
    real, calls = getattr(module, name), []

    def once(*args):
        calls.append(args)
        if len(calls) == 1:
            raise PermissionError("in use")
        return real(*args)

    with patch(fails, side_effect=once):
        undo(env, gulls, status=500)
    assert read(env) == fixed and status_of("gulls") == "applied"
    out = undo(env, gulls)
    assert out["updated_files"] and read(env) == CHAPTER and status_of("gulls") == "pending"
