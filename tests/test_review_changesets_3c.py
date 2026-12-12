"""Unit tests for Phase 3c: changesets, write lease, 3-way merge, passage revision, and follow-ups."""
import asyncio
import threading

import pytest

from api.services import review_changesets as cs
from api.services import review_runs
from api.services import review_thread_edit as te
from api.services.file_storage import FileStorageService


@pytest.fixture
def ws(tmp_path, monkeypatch):
    fs = FileStorageService(str(tmp_path))
    fs.workspace_dir = tmp_path
    fs.outputs_dir = tmp_path / "outputs"
    monkeypatch.setattr(review_runs, "storage", fs)
    monkeypatch.setattr(cs, "storage", fs)
    (tmp_path / "chapters").mkdir(parents=True, exist_ok=True)
    (tmp_path / "lore").mkdir(parents=True, exist_ok=True)
    (tmp_path / "chapters" / "01.md").write_text("Para one.\n\nPara two.\n\nPara three.\n", encoding="utf-8")
    (tmp_path / "lore" / "world.md").write_text("The tower is blue.\n\nThe river runs east.\n", encoding="utf-8")
    (tmp_path / "lore" / "old.md").write_text("Old lore content.\n", encoding="utf-8")
    (tmp_path / "lore" / "move_me.md").write_text("Unique movable content 12345.\n", encoding="utf-8")
    run_id = "rev_test3c"
    review_runs.run_dir(run_id).mkdir(parents=True, exist_ok=True)
    return tmp_path, run_id


def test_changeset_capture_edit_bash_create_delete_rename_and_nongit_shadow(ws):
    root, run_id = ws
    cap = cs.ChangesetCapture(root)
    cap.snapshot_before()

    # Edit tool touch + modify
    cap.on_write_tool("chapters/01.md")
    (root / "chapters" / "01.md").write_text("Para one.\n\nPara TWO revised.\n\nPara three.\n", encoding="utf-8")

    # Direct/Bash write without on_write_tool (also test .margin-shadow fallback when preimage popped)
    cap.preimages.pop("lore/world.md", None)
    shadow = root / ".margin-shadow" / "lore" / "world.md"
    shadow.parent.mkdir(parents=True, exist_ok=True)
    shadow.write_text("The tower is blue.\n\nThe river runs east.\n", encoding="utf-8")
    (root / "lore" / "world.md").write_text("The tower is red.\n\nThe river runs east.\n", encoding="utf-8")

    # Create, delete, and rename
    (root / "lore" / "new.md").write_text("Brand new note.\n", encoding="utf-8")
    (root / "lore" / "old.md").unlink()
    (root / "lore" / "move_me.md").rename(root / "lore" / "moved.md")

    manifest = cap.capture_after(run_id, "iss_1", turn=1, mode="propose", auto_accept=False)
    assert manifest is not None
    assert manifest["status"] == "pending"
    by_path = {f["path"]: f for f in manifest["files"]}
    assert by_path["chapters/01.md"]["kind"] == "modified"
    assert by_path["lore/world.md"]["kind"] == "modified"
    assert by_path["lore/new.md"]["kind"] == "created"
    assert by_path["lore/old.md"]["kind"] == "deleted"
    assert by_path["lore/moved.md"]["kind"] == "renamed"
    assert by_path["lore/moved.md"]["from_path"] == "lore/move_me.md"

    detail = cs.get_changeset(manifest["id"], run_id=run_id)
    world = next(f for f in detail["files"] if f["path"] == "lore/world.md")
    assert "tower is blue" in world["before"]
    assert "tower is red" in world["after"]


def test_changeset_hunk_reject_preserves_later_author_edits_via_three_way_merge(ws):
    root, run_id = ws
    before = "Alpha.\n\nBravo.\n\nCharlie.\n\nDelta."
    after = "Alpha revised.\n\nBravo.\n\nCharlie revised.\n\nDelta."
    (root / "chapters" / "01.md").write_text(after, encoding="utf-8")

    manifest = cs.persist_changeset(
        run_id, "iss_1", 1, "propose",
        [{"path": "chapters/01.md", "kind": "modified", "before": before, "after": after}],
    )
    hunks = manifest["files"][0]["hunks"]
    assert len(hunks) == 2

    # Author makes an unrelated edit to Delta on disk after the changeset was created
    (root / "chapters" / "01.md").write_text("Alpha revised.\n\nBravo.\n\nCharlie revised.\n\nDelta author edit.", encoding="utf-8")

    # Reject only the first hunk (Alpha); keep Charlie revised and Delta author edit!
    res = cs.resolve_changeset(manifest["id"], accept=False, files=["chapters/01.md"], hunks=[hunks[0]["id"]], run_id=run_id)
    assert res["manifest"]["status"] == "partial"
    disk = (root / "chapters" / "01.md").read_text(encoding="utf-8")
    assert "Alpha.\n\nBravo." in disk
    assert "Charlie revised." in disk
    assert "Delta author edit." in disk


def test_auto_accept_applies_only_in_apply_mode(ws):
    root, run_id = ws
    m_propose = cs.persist_changeset(
        run_id, "iss_1", 1, "propose",
        [{"path": "chapters/01.md", "kind": "modified", "before": "a", "after": "b"}],
        auto_accept=True,
    )
    assert m_propose["status"] == "pending"

    m_apply = cs.persist_changeset(
        run_id, "iss_1", 2, "apply",
        [{"path": "chapters/01.md", "kind": "modified", "before": "b", "after": "c"}],
        auto_accept=True,
    )
    assert m_apply["status"] == "accepted"


def test_write_lease_serializes_writing_turns_fifo():
    lease = cs.WorkspaceWriteLease()
    t1 = lease.take("thr_1", "Line of sight")
    t2 = lease.take("thr_2", "Dialogue tag")
    assert lease.try_acquire(t1) is True
    assert lease.try_acquire(t2) is False
    assert lease.holder_label() == "Line of sight"
    assert lease.position(t2) == 1

    lease.release(t1)
    assert lease.try_acquire(t1) is False
    assert lease.try_acquire(t2) is True
    lease.release(t2)


def test_write_lease_wait_yields_holder_message():
    cs.workspace_write_lease.clear()
    t1 = cs.workspace_write_lease.take("thr_1", "Line of sight")
    t2 = cs.workspace_write_lease.take("thr_2", "Pacing")
    stop = threading.Event()
    gen = cs.wait_for_write_lease(t2, stop)
    try:
        # Drive the async generator one step directly (avoids ProactorEventLoop socketpair in sandbox)
        coro = gen.__anext__()
        try:
            coro.send(None)
            assert False, "Expected StopIteration with yielded event"
        except StopIteration as si:
            ev = si.value
        assert ev["status"] == "waiting_lease"
        assert "Line of sight" in ev["message"]
        cs.workspace_write_lease.release(t1)
        assert cs.workspace_write_lease.try_acquire(t2) is True
    finally:
        cs.workspace_write_lease.clear()


def test_passage_revision_region_limits_echo_guard_and_splice():
    chapter = "\n\n".join(f"Paragraph {i} with distinct text." for i in range(1, 9))
    issue = {
        "anchors": [
            {"exact_quote": "Paragraph 2 with distinct text."},
            {"exact_quote": "Paragraph 7 with distinct text."},
        ]
    }
    # Chunked limit is 3 paras -> exceeds_tier with split_steps
    reg = te.extract_target_region(chapter, issue, None, tier="chunked")
    assert reg is not None
    assert reg.exceeds_tier is True
    assert len(reg.split_steps) == 2
    assert reg.end_para - reg.start_para == 3

    # Minimal without selection returns None; with selection works
    assert te.extract_target_region(chapter, issue, None, tier="minimal") is None
    reg_min = te.extract_target_region(chapter, issue, "Paragraph 3 with distinct text.", tier="minimal")
    assert reg_min is not None and reg_min.start_para == 2 and reg_min.end_para == 3

    # Budget scales with region size
    out_tok, think_tok = te.revision_budgets(reg_min, thinking=True)
    assert te.MIN_REVISION_OUT_TOKENS <= out_tok <= te.MAX_REVISION_OUT_TOKENS
    assert 0 < think_tok <= 1600

    # Region-echo guard rejects unchanged prose (even wrapped in fences/labels)
    assert te.is_region_echo(reg_min.target_text, reg_min.target_text) is True
    assert te.is_region_echo(reg_min.target_text, f"```\n{reg_min.target_text}\n```") is True
    assert te.is_region_echo(reg_min.target_text, "Paragraph 3 rewritten crisply.") is False

    # Splice touches ONLY paragraph 3
    before, after = te.splice_revision(chapter, reg_min, "Paragraph 3 rewritten crisply.")
    assert before == chapter
    assert "Paragraph 2 with distinct text." in after
    assert "Paragraph 3 rewritten crisply." in after
    assert "Paragraph 4 with distinct text." in after


def test_locate_followup_passages_ranks_exact_matches():
    text = "First unrelated paragraph.\n\nElena carried the silver locket into the rain.\n\nAnother scene."
    hits = te.locate_followup_passages("chapters/02.md", text, "silver locket")
    assert len(hits) >= 1
    assert hits[0]["paragraph_index"] == 1
    assert "silver locket" in hits[0]["exact_quote"]


def test_c3_c4_reject_deleted_reaccept_created_and_toggle_hunks(ws):
    root, run_id = ws
    # 1. Rejecting a deleted file recreates it on disk without FileNotFoundError
    m_del = cs.persist_changeset(
        run_id, "iss_del", 1, "propose",
        [{"path": "lore/gone.md", "kind": "deleted", "before": "Restored text.\n", "after": ""}],
    )
    cs.resolve_changeset(m_del["id"], accept=False, run_id=run_id)
    assert (root / "lore" / "gone.md").read_text(encoding="utf-8").strip() == "Restored text."

    # 2. Rejecting then re-accepting a created file recreates it cleanly
    (root / "lore" / "brand_new.md").write_text("Fresh note.\n", encoding="utf-8")
    m_new = cs.persist_changeset(
        run_id, "iss_new", 1, "propose",
        [{"path": "lore/brand_new.md", "kind": "created", "before": "", "after": "Fresh note.\n"}],
    )
    cs.resolve_changeset(m_new["id"], accept=False, run_id=run_id)
    assert not (root / "lore" / "brand_new.md").exists()
    cs.resolve_changeset(m_new["id"], accept=True, run_id=run_id)
    assert (root / "lore" / "brand_new.md").read_text(encoding="utf-8").strip() == "Fresh note."

    # 3. Reject -> Accept toggle on a modified hunk re-applies disk content (C4)
    before = "One.\n\nTwo.\n\nThree.\n"
    after = "One revised.\n\nTwo.\n\nThree revised.\n"
    (root / "chapters" / "01.md").write_text(after, encoding="utf-8")
    m_mod = cs.persist_changeset(
        run_id, "iss_mod", 1, "propose",
        [{"path": "chapters/01.md", "kind": "modified", "before": before, "after": after}],
    )
    h1, h2 = m_mod["files"][0]["hunks"]
    # Reject h1, author edits paragraph 1 on disk, then reject h2 -> author's edit on p1 survives!
    cs.resolve_changeset(m_mod["id"], accept=False, files=["chapters/01.md"], hunks=[h1["id"]], run_id=run_id)
    assert "One.\n\nTwo." in (root / "chapters" / "01.md").read_text(encoding="utf-8")
    (root / "chapters" / "01.md").write_text("One author edit.\n\nTwo.\n\nThree revised.\n", encoding="utf-8")
    cs.resolve_changeset(m_mod["id"], accept=False, files=["chapters/01.md"], hunks=[h2["id"]], run_id=run_id)
    disk = (root / "chapters" / "01.md").read_text(encoding="utf-8")
    assert "One author edit." in disk
    assert "Three." in disk and "Three revised." not in disk

    # Re-accept h2 -> disk gets "Three revised." back while keeping "One author edit."!
    cs.resolve_changeset(m_mod["id"], accept=True, files=["chapters/01.md"], hunks=[h2["id"]], run_id=run_id)
    disk2 = (root / "chapters" / "01.md").read_text(encoding="utf-8")
    assert "One author edit." in disk2
    assert "Three revised." in disk2


def test_c5_record_rename_moves_before_and_after_images(ws):
    root, run_id = ws
    m = cs.persist_changeset(
        run_id, "iss_ren", 1, "propose",
        [{"path": "chapters/01.md", "kind": "modified", "before": "Old text.\n", "after": "New text.\n"}],
    )
    cs.record_rename_in_changesets("chapters/01.md", "chapters/01-renamed.md")
    detail = cs.get_changeset(m["id"], run_id=run_id)
    assert detail["files"][0]["path"] == "chapters/01-renamed.md"
    assert detail["files"][0]["before"].strip() == "Old text."
    assert detail["files"][0]["after"].strip() == "New text."


def test_h6_extract_target_region_parses_explicit_split_step_range():
    chapter = "\n\n".join(f"Paragraph {i} body." for i in range(1, 9))
    issue = {"anchors": [{"exact_quote": "Paragraph 1 body."}]}
    reg = te.extract_target_region(chapter, issue, None, tier="chunked", message="Rewrite ¶4–¶6")
    assert reg is not None
    assert (reg.start_para, reg.end_para) == (3, 6)
    assert "Paragraph 4 body." in reg.target_text
    assert "Paragraph 6 body." in reg.target_text



def _two_hunk_changeset(root, run_id):
    """A pending changeset on chapters/01.md with two hunks (paragraphs one and three), on disk."""
    before = "Para one.\n\nPara two.\n\nPara three.\n"
    after = "Para ONE.\n\nPara two.\n\nPara THREE.\n"
    (root / "chapters" / "01.md").write_text(after, encoding="utf-8")
    manifest = cs.create_from_edits(run_id, "iss_1", 1, "propose", {"chapters/01.md": (before, after)})
    hunks = manifest["files"][0]["hunks"]
    assert len(hunks) == 2
    return manifest["id"], [h["id"] for h in hunks]


def test_accept_remaining_keeps_explicitly_rejected_hunks(ws):
    root, run_id = ws
    cs_id, (first, second) = _two_hunk_changeset(root, run_id)
    cs.resolve_changeset(cs_id, accept=False, files=["chapters/01.md"], hunks=[first], run_id=run_id)
    assert (root / "chapters" / "01.md").read_text(encoding="utf-8") == "Para one.\n\nPara two.\n\nPara THREE.\n"

    res = cs.resolve_changeset(cs_id, accept=True, run_id=run_id, keep_rejected=True)
    statuses = {h["id"]: h["status"] for h in res["manifest"]["files"][0]["hunks"]}
    assert statuses == {first: "rejected", second: "accepted"}
    assert res["manifest"]["status"] == "partial"
    assert (root / "chapters" / "01.md").read_text(encoding="utf-8") == "Para one.\n\nPara two.\n\nPara THREE.\n"


def test_accept_without_keep_rejected_still_accepts_everything(ws):
    root, run_id = ws
    cs_id, (first, _second) = _two_hunk_changeset(root, run_id)
    cs.resolve_changeset(cs_id, accept=False, files=["chapters/01.md"], hunks=[first], run_id=run_id)
    res = cs.resolve_changeset(cs_id, accept=True, run_id=run_id)
    assert res["manifest"]["status"] == "accepted"
    assert (root / "chapters" / "01.md").read_text(encoding="utf-8") == "Para ONE.\n\nPara two.\n\nPara THREE.\n"


def test_accept_remaining_leaves_a_rejected_hunkless_file_rejected(ws):
    root, run_id = ws
    (root / "lore" / "new.md").write_text("Brand new note.\n", encoding="utf-8")
    # A proposal is on disk while it waits for review, as every thread turn leaves it
    (root / "chapters" / "01.md").write_text("Para one.\n\nPara 2.\n\nPara three.\n", encoding="utf-8")
    cap_manifest = cs.persist_changeset(run_id, "iss_1", 1, "propose", [
        {"path": "lore/new.md", "kind": "created", "before": "", "after": "Brand new note.\n"},
        {"path": "chapters/01.md", "kind": "modified", "before": "Para one.\n\nPara two.\n\nPara three.\n",
         "after": "Para one.\n\nPara 2.\n\nPara three.\n"},
    ])
    cs.resolve_changeset(cap_manifest["id"], accept=False, files=["lore/new.md"], run_id=run_id)
    assert not (root / "lore" / "new.md").exists()
    res = cs.resolve_changeset(cap_manifest["id"], accept=True, run_id=run_id, keep_rejected=True)
    by_path = {f["path"]: f["status"] for f in res["manifest"]["files"]}
    assert by_path == {"lore/new.md": "rejected", "chapters/01.md": "accepted"}
    assert not (root / "lore" / "new.md").exists()
