"""Renaming a plan or a chapter: what follows by itself, and which lines the author is asked about."""
from contextlib import ExitStack
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.services import review_changesets, review_runs
from api.services.file_storage import FileStorageService

ARC = """# Story arc

## Chapters ahead

| Chapter | What happens | Plan |
| --- | --- | --- |
| 0208 | The boat | 0208-plan.md |
| 0210 | The pitch | 0210-plan.md |

cost0208-plan.md0210Mara runs together, 0208Tom too.

## Threads to pay off

- The rope (0208b, 10208, 2026-0208, 0208-notes) is something else.
- The bell rings in 0208, not 0207.

## Decisions

- 2026-01-02: Moved from 0207 to 0208.
"""
PLAN = "# Chapter 0208: the boat\r\n\r\n- **Status:** Agreed\r\n- **Chapters:** 0208\r\n\r\n## Outline\r\n\r\n1. After 0208, she leaves.\r\n"


@pytest.fixture
def env(tmp_path):
    ws = tmp_path / "ws"
    for d in ("plans", "chapters"):
        (ws / d).mkdir(parents=True)
    write = lambda rel, text: (ws / rel).write_bytes(text.encode("utf-8"))
    write("plans/story-arc.md", ARC)
    write("plans/0208-plan.md", PLAN)
    write("plans/0210-plan.md", "# Chapter 0210: the pitch\n\n- **Chapters:** 0210\n- **Affects:** 0208\n")
    write("plans/PLANS.md", "- 0208-plan.md — Chapter 0208: the boat\n- 0210-plan.md — My own words on 0208\n")
    storage = FileStorageService.__new__(FileStorageService)
    storage.base_dir, storage.workspace_dir, storage.outputs_dir = tmp_path, ws, ws / "outputs"
    storage.settings_path = tmp_path / "settings.json"
    storage.settings_path.write_text("{}", encoding="utf-8")
    with ExitStack() as stack:
        for module in ("api.routers.workspace", "api.routers.plans", "api.services.plan_threads",
                       "api.services.review_changesets", "api.services.review_runs"):
            stack.enter_context(patch(f"{module}.storage", storage))
        env = type("Env", (), {})()
        env.ws, env.client, env.write = ws, TestClient(app), write
        env.read = lambda rel: (ws / rel).read_bytes().decode("utf-8")
        yield env


def rename(env, path, name):
    res = env.client.patch(f"/api/workspace/files/{path}", json={"name": name})
    assert res.status_code == 200, res.text
    return res.json()


def test_a_renamed_plan_takes_its_title_chapter_and_index_line_with_it(env):
    res = rename(env, "plans/0208-plan.md", "0209-plan.md")
    assert env.read("plans/0209-plan.md") == PLAN.replace("Chapter 0208", "Chapter 0209").replace("** 0208", "** 0209")
    assert env.read("plans/PLANS.md").splitlines()[:2] == [
        "- 0209-plan.md — Chapter 0209: the boat", "- 0210-plan.md — My own words on 0208"]
    arc = env.read("plans/story-arc.md")
    assert arc == ARC.replace("0208-plan.md", "0209-plan.md")
    assert sorted(res["updated_plans"]) == ["plans/0209-plan.md", "plans/story-arc.md"] and not res["follow_up"]["note"]


def test_mentions_are_offered_and_only_the_chosen_ones_change(env):
    mentions = rename(env, "plans/0208-plan.md", "0209-plan.md")["follow_up"]["mentions"]
    assert [(m["path"], m["text"].strip(), m["suggested"]) for m in mentions] == [
        ("plans/0209-plan.md", "1. After 0208, she leaves.", True),
        ("plans/0210-plan.md", "- **Affects:** 0208", True),
        ("plans/story-arc.md", "| 0208 | The boat | 0209-plan.md |", True),
        ("plans/story-arc.md", "cost0209-plan.md0210Mara runs together, 0208Tom too.", True),
        ("plans/story-arc.md", "- The bell rings in 0208, not 0207.", True),
        ("plans/story-arc.md", "- 2026-01-02: Moved from 0207 to 0208.", False),
    ]
    env.write("plans/0210-plan.md", "# Rewritten meanwhile\n")
    chosen = [{k: m[k] for k in ("path", "line", "text")} for m in mentions if m["suggested"]]
    body = {"old_path": "plans/0208-plan.md", "new_path": "plans/0209-plan.md", "mentions": chosen}
    res = env.client.post("/api/plans/mentions", json=body).json()
    assert res == {"updated_plans": ["plans/0209-plan.md", "plans/story-arc.md"], "skipped": 1}
    arc = env.read("plans/story-arc.md")
    assert "| 0209 | The boat |" in arc and "rings in 0209, not 0207" in arc and "0209Tom" in arc
    assert "(0208b, 10208, 2026-0208, 0208-notes)" in arc and "from 0207 to 0208." in arc
    assert env.read("plans/0209-plan.md").endswith("1. After 0209, she leaves.\r\n")
    assert env.read("plans/0210-plan.md") == "# Rewritten meanwhile\n"


def test_a_plan_whose_chapter_is_written_stays_with_it(env):
    env.write("chapters/0208.md", "# Boat\n")
    res = rename(env, "plans/0208-plan.md", "0209-plan.md")
    assert env.read("plans/0209-plan.md") == PLAN and res["follow_up"]["mentions"] == []
    assert "chapters/0208.md already exists" in res["follow_up"]["note"]
    assert "0209-plan.md" in env.read("plans/story-arc.md")

    # Renaming the chapter as well brings the rest along
    res = rename(env, "chapters/0208.md", "0209-the-boat.md")
    assert "- **Chapters:** 0209-the-boat\r\n" in env.read("plans/0209-plan.md")
    title = res["follow_up"]["mentions"][0]
    assert title["text"] == "# Chapter 0208: the boat"
    env.client.post("/api/plans/mentions", json={"old_path": "chapters/0208.md", "new_path": "chapters/0209-the-boat.md",
                                                 "mentions": [title]})
    assert "- 0209-plan.md — Chapter 0209: the boat" in env.read("plans/PLANS.md")


def test_a_rename_that_keeps_the_number_asks_nothing(env):
    env.write("chapters/0208.md", "# Boat\n")
    assert rename(env, "chapters/0208.md", "0208-the-boat.md")["follow_up"]["mentions"] == []
    assert rename(env, "plans/0210-plan.md", "pitch.md")["follow_up"]["mentions"] == []
    assert "| pitch.md |" in env.read("plans/story-arc.md")
    assert "- **Chapters:** 0210\n" in env.read("plans/pitch.md")


def test_a_plan_with_an_ordinary_name_changes_only_as_a_file_name(env):
    env.write("plans/letter.md", "# The letter\n")
    env.write("plans/story-arc.md", "The letter: see letter.md, plans/letter.md, notes/letter.md, love-letter.md.\n")
    assert rename(env, "plans/letter.md", "note.md")["updated_plans"] == ["plans/story-arc.md"]
    assert env.read("plans/story-arc.md") == "The letter: see note.md, plans/note.md, notes/letter.md, love-letter.md.\n"


def test_a_topic_whose_name_starts_with_a_number_is_not_a_chapter(env):
    env.write("plans/0208-ideas.md", "# 0208 ideas\n")
    assert rename(env, "plans/0208-ideas.md", "0209-ideas.md")["follow_up"]["mentions"] == []
    assert env.read("plans/0209-ideas.md") == "# 0208 ideas\n"


@pytest.mark.parametrize("written", [False, True])
def test_a_chapter_with_a_longer_name_than_its_plan(env, written):
    env.write("plans/0208-plan.md", "# The boat\n\n- **Chapters:** 0208-the-boat, 0210\n")
    if written:
        env.write("chapters/0208-the-boat.md", "# Boat\n")
    note = rename(env, "plans/0208-plan.md", "0209-plan.md")["follow_up"]["note"]
    assert bool(note) == written
    assert f"** {'0208' if written else '0209'}-the-boat, 0210\n" in env.read("plans/0209-plan.md")


def test_an_unnumbered_chapter_plan_follows_by_its_whole_name(env):
    env.write("plans/the-letter-plan.md", "# The letter\n\n- **Chapters:** the-letter\n")
    rename(env, "plans/the-letter-plan.md", "the-note-plan.md")
    assert env.read("plans/the-note-plan.md") == "# The letter\n\n- **Chapters:** the-note\n"


@pytest.mark.parametrize("line, found", [
    ("In chapter 2 and Chapter-2.", "In chapter 3 and Chapter-3."),
    (r"See chapter\_2.", r"See chapter\_3."),
    ("Two of 2, chapter 20, chapter-2-old, 2 boats.", None),
])
def test_named_chapters_are_found_in_their_own_form(env, line, found):
    env.write("chapters/chapter-2.md", "# Two\n")
    env.write("plans/story-arc.md", f"# Arc\n\n{line}\n")
    mentions = rename(env, "chapters/chapter-2.md", "chapter-3.md")["follow_up"]["mentions"]
    assert [m["after"] for m in mentions] == ([found] if found else [])


@pytest.mark.parametrize("line, after", [
    ("Chapters 0207-0208, then 0208-0210.", "Chapters 0207-0209, then 0209-0210."),
    ("Affects 0207,0208,0210.", "Affects 0207,0209,0210."),
    ("It ends.0208 begins", "It ends.0209 begins"),
    ("See 0208-the-boat and chapters/0208-the-boat.md.", "See 0209-the-boat and chapters/0209-the-boat.md."),
    ("On 2026-0208, 0208-02-08, 1,0208, 3.0208, notes-0208 and 0208-the-boats.", None),
])
def test_ranges_lists_and_full_names_are_found_but_not_dates_or_other_files(env, line, after):
    env.write("plans/0208-plan.md", "# The boat\n\n- **Chapters:** 0208-the-boat\n")
    env.write("plans/story-arc.md", f"# Arc\n\n{line}\n")
    mentions = [m for m in rename(env, "plans/0208-plan.md", "0209-plan.md")["follow_up"]["mentions"] if m["path"].endswith("arc.md")]
    assert [m["after"] for m in mentions] == ([after] if after else [])
    if after:
        chosen = [{k: m[k] for k in ("path", "line", "text")} for m in mentions]
        env.client.post("/api/plans/mentions", json={"old_path": "plans/0208-plan.md", "new_path": "plans/0209-plan.md",
                                                     "mentions": chosen})
        assert after in env.read("plans/story-arc.md")


@pytest.mark.parametrize("line, after", [
    ("Chapters 1, 2 and 5.", "Chapters 1, 3 and 5."),
    ("Chapters 1-2, chapter 2-4.", "Chapters 1-3, chapter 3-4."),
    ("Chapters 20 and 5, chapter 5 and 2 boats.", None),
])
def test_lists_of_named_chapters(env, line, after):
    env.write("chapters/chapter-2.md", "# Two\n")
    env.write("plans/story-arc.md", f"# Arc\n\n{line}\n")
    mentions = rename(env, "chapters/chapter-2.md", "chapter-3.md")["follow_up"]["mentions"]
    assert [m["after"] for m in mentions] == ([after] if after else [])


def test_one_unreadable_plan_does_not_stop_the_others(env):
    env.write("plans/a.md", "See 0208-plan.md.\n")
    (env.ws / "plans/m.md").write_bytes(b"\xff\xfe 0208")
    env.write("plans/z.md", "See 0208-plan.md. 0208 too.\n")
    res = rename(env, "plans/0208-plan.md", "0209-plan.md")
    assert {"plans/a.md", "plans/z.md", "plans/0209-plan.md"} <= set(res["updated_plans"])
    assert "Chapter 0209" in env.read("plans/0209-plan.md") and env.read("plans/z.md").startswith("See 0209-plan.md.")
    assert "m.md" in res["follow_up"]["note"]
    assert "plans/z.md" in [m["path"] for m in res["follow_up"]["mentions"]]


@pytest.mark.parametrize("chapter", ["chapters/0208.md", "chapters/0208-the-boat.md", "manuscript/0208.md"])
def test_a_plan_that_names_no_chapter_stays_with_a_written_one(env, chapter):
    env.write("plans/0208-plan.md", "# Chapter 0208: boat\n\n- **Chapters:**\n")
    env.write("plans/0210-plan.md", "# Pitch\n\n- **Chapters:** manuscript/0210\n")
    (env.ws / "manuscript").mkdir()
    env.write(chapter, "# Boat\n")
    res = rename(env, "plans/0208-plan.md", "0209-plan.md")
    assert f"{chapter} already exists" in res["follow_up"]["note"] and res["follow_up"]["mentions"] == []
    assert env.read("plans/0209-plan.md").startswith("# Chapter 0208: boat")


@pytest.mark.parametrize("known_by", ["Chapters line", "index"])
def test_chapters_may_be_in_a_folder_of_any_name(env, known_by):
    (env.ws / "manuscript").mkdir()
    env.write("manuscript/0208.md", "# Boat\n")
    if known_by == "index":
        env.write("manuscript/CHAPTERS.md", "- 0208.md — Boat\n")
        env.write("plans/0208-plan.md", "# Boat\n\nIn 0208 she leaves.\n")
    else:
        env.write("plans/0208-plan.md", "# Boat\n\n- **Chapters:** manuscript/0208\n\nIn 0208 she leaves.\n")
    mentions = rename(env, "manuscript/0208.md", "0209.md")["follow_up"]["mentions"]
    assert "In 0209 she leaves." in [m["after"] for m in mentions]


def test_every_mention_is_offered_however_many_there_are(env):
    env.write("plans/story-arc.md", "# Arc\n\n" + "After 0208.\n" * 150)
    mentions = [m for m in rename(env, "plans/0208-plan.md", "0209-plan.md")["follow_up"]["mentions"] if m["path"].endswith("arc.md")]
    assert len(mentions) == 150
    body = {"old_path": "plans/0208-plan.md", "new_path": "plans/0209-plan.md",
            "mentions": [{k: m[k] for k in ("path", "line", "text")} for m in mentions]}
    assert env.client.post("/api/plans/mentions", json=body).json()["skipped"] == 0
    assert "0208" not in env.read("plans/story-arc.md")


def test_undecided_changes_to_a_plan_are_decided_before_it_is_rewritten(env):
    after = ARC.replace("rings in 0208, not 0207", "rings twice in 0208")
    env.write("plans/story-arc.md", after)
    run_id = "rev_rename"
    review_runs.run_dir(run_id).mkdir(parents=True)
    cs = review_changesets.persist_changeset(run_id, "i1", 1, "apply", [
        {"path": "plans/story-arc.md", "kind": "modified", "before": ARC, "after": after}])
    res = env.client.patch("/api/workspace/files/plans/0208-plan.md", json={"name": "0209-plan.md"})
    assert res.status_code == 400 and "story-arc.md are still waiting" in res.json()["detail"]
    assert (env.ws / "plans/0208-plan.md").is_file() and env.read("plans/story-arc.md") == after
    # A rename that leaves that plan alone goes ahead
    env.write("plans/letter.md", "# The letter\n")
    rename(env, "plans/letter.md", "note.md")

    line = next(i for i, text in enumerate(after.split("\n"), 1) if "twice" in text)
    body = {"old_path": "plans/0208-plan.md", "new_path": "plans/0209-plan.md",
            "mentions": [{"path": "plans/story-arc.md", "line": line, "text": after.split("\n")[line - 1]}]}
    assert env.client.post("/api/plans/mentions", json=body).status_code == 400
    review_changesets.resolve_changeset(cs["id"], False, run_id=run_id)
    assert env.read("plans/story-arc.md") == ARC
    rename(env, "plans/0208-plan.md", "0209-plan.md")
    assert "0209-plan.md" in env.read("plans/story-arc.md")


def test_renaming_the_arc_warns_and_other_files_ask_nothing(env):
    assert "story-arc.md again" in rename(env, "plans/story-arc.md", "arc.md")["follow_up"]["note"]
    env.write("notes.md", "0208")
    assert rename(env, "notes.md", "other.md")["follow_up"] == {"note": "", "mentions": []}
    bad = {"old_path": "plans/a-plan.md", "new_path": "plans/b-plan.md", "mentions": []}
    assert env.client.post("/api/plans/mentions", json=bad).status_code == 400


def test_saved_reviews_follow_a_renamed_chapter(env):
    env.write("chapters/0208.md", "# Boat\n")
    review_runs.create_run({"run_id": "rev_boat", "target": "chapters/0208.md"})
    rename(env, "chapters/0208.md", "0311-the-boat.md")
    assert review_runs.get_run("rev_boat")["run"]["target"] == "chapters/0311-the-boat.md"
    listed = env.client.get("/api/plans").json()["plans"]
    assert [p["path"] for p in listed if "chapters/0311-the-boat.md" in p["chapters"]] == ["plans/0208-plan.md"]


def test_a_plan_in_the_way_says_which_line_to_change(env):
    env.write("plans/0208-plan.md", "# Boat\n\n- **Chapters:** 0300\n")
    body = {"title": "Boat", "type": "chapter", "chapter": "chapters/0208.md"}
    res = env.client.post("/api/plans", json=body)
    assert res.status_code == 409
    assert res.json()["detail"] == ("plans/0208-plan.md already exists, but its Chapters line doesn't name this chapter. "
                                    "Add 0208 to that line, then try again.")
    env.write("plans/0208-plan.md", PLAN)
    assert env.client.post("/api/plans", json=body).json()["detail"] == "That plan already exists. Open it from the plans folder."
