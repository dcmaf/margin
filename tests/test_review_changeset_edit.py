"""Editing one proposed change (hunk) of a changeset before deciding on it.

Each test gets its own temp workspace (FileStorageService(base_dir=tmp)); the module-level
`storage` globals are patched to it, so no real settings or workspace are touched.
"""
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.services import review_changesets as cs
from api.services import review_runs
from api.services.file_storage import FileStorageService

CH = "chapters/01.md"
BEFORE = "Para one.\n\nPara two.\n\nPara three.\n\nPara four.\n"
AFTER = "Para one.\n\nPara TWO revised.\n\nPara three.\n\nPara FOUR revised.\n"


@pytest.fixture
def ws(tmp_path, monkeypatch):
    fs = FileStorageService(str(tmp_path))
    fs.workspace_dir = tmp_path
    fs.outputs_dir = tmp_path / "outputs"
    monkeypatch.setattr(review_runs, "storage", fs)
    monkeypatch.setattr(cs, "storage", fs)
    (tmp_path / "chapters").mkdir(parents=True, exist_ok=True)
    (tmp_path / CH).write_text(AFTER, encoding="utf-8")  # a pending changeset is already on disk
    run_id = "rev_edit"
    review_runs.run_dir(run_id).mkdir(parents=True, exist_ok=True)
    manifest = cs.persist_changeset(run_id, "iss_1", 1, "propose", [{"path": CH, "kind": "modified", "before": BEFORE, "after": AFTER}])
    return tmp_path, run_id, fs, manifest["id"]


def disk(root) -> str:
    return (root / CH).read_text(encoding="utf-8")


def hunks(cs_id, run_id):
    return cs.get_changeset(cs_id, run_id)["manifest"]["files"][0]["hunks"]


def test_editing_a_hunk_rewrites_its_text_on_disk_and_in_the_changeset(ws):
    root, run_id, _fs, cs_id = ws
    res = cs.edit_hunk(cs_id, CH, "h1", "Para two, in my own words.", run_id)

    assert disk(root) == "Para one.\n\nPara two, in my own words.\n\nPara three.\n\nPara FOUR revised.\n"
    assert res["updated_files"][0]["path"] == CH
    h = hunks(cs_id, run_id)
    assert [x["after_text"] for x in h] == ["Para two, in my own words.", "Para FOUR revised."]
    assert [x["status"] for x in h] == ["pending", "pending"]
    # Accepting afterwards keeps the author's wording
    cs.resolve_changeset(cs_id, accept=True, run_id=run_id)
    assert disk(root) == "Para one.\n\nPara two, in my own words.\n\nPara three.\n\nPara FOUR revised.\n"


def test_other_decisions_survive_and_a_rejected_hunk_edited_comes_back(ws):
    root, run_id, _fs, cs_id = ws
    cs.resolve_changeset(cs_id, accept=False, hunks=["h1"], run_id=run_id)
    cs.resolve_changeset(cs_id, accept=True, hunks=["h2"], run_id=run_id)
    assert disk(root) == "Para one.\n\nPara two.\n\nPara three.\n\nPara FOUR revised.\n"

    cs.edit_hunk(cs_id, CH, "h1", "Para two, better.", run_id)

    assert [x["status"] for x in hunks(cs_id, run_id)] == ["pending", "accepted"]
    assert disk(root) == "Para one.\n\nPara two, better.\n\nPara three.\n\nPara FOUR revised.\n"


def test_the_authors_other_edits_to_the_file_survive(ws):
    root, run_id, _fs, cs_id = ws
    (root / CH).write_text(AFTER.replace("Para three.", "Para three, edited by hand."), encoding="utf-8")
    cs.edit_hunk(cs_id, CH, "h2", "Para four, mine.", run_id)
    assert disk(root) == "Para one.\n\nPara TWO revised.\n\nPara three, edited by hand.\n\nPara four, mine.\n"


def test_editing_back_to_the_original_removes_the_change_and_crlf_is_normalized(ws):
    root, run_id, _fs, cs_id = ws
    cs.edit_hunk(cs_id, CH, "h1", "Para two.\r\n", run_id)
    h = hunks(cs_id, run_id)
    assert [x["after_text"] for x in h] == ["Para FOUR revised."]
    assert "\r" not in disk(root)


def test_bad_requests_are_refused(ws):
    _root, run_id, _fs, cs_id = ws
    with pytest.raises(ValueError):
        cs.edit_hunk(cs_id, CH, "h9", "x", run_id)
    with pytest.raises(ValueError):
        cs.edit_hunk(cs_id, "chapters/other.md", "h1", "x", run_id)
    with pytest.raises(ValueError):
        cs.edit_hunk(cs_id, CH, "h1", "x" * (cs.MAX_HUNK_EDIT_CHARS + 1), run_id)
    with pytest.raises(cs.ChangesetNotFound):
        cs.edit_hunk("cs_missing", CH, "h1", "x", run_id)


def test_edit_route(ws):
    root, run_id, fs, cs_id = ws
    with patch("api.routers.review_threads.storage", fs):
        client = TestClient(app)
        ok = client.post(f"/api/assist/review/changesets/{cs_id}/edit?run_id={run_id}",
                         json={"path": CH, "hunk_id": "h2", "text": "Para four, mine."})
        assert ok.status_code == 200
        assert ok.json()["manifest"]["files"][0]["hunks"][1]["after_text"] == "Para four, mine."
        assert disk(root).endswith("Para four, mine.\n")
        bad = client.post(f"/api/assist/review/changesets/{cs_id}/edit?run_id={run_id}",
                          json={"path": CH, "hunk_id": "h9", "text": "x"})
        assert bad.status_code == 400
        missing = client.post("/api/assist/review/changesets/cs_nope/edit", json={"path": CH, "hunk_id": "h1", "text": "x"})
        assert missing.status_code == 404
