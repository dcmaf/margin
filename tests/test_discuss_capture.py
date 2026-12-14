"""A Discuss turn must not record the author's own saves as the agent's edits (and Reject must not delete them)."""
import pytest

from api.services import review_changesets as cs
from api.services import review_runs
from api.services import save_journal
from api.services.file_storage import FileStorageService

from tests.test_review_threads import (  # noqa: F401  (env is a fixture)
    CHAPTER, TARGET, claude_line, claude_text, env, of, post_thread,
)

ORIGINAL = "Para one.\n\nPara two.\n"
AGENT_TEXT = "Para one.\n\nPara two, rewritten by the agent.\n"
AUTHOR_TEXT = "Para one, typed by the author.\n\nPara two.\n"
BOTH_TEXT = "Para one, typed by the author.\n\nPara two, rewritten by the agent.\n"


@pytest.fixture
def ws(tmp_path, monkeypatch):
    fs = FileStorageService(str(tmp_path))
    fs.workspace_dir = tmp_path
    fs.outputs_dir = tmp_path / "outputs"
    monkeypatch.setattr(review_runs, "storage", fs)
    monkeypatch.setattr(cs, "storage", fs)
    (tmp_path / "chapters").mkdir()
    (tmp_path / "chapters" / "01.md").write_text(ORIGINAL, encoding="utf-8")
    (tmp_path / "chapters" / "02.md").write_text("Second chapter.\n", encoding="utf-8")
    review_runs.run_dir("rev_dc").mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(cs, "workspace_write_lease", cs.WorkspaceWriteLease())
    return fs, tmp_path, "rev_dc"


def author_saves(fs, rel, text):
    fs.update_input_file(rel, text)


def agent_writes(root, rel, text):
    (root / rel).write_text(text, encoding="utf-8")


def discuss_capture(cap, run_id, **kw):
    return cap.capture_after(run_id, "iss_1", 1, "discuss", exclude_own_saves=True, **kw)


def test_author_save_alone_makes_no_changeset(ws):
    fs, root, run_id = ws
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()
    author_saves(fs, "chapters/01.md", AUTHOR_TEXT)
    assert discuss_capture(cap, run_id) is None


def test_agent_write_is_captured_and_reject_restores_the_original(ws):
    fs, root, run_id = ws
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()
    agent_writes(root, "chapters/01.md", AGENT_TEXT)
    manifest = discuss_capture(cap, run_id)
    assert manifest and [f["path"] for f in manifest["files"]] == ["chapters/01.md"]
    cs.resolve_changeset(manifest["id"], accept=False, run_id=run_id)
    assert (root / "chapters" / "01.md").read_text(encoding="utf-8") == ORIGINAL


def test_files_the_author_creates_or_stages_are_not_the_agents(ws):
    fs, root, run_id = ws
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()
    fs.create_input_file("chapters", "03.md", "")
    fs.create_input_file("chapters", "04.md", "Planned scene.")
    fs.stage_file("chapters/01.md", AUTHOR_TEXT)
    assert "typed by the author" in (root / "chapters" / "01.md").read_text(encoding="utf-8")
    assert discuss_capture(cap, run_id) is None


def test_author_save_then_agent_write_rejects_only_the_agents_text(ws):
    fs, root, run_id = ws
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()
    author_saves(fs, "chapters/01.md", AUTHOR_TEXT)
    agent_writes(root, "chapters/01.md", BOTH_TEXT)
    manifest = discuss_capture(cap, run_id)
    assert manifest["files"][0]["kind"] == "modified"
    cs.resolve_changeset(manifest["id"], accept=False, run_id=run_id)
    assert (root / "chapters" / "01.md").read_text(encoding="utf-8") == AUTHOR_TEXT


def test_author_saves_one_file_while_the_agent_writes_another(ws):
    fs, root, run_id = ws
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()
    author_saves(fs, "chapters/01.md", AUTHOR_TEXT)
    agent_writes(root, "chapters/02.md", "Second chapter, agent version.\n")
    manifest = discuss_capture(cap, run_id)
    assert [f["path"] for f in manifest["files"]] == ["chapters/02.md"]


def test_overlapping_lease_records_only_reported_paths(ws):
    fs, root, run_id = ws
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()
    ticket = cs.workspace_write_lease.take("other", "Other issue")  # a Propose turn starts
    agent_writes(root, "chapters/01.md", "Written by the other turn.\n")
    agent_writes(root, "chapters/02.md", "Written by this agent.\n")
    manifest = discuss_capture(cap, run_id, written_paths=[str(root / "chapters" / "02.md")])
    assert [f["path"] for f in manifest["files"]] == ["chapters/02.md"]
    cs.workspace_write_lease.release(ticket)


def test_lease_finished_during_the_turn_still_counts_as_overlap(ws):
    fs, root, run_id = ws
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()
    ticket = cs.workspace_write_lease.take("other", "Other issue")
    cs.workspace_write_lease.release(ticket)
    agent_writes(root, "chapters/01.md", "Written by someone.\n")
    assert discuss_capture(cap, run_id, written_paths=["chapters\\02.md"]) is None


def test_finished_propose_changeset_is_excluded_from_a_discuss_capture(ws):
    fs, root, run_id = ws
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()
    cs.persist_changeset(run_id, "iss_2", 1, "propose",
                         [{"path": "chapters/01.md", "kind": "modified", "before": ORIGINAL, "after": AGENT_TEXT}])
    agent_writes(root, "chapters/01.md", AGENT_TEXT)
    assert discuss_capture(cap, run_id) is None


def test_propose_capture_still_records_everything(ws):
    fs, root, run_id = ws
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()
    author_saves(fs, "chapters/01.md", AUTHOR_TEXT)
    manifest = cap.capture_after(run_id, "iss_1", 1, "propose")
    assert [f["path"] for f in manifest["files"]] == ["chapters/01.md"]


def test_journal_is_bounded_and_keyed_by_resolved_path(tmp_path):
    start = save_journal.mark()
    for i in range(save_journal.MAX_PATHS + 10):
        save_journal.record(tmp_path / f"f{i}.md", "x")
    assert save_journal.last_since(tmp_path / "f0.md", start) is None
    assert save_journal.last_since(tmp_path / "sub" / ".." / f"f{save_journal.MAX_PATHS + 9}.md", start) == "x\n"
    assert save_journal.last_since(tmp_path / "f5.md", save_journal.mark()) is None


def test_discuss_turn_does_not_report_the_authors_save(env):
    env.make_run()
    target = env.st.workspace_dir / TARGET

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        env.st.update_input_file(TARGET, CHAPTER + "\nThe author kept typing.\n")  # autosave mid-turn
        await queue.put(("chunk", claude_text("Try the carpet.")))
        await queue.put(("done", 0))

    _, events = post_thread(env, fake)
    assert of(events, "thread_done")[0]["turn"]["status"] == "ok"
    assert not of(events, "changeset") and not of(events, "write_warning")
    assert "kept typing" in target.read_text(encoding="utf-8")


@pytest.mark.parametrize("mode,agent", [("discuss", "plan"), ("propose", "build"), ("apply", "build")])
def test_opencode_writing_turns_use_its_editing_agent(env, mode, agent):
    """OpenCode's `plan` agent is read-only, so a Propose turn run with it could never edit a file."""
    env.make_run()
    argvs = []

    async def fake(argv, cwd, stop_event, queue, extra_env=None):
        argvs.append(list(argv))
        await queue.put(("done", 0))

    res, _ = post_thread(env, fake, harness="opencode", mode=mode)
    assert res.status_code == 200
    assert argvs[0][argvs[0].index("--agent") + 1] == agent
