"""A pending change that a later turn (or the author) rewrote is superseded: neither accepted nor
rejected, and resolving its changeset never puts the old text back over the newer edit."""
import pytest

from api.services import review_changesets as cs
from api.services import review_runs
from api.services.file_storage import FileStorageService

ORIGINAL = "Para one.\n\nPara two.\n\nPara three.\n"


@pytest.fixture
def ws(tmp_path, monkeypatch):
    fs = FileStorageService(str(tmp_path))
    fs.workspace_dir = tmp_path
    fs.outputs_dir = tmp_path / "outputs"
    monkeypatch.setattr(review_runs, "storage", fs)
    monkeypatch.setattr(cs, "storage", fs)
    (tmp_path / "chapters").mkdir(parents=True, exist_ok=True)
    (tmp_path / "chapters" / "01.md").write_text(ORIGINAL, encoding="utf-8")
    run_id = "rev_superseded"
    review_runs.run_dir(run_id).mkdir(parents=True, exist_ok=True)
    return tmp_path, run_id


def _turn(root, run_id, turn, text):
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()
    (root / "chapters" / "01.md").write_text(text, encoding="utf-8")
    return cap.capture_after(run_id, "iss_1", turn=turn, mode="propose")


def _disk(root):
    return (root / "chapters" / "01.md").read_text(encoding="utf-8")


def _hunk(manifest, hid="h1"):
    return next(h for h in manifest["files"][0]["hunks"] if h["id"] == hid)


def test_later_turn_supersedes_overlapping_pending_change(ws):
    root, run_id = ws
    first = _turn(root, run_id, 1, "Para one.\n\nPara two, turn one.\n\nPara three.\n")
    _turn(root, run_id, 2, "Para one.\n\nPara two, turn two.\n\nPara three.\n")

    listed = {m["id"]: m for m in cs.list_changesets(run_id)}
    assert listed[first["id"]]["status"] == "superseded"
    assert _hunk(listed[first["id"]])["status"] == "superseded"
    pending_ids = {p["changeset_id"] for p in cs.list_pending_changeset_files()}
    assert first["id"] not in pending_ids
    detail = cs.get_changeset(first["id"], run_id=run_id)
    assert detail["manifest"]["status"] == "superseded"
    assert detail["files"][0]["hunks"][0]["status"] == "superseded"


def test_rejecting_superseded_change_keeps_the_later_turn(ws):
    root, run_id = ws
    first = _turn(root, run_id, 1, "Para one.\n\nPara two, turn one.\n\nPara three.\n")
    _turn(root, run_id, 2, "Para one.\n\nPara two, turn two.\n\nPara three.\n")

    cs.resolve_changeset(first["id"], accept=False, run_id=run_id)
    assert "turn two" in _disk(root)
    assert "Para two.\n" not in _disk(root)


def test_only_the_overwritten_hunk_is_superseded(ws):
    root, run_id = ws
    first = _turn(root, run_id, 1, "Para one, turn one.\n\nPara two.\n\nPara three, turn one.\n")
    _turn(root, run_id, 2, "Para one, turn one.\n\nPara two.\n\nPara three, turn two.\n")

    listed = {m["id"]: m for m in cs.list_changesets(run_id)}[first["id"]]
    assert _hunk(listed, "h1")["status"] == "pending"
    assert _hunk(listed, "h2")["status"] == "superseded"
    assert listed["status"] == "pending"

    cs.resolve_changeset(first["id"], accept=False, run_id=run_id)
    assert _disk(root) == "Para one.\n\nPara two.\n\nPara three, turn two.\n"
    after = {m["id"]: m for m in cs.list_changesets(run_id)}[first["id"]]
    assert _hunk(after, "h1")["status"] == "rejected"
    assert _hunk(after, "h2")["status"] == "superseded"
    assert after["status"] == "rejected"


def test_author_edit_also_supersedes(ws):
    root, run_id = ws
    first = _turn(root, run_id, 1, "Para one.\n\nPara two, turn one.\n\nPara three.\n")
    (root / "chapters" / "01.md").write_text("Para one.\n\nMy own wording.\n\nPara three.\n", encoding="utf-8")

    cs.resolve_changeset(first["id"], accept=True, run_id=run_id)
    assert "My own wording." in _disk(root)
    assert {m["id"]: m for m in cs.list_changesets(run_id)}[first["id"]]["status"] == "superseded"


def test_change_comes_back_when_its_text_is_restored(ws):
    root, run_id = ws
    first = _turn(root, run_id, 1, "Para one.\n\nPara two, turn one.\n\nPara three.\n")
    second = _turn(root, run_id, 2, "Para one.\n\nPara two, turn two.\n\nPara three.\n")

    cs.resolve_changeset(second["id"], accept=False, run_id=run_id)
    assert "turn one" in _disk(root)
    listed = {m["id"]: m for m in cs.list_changesets(run_id)}
    assert listed[first["id"]]["status"] == "pending"
    cs.resolve_changeset(first["id"], accept=False, run_id=run_id)
    assert _disk(root) == ORIGINAL


def test_created_file_rewritten_later_is_superseded(ws):
    root, run_id = ws
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()
    (root / "chapters" / "new.md").write_text("Fresh note.\n", encoding="utf-8")
    first = cap.capture_after(run_id, "iss_1", turn=1, mode="propose")
    (root / "chapters" / "new.md").write_text("Fresh note, rewritten.\n", encoding="utf-8")

    cs.resolve_changeset(first["id"], accept=False, run_id=run_id)
    assert (root / "chapters" / "new.md").is_file()
    assert {m["id"]: m for m in cs.list_changesets(run_id)}[first["id"]]["status"] == "superseded"
