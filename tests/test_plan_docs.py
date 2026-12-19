"""Planning documents: creating them, reading them, and keeping them apart from established story."""
import json
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.routers import assist
from api.services import folder_rules, plan_docs
from api.services.file_storage import FileStorageService

ARC_TEXT = "The lighthouse burns down."
PLAN_TEXT = "Mara finds the letter in the lighthouse."


@pytest.fixture
def st(tmp_path):
    ws = tmp_path / "ws"
    (ws / "chapters").mkdir(parents=True)
    (ws / "chapters" / "chapter-1.md").write_text("# One\n\nMara saw the lighthouse.\n", encoding="utf-8")
    (ws / "chapters" / "CHAPTERS.md").write_text("- chapter-1.md — Mara arrives\n", encoding="utf-8")
    storage = FileStorageService.__new__(FileStorageService)
    storage.base_dir, storage.workspace_dir, storage.outputs_dir = tmp_path, ws, ws / "outputs"
    storage.settings_path = tmp_path / "settings.json"
    storage.settings_path.write_text(json.dumps({"ignored_ref_files": [], "pinned_ref_files": []}), encoding="utf-8")
    return storage


@pytest.fixture
def planned(st):
    """A workspace with a story arc and a plan for the unwritten chapter 2."""
    plan_docs.create_plan(st, "Story arc", "arc")
    plan_docs.create_plan(st, "Chapter 2: The letter", "chapter", "chapter-2")
    for name, text in (("story-arc.md", ARC_TEXT), ("chapter-2-plan.md", PLAN_TEXT)):
        path = st.workspace_dir / "plans" / name
        path.write_text(path.read_text(encoding="utf-8") + f"\n{text}\n", encoding="utf-8")
    return st


def read(st, rel):
    return (st.workspace_dir / rel).read_text(encoding="utf-8")


def set_settings(st, **values):
    st.settings_path.write_text(json.dumps({"ignored_ref_files": [], "pinned_ref_files": [], **values}), encoding="utf-8")


# ---------------------------------------------------------------------------
# Creating
# ---------------------------------------------------------------------------

def test_first_plan_creates_folder_and_index(st):
    created = plan_docs.create_plan(st, "Chapter 12:\nThe  letter", "chapter", "chapter-12")
    assert created["path"] == "plans/chapter-12-plan.md"
    assert read(st, "plans/PLANS.md") == "- chapter-12-plan.md — Chapter 12: The letter\n"
    text = read(st, created["path"])
    assert text.startswith("# Chapter 12: The letter\n\n- **Status:** Exploring\n- **Chapters:** chapter-12\n")
    assert "## Must stay true" in text


def test_later_plans_are_appended_to_the_index(planned):
    assert read(planned, "plans/PLANS.md").splitlines() == [
        "- story-arc.md — Story arc", "- chapter-2-plan.md — Chapter 2: The letter"]


@pytest.mark.parametrize("title,plan_type,chapter,name", [
    ("Anything", "arc", "", "story-arc.md"),
    ("Who knows the secret?", "topic", "", "who-knows-the-secret.md"),
    ("Plans", "topic", "", "plans-plan.md"),  # would collide with PLANS.md
    ("Chapter 3", "chapter", "", "chapter-3-plan.md"),
    ("The letter", "chapter", "chapters/ch_03.md", "ch-03-plan.md"),
    ("../../escape", "topic", "", "escape.md"),
    ("Café à midi", "topic", "", "café-à-midi.md"),
])
def test_file_names(st, title, plan_type, chapter, name):
    assert plan_docs.create_plan(st, title, plan_type, chapter)["path"] == f"plans/{name}"


def test_endpoint_creates_and_reports_errors(st):
    client = TestClient(app)
    with patch("api.routers.plans.storage", st):
        ok = client.post("/api/plans", json={"title": "Story arc", "type": "arc"})
        assert ok.status_code == 200 and ok.json()["path"] == "plans/story-arc.md"
        before = read(st, "plans/story-arc.md")
        assert client.post("/api/plans", json={"title": "Story arc", "type": "arc"}).status_code == 409
        assert read(st, "plans/story-arc.md") == before
        assert client.post("/api/plans", json={"title": "  ", "type": "topic"}).status_code == 400
        assert client.post("/api/plans", json={"title": "?!", "type": "topic"}).status_code == 400
        assert client.post("/api/plans", json={"title": "x", "type": "other"}).status_code == 422


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("text", [
    "# T\n\n- **Status:** Agreed\n- **Chapters:** chapter_12, chapters/13.md\n\n## Purpose\n- **Status:** Done\n",
    "# T\r\n\r\n* **Status:** Agreed\r\n* **Chapters:** chapter\\_12.md, chapters/13.md\r\n",
    "# T\n\nStatus: Agreed\nChapters: `chapter_12.md`, 13\n",
])
def test_fields_survive_formatting_differences(text):
    plan = plan_docs.parse_plan("plans/x.md", text)
    assert (plan.title, plan.status) == ("T", "Agreed")
    assert plan.chapters == ("chapters/chapter_12.md", "chapters/13.md")


def test_template_round_trips_and_empty_fields_match_nothing():
    plan = plan_docs.parse_plan("plans/x.md", plan_docs.render_plan("X", "chapter"))
    assert plan.status in plan_docs.STATUSES
    assert plan.chapters == () and plan_docs.plans_for_chapter([plan], "") == []


def test_dropped_plans_are_not_matched():
    plan = plan_docs.parse_plan("plans/x.md", "- **Status:** Dropped\n- **Chapters:** a.md\n")
    assert plan_docs.plans_for_chapter([plan], "chapters/a.md") == []


def test_prompt_block_names_the_chapters_plan_and_long_plans(planned):
    ws = planned.workspace_dir
    block = plan_docs.plans_prompt_block(ws, lambda rel: False, "chapters/chapter-2.md")
    assert block.startswith("FUTURE PLANS (not yet written): plans/PLANS.md")
    assert "Plan for chapters/chapter-2.md: plans/chapter-2-plan.md (status: Exploring)" in block
    assert "Longer than suggested" not in block
    (ws / "plans" / "story-arc.md").write_text("word " * 1501, encoding="utf-8")
    assert "plans/story-arc.md (1,501 words; aim for 1,500)" in plan_docs.plans_prompt_block(ws, lambda rel: False)


def test_prompt_block_leaves_long_chapter_plans_alone(planned):
    ws = planned.workspace_dir
    (ws / "plans" / "chapter-2-plan.md").write_text("word " * 3000, encoding="utf-8")
    assert "Longer than suggested" not in plan_docs.plans_prompt_block(ws, lambda rel: False)


@pytest.mark.parametrize("value,expected", [
    ("about 3,500 words", (3500, 4000)),
    ("3500", (3500, 4000)),
    ("3,000 to 3,400; beats 1 to 6 no more than a third", (3000, 3400)),
    ("200", (200, 200)),
    ("short, 12 beats", (0, 0)),
    ("", (0, 0)),
])
def test_length_is_a_soft_limit(value, expected):
    plan = plan_docs.parse_plan("plans/x.md", f"# X\n\n- **Length:** {value}\n")
    assert (plan.length, plan.length_max) == expected


def test_prompt_block_empty_without_plans_or_when_blocked(st, planned):
    assert plan_docs.plans_prompt_block(st.workspace_dir / "chapters", lambda rel: False) == ""
    assert plan_docs.plans_prompt_block(planned.workspace_dir, lambda rel: True) == ""


# ---------------------------------------------------------------------------
# Prompts: edits and chat
# ---------------------------------------------------------------------------

def test_harness_index_leaves_plans_out_and_blocking_applies(planned):
    with patch("api.routers.assist.storage", planned):
        assert "plans" not in assist._workspace_index_line().lower()
        assert "plans/PLANS.md" in assist._plans_block()
        set_settings(planned, ignored_ref_files=["plans/PLANS.md"])
        assert assist._plans_block() == ""


def _planner_prompt(st):
    client = MagicMock(model="m", last_model_used="m", last_usage=None)
    client.generate_to_completion.return_value = '{"context_needed": [], "refined_query": "q"}'
    with patch("api.routers.assist.storage", st), \
         patch("api.routers.assist.resolve_simple_assist_client", return_value=client):
        assist.run_planner("text", "Tighten this")
    return client.generate_to_completion.call_args.kwargs["user_prompt"]


def test_endpoint_planner_is_not_offered_plans(planned):
    prompt = _planner_prompt(planned)
    assert "--- CHAPTERS ---" in prompt and "PLANS" not in prompt


def _writer_prompt(st, context_needed):
    files = [{"path": p, "name": p.split("/")[-1]} for p in
             ("chapters/chapter-1.md", "plans/story-arc.md", "plans/chapter-2-plan.md")]
    with patch("api.routers.assist.storage", st), patch("api.services.context_injector.storage", st):
        return assist.build_generator_prompts("", "t", "", "q", context_needed, files)[0]


def test_loose_names_never_resolve_to_a_plan(planned):
    assert PLAN_TEXT not in _writer_prompt(planned, ["chapter-2-plan.md"])
    assert ARC_TEXT not in _writer_prompt(planned, ["story-arc"])


def test_tagged_and_pinned_plans_are_labelled(planned):
    tagged = _writer_prompt(planned, ["plans/chapter-2-plan.md"])
    assert "--- PLANNED, NOT YET WRITTEN: CHAPTER-2-PLAN ---" in tagged and PLAN_TEXT in tagged
    set_settings(planned, pinned_ref_files=["plans/story-arc.md"])
    pinned = _writer_prompt(planned, [])
    assert "--- PLANNED, NOT YET WRITTEN: STORY-ARC ---" in pinned and ARC_TEXT in pinned


@pytest.mark.parametrize("tagged", [False, True])
def test_endpoint_edit_uses_a_plan_only_when_tagged(planned, tagged):
    """The planner naming a plan is not enough; the author tagging it is."""
    client = MagicMock(model="m", last_model_used="m", last_usage=None)
    client.generate.side_effect = lambda **kw: iter([("content", "ok")])
    plan = {"context_needed": ["plans/story-arc.md"], "refined_query": "q"}
    with patch("api.routers.assist.storage", planned), patch("api.services.context_injector.storage", planned), \
         patch("api.routers.assist.run_planner", return_value=(plan, "", "", "{}", None, "m")), \
         patch("api.routers.assist.resolve_simple_assist_client", return_value=client):
        res = TestClient(app).post("/api/assist/simple", json={
            "message": "Tighten", "mode": "edit", "content": "Some text.", "harness": "none",
            "selected_text": "Some text.",
            "ref_files": [{"path": "plans/story-arc.md"}] if tagged else []})
    assert res.status_code == 200 and client.generate.called
    assert (ARC_TEXT in client.generate.call_args.kwargs["system_prompt"]) is tagged


def test_open_plan_is_labelled_in_chat(planned):
    payload = assist.SimpleAssistRequest(
        message="Thoughts?", content=PLAN_TEXT, active_filename="story-arc.md", active_file_path="plans/story-arc.md")
    with patch("api.routers.assist.storage", planned):
        system, _, _ = assist._compose_chat_prompts(payload, "Thoughts?", include_history=False)
    assert "--- PLANNED, NOT YET WRITTEN: STORY-ARC ---" in system


@pytest.mark.parametrize("mode", ["chat", "edit"])
def test_harness_prompt_describes_plans_separately(planned, mode):
    seen = {}

    async def fake_run(argv, cwd, stop_event, queue, extra_env=None):
        seen["prompt"] = (argv.stdin_data or b"").decode("utf-8")
        await queue.put(("chunk", '{"type":"result","result":"Done."}\n'))
        await queue.put(("done", 0))

    with patch("api.routers.assist.storage", planned), patch("api.routers.assist.run_harness", side_effect=fake_run), \
         patch("api.services.harness_env.which_harness", return_value="/bin/claude"), \
         patch("api.routers.assist.is_endpoint_configured", return_value=False):
        res = TestClient(app).post("/api/assist/simple", json={
            "message": "Next chapter?", "mode": mode, "harness": "claude-code", "session_id": f"plans-{mode}",
            "active_file_path": "chapters/chapter-1.md", "content": "# One\n\nMara saw the lighthouse.\n"})
    assert res.status_code == 200
    index = next(line for line in seen["prompt"].splitlines() if line.startswith("Workspace indexes"))
    assert "plans" not in index
    assert "FUTURE PLANS (not yet written): plans/PLANS.md" in seen["prompt"]


# ---------------------------------------------------------------------------
# Reviews, search, images, export
# ---------------------------------------------------------------------------

def test_reviews_leave_plans_out(planned):
    from api.services import review_service, review_templates, review_threads
    ws = planned.workspace_dir
    roles = review_templates.classify_workspace_folders(ws, set())
    assert roles["reference"] == [] and "plans" in roles["excluded"]
    assert "Not evidence: plans/" in review_templates.folder_roles_summary(roles)
    ranked = review_templates.rank_reference(ws, roles, set(), {"lighthouse": 3}, ["plans/story-arc.md"])
    assert ranked == []
    with patch("api.services.review_service.storage", planned), patch("api.services.review_threads.storage", planned):
        assert "PLANS" not in review_service.load_workspace_manifests()
        assert review_threads.changed_since("2000-01-01T00:00:00") and not any(
            p.startswith("plans/") for p in review_threads.changed_since("2000-01-01T00:00:00"))


def test_review_reference_header_labels_plans():
    assert folder_rules.reference_file_header("lore/a.md") == "--- REFERENCE FILE: lore/a.md ---"
    assert folder_rules.reference_file_header("plans/a.md") == "--- REFERENCE FILE: plans/a.md (PLANNED, NOT YET WRITTEN) ---"


def _mcp(planned):
    import margin_mcp_server as m
    return m, patch.multiple(
        m, get_workspace_dir=lambda: planned.workspace_dir,
        get_margin_settings=lambda: {"ignored_ref_files": []}, is_mcp_enabled=lambda: False)


def test_search_needs_the_plans_folder_named(planned):
    m, patched = _mcp(planned)
    with patched:
        def paths(**kw):
            return {r["path"] for r in json.loads(m.margin_search(query="lighthouse", **kw))["results"]}
        assert paths() == {"chapters/chapter-1.md"}
        assert paths(up_to_chapter="chapters/chapter-1.md") == {"chapters/chapter-1.md"}
        assert paths(folder="plans") == {"plans/story-arc.md", "plans/chapter-2-plan.md"}


def test_mcp_manifests_and_bare_names(planned):
    m, patched = _mcp(planned)
    # An AI helper may still name a plan exactly like the chapter it plans.
    (planned.workspace_dir / "plans" / "chapter-9.md").write_text("Not written.", encoding="utf-8")
    with patched:
        assert "plans" not in m.margin_get_manifests()
        assert "MANIFEST: plans/PLANS.md (PLANNED, NOT YET WRITTEN)" in m.margin_get_manifests("plans")
        assert m._resolve_single_chapter("chapter-9.md") is None
        assert m._resolve_single_chapter("chapter-1").name == "chapter-1.md"
        assert "REFERENCE (PLANNED, NOT YET WRITTEN): plans/story-arc.md" in m._build_reference_context_block(
            ["plans/story-arc.md"])


def test_image_prompts_leave_plans_out():
    from api.services.image_prompt import candidate_files
    files = [{"path": "plans/story-arc.md"}, {"path": "lore/lamp.md"}]
    assert [f["path"] for f in candidate_files(files)] == ["lore/lamp.md"]


def test_selected_plans_export_as_an_appendix(planned):
    from api.services.export_service import load_plan
    plan = load_plan(planned, ["chapters/chapter-1.md"], ["plans/story-arc.md"])
    assert [(g.label, g.title) for g in plan.appendices] == [("Appendix A", "Plans")]


# ---------------------------------------------------------------------------
# Renaming a chapter follows it in the plans' Chapters lines
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("line, expected", [
    ("- **Chapters:** chapter-2", "- **Chapters:** chapter-2-the-letter"),
    ("- **Chapters:** chapter-2.md", "- **Chapters:** chapter-2-the-letter.md"),
    ("- **Chapters:** chapters/chapter-2.md", "- **Chapters:** chapters/chapter-2-the-letter.md"),
    ("- **Chapters:** `chapter-2.md`", "- **Chapters:** `chapter-2-the-letter.md`"),
    ("- **Chapters:** chapter\\-2", "- **Chapters:** chapter-2-the-letter"),
    ("- **Chapters:** chapter-1, chapter-2 , chapter-3", "- **Chapters:** chapter-1, chapter-2-the-letter , chapter-3"),
    ("Chapters: chapter-2", "Chapters: chapter-2-the-letter"),
])
def test_rename_rewrites_the_chapters_entry_in_its_own_form(line, expected):
    text = f"# Plan\n\n- **Status:** Agreed\n{line}\n\n## Outline\n"
    renamed = plan_docs.rename_chapter_in_plan(text, "chapters/chapter-2.md", "chapters/chapter-2-the-letter.md")
    assert renamed == text.replace(line, expected)


def test_rename_leaves_other_text_and_other_chapters_alone():
    text = ("# Plan\r\n\r\n- **Chapters:** chapter-12, book/chapter-2.md\r\n- **Affects:** chapter-2\r\n\r\n"
            "## Outline\r\n- **Chapters:** chapter-2\r\nAfter chapter-2 she leaves.\r\n")
    assert plan_docs.rename_chapter_in_plan(text, "chapters/chapter-2.md", "chapters/two.md") == text


def test_rename_to_another_folder_writes_the_full_path():
    text = "# Plan\n\n- **Chapters:** chapter-2\n"
    renamed = plan_docs.rename_chapter_in_plan(text, "chapters/chapter-2.md", "drafts/chapter-2.md")
    assert renamed == "# Plan\n\n- **Chapters:** drafts/chapter-2.md\n"


def test_renaming_a_chapter_updates_its_plans(planned):
    ws = planned.workspace_dir
    (ws / "chapters" / "chapter-2.md").write_text("# Two\n", encoding="utf-8")
    plan = ws / "plans" / "chapter-2-plan.md"
    other = ws / "plans" / "story-arc.md"
    other_before = other.read_bytes()

    res = planned.rename_input_file("chapters/chapter-2.md", "chapter-2-the-letter")

    assert res["updated_plans"] == ["plans/chapter-2-plan.md"]
    assert "- **Chapters:** chapter-2-the-letter\n" in plan.read_text(encoding="utf-8")
    assert other.read_bytes() == other_before
    linked = plan_docs.plans_for_chapter(plan_docs.load_plans(ws, lambda _p: False),
                                         "chapters/chapter-2-the-letter.md")
    assert [p.path for p in linked] == ["plans/chapter-2-plan.md"]


def test_renaming_an_unplanned_file_changes_no_plans(planned):
    res = planned.rename_input_file("chapters/chapter-1.md", "opening")
    assert res["updated_plans"] == []
