"""Review run persistence, the runs/templates/render endpoints and the new telemetry fields.

Each test gets its own temp workspace and settings file; every module-level `storage`
global the code under test uses is patched to it.
"""
import json
import shutil
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.routers import assist
from api.services import prompt_files
from api.services import review_runs as rr
from api.services.file_storage import FileStorageService

REPO_PROMPTS = Path(__file__).resolve().parents[1] / "prompts"
CHAPTER = (
    "# The Storm\n\n"
    "Nora found the logbook under the stairs. The phone rang. The phone rang again. "
    "The phone rang a third time. Then the phone went quiet, and the phone sat there.\n\n"
    "She almost smiled. Half a beat later she somehow knew.\n"
)


def make_storage(tmp_path: Path, settings: dict) -> FileStorageService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    st = FileStorageService.__new__(FileStorageService)
    st.base_dir, st.workspace_dir, st.outputs_dir = tmp_path, ws, ws / "outputs"
    st.settings_path = tmp_path / "settings.json"
    st.settings_path.write_text(json.dumps(settings), encoding="utf-8")
    return st


@pytest.fixture
def st(tmp_path):
    storage = make_storage(tmp_path, {"ignored_ref_files": [], "pinned_ref_files": []})
    with patch("api.services.review_runs.storage", storage):
        yield storage


def issue(iid, **kw):
    base = {"id": iid, "kind": "span", "title": iid, "category": "style", "severity": "minor", "diagnosis": "d",
            "anchors": [{"file": "chapters/01.md", "prefix": "p ", "exact_quote": "q", "suffix": " s", "role": "primary"}]}
    base.update(kw)
    return base


# ---------------------------------------------------------------------------
# Service
# ---------------------------------------------------------------------------

def test_create_get_and_list(st):
    meta = rr.create_run({"run_id": "rev_one", "template_id": "line-edit", "template_name": "Line edit",
                          "target": "chapters/01.md", "tier": "whole", "created_at": "2026-12-01T10:00:00+00:00"})
    rr.create_run({"template_id": "freeform", "created_at": "2026-12-02T10:00:00+00:00"})
    assert meta["status"] == "running" and meta["notes"] == [] and meta["scope"] == {"kind": "chapter"}
    runs = rr.list_runs()
    assert [r["template_id"] for r in runs] == ["freeform", "line-edit"]          # newest first
    assert runs[1]["counts"] == {"presented": 0, "held": 0, "open": 0}
    got = rr.get_run("rev_one")
    assert got == {"run": meta, "summary_markdown": None, "issues": [], "held": []}
    with pytest.raises(ValueError):
        rr.create_run({"run_id": "rev_one"})


def test_issues_queue_and_held(st):
    rr.create_run({"run_id": "r1"})
    legacy = {"id": "old", "chapter": "chapters/01.md", "prefix": "a ", "exact_quote": "b", "suffix": " c",
              "category": "style", "diagnosis": "x"}
    rr.save_issues("r1", [issue("i1"), legacy], [issue("h1", status="bogus")])
    run = rr.get_run("r1")
    assert [i["id"] for i in run["issues"]] == ["i1", "old"]
    migrated = run["issues"][1]
    assert migrated["kind"] == "span" and migrated["anchors"][0]["exact_quote"] == "b"
    assert migrated["run_id"] == "r1" and migrated["placement"] == "queue" and migrated["origin"] == "review"
    assert run["held"][0]["status"] == "pending" and run["held"][0]["placement"] == "held"
    added = rr.append_issues("r1", [issue("h2"), {"title": "no id"}], "held")
    assert added[1]["id"].startswith("iss_")
    assert rr.list_runs()[0]["counts"] == {"presented": 2, "held": 3, "open": 2}
    with pytest.raises(ValueError):
        rr.append_issues("r1", [issue("z")], "elsewhere")


def test_update_issue(st):
    rr.create_run({"run_id": "r1"})
    rr.save_issues("r1", [issue("i1"), issue("i2")], [issue("h1")])
    updated = rr.update_issue("r1", "i1", {"status": "resolved", "resolution": {"note": "done"}, "id": "hijack"})
    assert updated["status"] == "resolved" and updated["id"] == "i1"
    moved = rr.update_issue("r1", "h1", {"placement": "queue"})
    assert moved["placement"] == "queue"
    anchors = [{"file": "chapters/02.md", "prefix": "x ", "exact_quote": "new", "suffix": " y", "role": "primary"}]
    re_anchored = rr.update_issue("r1", "i2", {"anchors": anchors, "history_index": 1})
    assert re_anchored["exact_quote"] == "new" and re_anchored["chapter"] == "chapters/02.md"
    run = rr.get_run("r1")
    assert [i["id"] for i in run["issues"]] == ["i1", "i2", "h1"] and run["held"] == []
    assert rr.list_runs()[0]["counts"]["open"] == 2
    with pytest.raises(ValueError):
        rr.update_issue("r1", "i1", {"status": "nope"})
    with pytest.raises(rr.RunNotFound):
        rr.update_issue("r1", "missing", {"status": "resolved"})
    with pytest.raises(rr.RunNotFound):
        rr.update_issue("other", "i1", {"status": "resolved"})


def test_summary_and_files_are_lf(st):
    rr.create_run({"run_id": "r1"})
    rr.save_summary("r1", "# Letter\r\n\r\nVerdict.\r\n")
    rr.save_issues("r1", [issue("i1", diagnosis="line\r\nbreak")], [])
    folder = st.workspace_dir / "outputs" / "reviews" / "r1"
    assert rr.get_run("r1")["summary_markdown"] == "# Letter\n\nVerdict.\n"
    for name in ("run.json", "issues.json", "summary.md"):
        assert b"\r\n" not in (folder / name).read_bytes(), name
    assert b"\r\n" not in (st.workspace_dir / "outputs" / "reviews" / "index.json").read_bytes()
    assert not list(folder.glob(".*.tmp"))


@pytest.mark.parametrize("bad", ["../escape", "a/b", ".hidden", "", "x" * 81, "rev one", "..", "a\\b"])
def test_run_id_validation(st, bad):
    with pytest.raises(ValueError):
        rr.run_dir(bad)
    with pytest.raises(ValueError):
        rr.create_run({"run_id": bad}) if bad else rr.validate_run_id(bad)


def test_run_paths_stay_in_outputs_reviews(st):
    folder = rr.run_dir("rev_ok")
    assert folder.parent == (st.workspace_dir / "outputs" / "reviews").resolve()


def test_record_stage_and_telemetry(st):
    rr.create_run({"run_id": "r1", "tier": "chunked", "template_id": "line-edit", "template_source": "app",
                   "template_hash": "abc", "notes": ["Reviewed in 3 chunks."]})
    rr.record_stage("r1", {"stage": "triage", "prompt_tokens": 100, "completion_tokens": 20, "duration_s": 1.5, "log_id": "L1"})
    rr.record_stage("r1", {"stage": "triage", "prompt_tokens": 50, "completion_tokens": 5, "duration_s": 0.5,
                           "guard_trips": [{"reason": "Same draft", "retried": True, "salvaged": False}], "log_id": "L2"})
    agg = rr.record_stage("r1", {"stage": "metrics", "calls": 1, "log_id": "L1"})
    assert agg["calls"] == 1
    rr.update_run("r1", {"funnel": {"found": 20, "deduped": 18, "presented": 12, "held": 6, "below_severity": 1},
                         "status": "complete"})
    tel = rr.get_telemetry("r1")
    assert tel["tier"] == "chunked" and tel["template"] == {"id": "line-edit", "source": "app", "hash": "abc"}
    assert tel["notes"] == ["Reviewed in 3 chunks."] and tel["funnel"]["presented"] == 12
    triage = tel["stages"][0]
    assert triage == {"stage": "triage", "calls": 2, "prompt_tokens": 150, "completion_tokens": 25, "duration_s": 2.0,
                      "guard_trips": [{"reason": "Same draft", "retried": True, "salvaged": False}]}
    assert tel["log_ids"] == ["L1", "L2"]
    with pytest.raises(ValueError):
        rr.record_stage("r1", {"stage": ""})
    with pytest.raises(ValueError):
        rr.update_run("r1", {"status": "exploded"})


def test_delete_removes_run_telemetry_and_logs(st):
    rr.create_run({"run_id": "r1", "status": "complete"})
    rr.create_run({"run_id": "r2"})
    rr.record_stage("r1", {"stage": "triage"})
    logs = st.workspace_dir / "outputs" / "ai_logs"
    logs.mkdir(parents=True)
    for name in ("r1.json", "thr_r1__iss_1.json", "r2.json", "other.json"):
        (logs / name).write_text("[]", encoding="utf-8")
    rr.delete_run("r1")
    assert not (st.workspace_dir / "outputs" / "reviews" / "r1").exists()
    assert sorted(p.name for p in logs.iterdir()) == ["other.json", "r2.json"]
    assert [r["run_id"] for r in rr.list_runs()] == ["r2"]
    with pytest.raises(rr.RunNotFound):
        rr.get_run("r1")
    with pytest.raises(rr.RunNotFound):
        rr.delete_run("r1")


def test_corrupt_or_missing_index_is_rebuilt_not_wiped(st):
    for rid in ("rev_a", "rev_b"):
        rr.create_run({"run_id": rid, "template_id": "t", "created_at": f"2026-12-0{1 if rid == 'rev_a' else 2}T00:00:00+00:00"})
    index = st.workspace_dir / "outputs" / "reviews" / "index.json"
    index.write_text("{not json", encoding="utf-8")
    rr.create_run({"run_id": "rev_c", "created_at": "2026-12-03T00:00:00+00:00"})
    assert [r["run_id"] for r in rr.list_runs()] == ["rev_c", "rev_b", "rev_a"]
    assert index.with_name("index.json.bak").read_text(encoding="utf-8") == "{not json"
    index.unlink()
    rr.update_run("rev_a", {"tier": "whole"})
    assert sorted(r["run_id"] for r in rr.list_runs()) == ["rev_a", "rev_b", "rev_c"]


def test_delete_only_removes_own_thread_logs(st):
    rr.create_run({"run_id": "rev_a", "status": "complete"})
    rr.create_run({"run_id": "rev_a_b", "status": "complete"})
    rr.create_run({"run_id": "rev_a__b", "status": "complete"})
    logs = st.workspace_dir / "outputs" / "ai_logs"
    logs.mkdir(parents=True)
    names = ["thr_rev_a__x.json", "thr_rev_a_b__x.json", "thr_rev_a__b__y.json", "thr_rev_a_b_x.json"]
    for name in names:
        (logs / name).write_text("[]", encoding="utf-8")
    rr.delete_run("rev_a")
    assert sorted(p.name for p in logs.iterdir()) == ["thr_rev_a__b__y.json", "thr_rev_a_b__x.json", "thr_rev_a_b_x.json"]


def test_delete_refuses_running_run(st):
    rr.create_run({"run_id": "r1"})
    with pytest.raises(rr.RunBusy):
        rr.delete_run("r1")
    rr.update_run("r1", {"status": "stopped"})
    rr.delete_run("r1")


# ---------------------------------------------------------------------------
# Router
# ---------------------------------------------------------------------------

@pytest.fixture
def client(tmp_path, monkeypatch):
    prompts = tmp_path / "app-prompts"
    shutil.copytree(REPO_PROMPTS, prompts)
    monkeypatch.setenv(prompt_files.PROMPTS_DIR_ENV, str(prompts))
    settings = {
        "endpoints": {"lm": {"name": "LM", "model": "m", "url": "http://localhost:1", "context_window": 32768,
                             "is_thinking": False}},
        "active_endpoint": "lm", "ignored_ref_files": [], "pinned_ref_files": [], "default_harness": "none",
    }
    st = make_storage(tmp_path, settings)
    ws = st.workspace_dir
    for rel, text in {
        "chapters/CHAPTERS.md": "- 01-arrival.md — Nora arrives.\n- 02-storm.md — The storm hits.\n",
        "chapters/01-arrival.md": "Nora climbed the stairs.\n",
        "chapters/02-storm.md": CHAPTER,
        "characters/CHARACTERS.md": "- nora.md — Nora Pell, the keeper's niece.\n",
        "characters/nora.md": "# Nora Pell\nStubborn.\n",
        "styles/STYLES.md": "",
        "lore/notes.md": "Odd notes.\n",
        "prompts/reviews/known-tics.md": "- half a beat\n",
        "prompts/reviews/mine.md": "---\nid: lore-check\nname: Lore check\n---\nCheck lore/ for {{target}}.\n",
    }.items():
        (ws / rel).parent.mkdir(parents=True, exist_ok=True)
        (ws / rel).write_text(text, encoding="utf-8")
    patches = [patch(f"{mod}.storage", st) for mod in (
        "api.routers.review_runs", "api.services.review_runs", "api.services.review_capabilities",
        "api.services.review_templates")]
    for p in patches:
        p.start()
    yield TestClient(app), st
    for p in patches:
        p.stop()


def test_templates_list(client):
    c, _st = client
    res = c.get("/api/assist/review/templates", params={"file": "chapters/02-storm.md"})
    assert res.status_code == 200
    body = res.json()
    assert body["tier"] == "whole"
    items = {t["id"]: t for t in body["templates"]}
    line = items["line-edit"]
    assert line["source"] == "app" and line["output"] == "letter+issues" and line["applies_to"] == "chapters"
    assert line["defaults"] == {"show": 12, "min_severity": "minor", "depth": "full"}
    assert line["availability"]["status"] == "full" and line["warnings"] == []
    assert {s["key"] for s in line["sections"]} >= {"ai_patterns", "craft", "top_revisions", "word_count"}
    custom = items["lore-check"]
    assert custom["source"] == "workspace" and any("lore/" in w for w in custom["warnings"])
    other = c.get("/api/assist/review/templates", params={"file": "lore/notes.md"}).json()
    by_id = {t["id"]: t for t in other["templates"]}
    assert by_id["line-edit"]["availability"]["status"] == "unavailable"
    assert by_id["freeform"]["availability"]["status"] != "unavailable"


def test_render_endpoint_stages(client):
    c, _st = client
    res = c.post("/api/assist/review/templates/render", json={
        "template_id": "line-edit", "target_file": "chapters/02-storm.md", "author_focus": "Check the logbook",
        "focus_sections": ["ai_patterns", "craft"]})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["tier"] == "whole"
    stages = {s["stage"]: s for s in body["stages"]}
    assert list(stages) == ["triage", "suggest", "letter"]
    assert "REVIEW CRITERIA" in stages["triage"]["user_prompt"] and "[S2]" in stages["triage"]["user_prompt"]
    assert "Echoes" not in stages["triage"]["user_prompt"]          # repetition section not focused
    assert "One ranked finding goes here" in stages["suggest"]["user_prompt"]
    assert "tools" not in stages["suggest"]["system_prompt"]
    letter = stages["letter"]
    # Repetition counts go to Repetition & tics only; the line edit gets the other facts
    assert "“phone” ×5" not in letter["user_prompt"] and "Length:" in letter["user_prompt"]
    assert "The Storm" in letter["user_prompt"]
    assert "Check the logbook" in letter["system_prompt"] and "{{" not in letter["system_prompt"]
    assert all(s["est_tokens"] > 0 for s in body["stages"])


def test_render_harness_stage(client):
    c, _st = client
    res = c.post("/api/assist/review/templates/render", json={
        "template_id": "line-edit", "target_file": "chapters/02-storm.md", "harness": "claude-code"})
    body = res.json()
    assert body["tier"] == "agent" and [s["stage"] for s in body["stages"]] == ["harness"]
    directive = body["stages"][0]["user_prompt"]
    assert "TARGET: chapters/02-storm.md" in directive and "Record up to 24 findings" in directive
    assert "“half a beat” ×1" not in directive and "do not recount" in directive
    rep = c.post("/api/assist/review/templates/render", json={
        "template_id": "repetition", "target_file": "chapters/02-storm.md", "harness": "claude-code"}).json()
    assert "“half a beat” ×1" in rep["stages"][0]["user_prompt"]
    assert "lore/ (unindexed)" in directive
    assert "Nora Pell" in body["stages"][0]["system_prompt"]


def test_render_selection_scope_and_minimal_tier(client, tmp_path):
    c, st = client
    sel = c.post("/api/assist/review/templates/render", json={
        "template_id": "freeform", "target_file": "chapters/02-storm.md", "author_focus": "Tighten",
        "scope": {"kind": "selection", "selection_text": "She almost smiled."}})
    assert sel.status_code == 200
    assert "[S1] She almost smiled." in sel.json()["stages"][0]["user_prompt"]
    settings = json.loads(st.settings_path.read_text(encoding="utf-8"))
    settings["endpoints"]["lm"]["context_window"] = 4096
    st.settings_path.write_text(json.dumps(settings), encoding="utf-8")
    minimal = c.post("/api/assist/review/templates/render", json={
        "template_id": "line-edit", "target_file": "chapters/02-storm.md"}).json()
    assert minimal["tier"] == "minimal" and minimal["stages"] == []
    assert any("selection or scene" in n for n in minimal["notes"])
    scene = c.post("/api/assist/review/templates/render", json={
        "template_id": "line-edit", "target_file": "chapters/02-storm.md",
        "scope": {"kind": "scenes", "scene_indexes": [0]}}).json()
    assert scene["tier"] == "minimal" and scene["stages"][0]["stage"] == "triage"


@pytest.mark.parametrize("payload,status", [
    ({"template_id": "nope", "target_file": "chapters/02-storm.md"}, 404),
    ({"template_id": "line-edit", "target_file": "../x.md"}, 403),
    ({"template_id": "line-edit", "target_file": "chapters/none.md"}, 404),
    ({"template_id": "line-edit", "target_file": "chapters/02-storm.md", "scope": {"kind": "selection"}}, 400),
    ({"template_id": "line-edit", "target_file": "chapters/02-storm.md",
      "scope": {"kind": "scenes", "scene_indexes": [99]}}, 400),
])
def test_render_errors(client, payload, status):
    c, _st = client
    res = c.post("/api/assist/review/templates/render", json=payload)
    assert res.status_code == status
    assert "/tmp" not in res.text


def test_runs_endpoints(client):
    c, st = client
    with patch("api.services.review_runs.storage", st):
        rr.create_run({"run_id": "rev_a", "template_id": "line-edit", "target": "chapters/02-storm.md", "tier": "whole"})
        rr.save_issues("rev_a", [issue("i1")], [issue("h1")])
        rr.save_summary("rev_a", "Letter")
    runs = c.get("/api/assist/review/runs").json()["runs"]
    assert runs[0]["run_id"] == "rev_a" and runs[0]["counts"] == {"presented": 1, "held": 1, "open": 1}
    run = c.get("/api/assist/review/runs/rev_a").json()
    assert run["summary_markdown"] == "Letter" and run["issues"][0]["id"] == "i1" and run["held"][0]["id"] == "h1"
    patched = c.patch("/api/assist/review/runs/rev_a/issues/h1", json={"placement": "queue", "status": "in_discussion"})
    assert patched.status_code == 200 and patched.json()["placement"] == "queue"
    assert c.patch("/api/assist/review/runs/rev_a/issues/h1", json={"status": "bad"}).status_code == 400
    assert c.patch("/api/assist/review/runs/rev_a/issues/h1", json={}).status_code == 400
    assert c.patch("/api/assist/review/runs/rev_a/issues/zzz", json={"status": "resolved"}).status_code == 404
    tel = c.get("/api/assist/review/runs/rev_a/telemetry").json()
    assert tel["tier"] == "whole" and tel["stages"] == []
    # Promote/continue are SSE endpoints in api/routers/review.py (wave 2): h1 is in the queue now,
    # and rev_a has no harness session to continue
    assert c.post("/api/assist/review/runs/rev_a/held/h1/promote").status_code == 404
    assert c.post("/api/assist/review/runs/rev_a/continue").status_code == 400
    assert c.delete("/api/assist/review/runs/rev_a").status_code == 409     # still running
    with patch("api.services.review_runs.storage", st):
        rr.update_run("rev_a", {"status": "stopped"})
    assert c.delete("/api/assist/review/runs/rev_a").json() == {"deleted": True}
    assert c.get("/api/assist/review/runs/rev_a").status_code == 404
    assert c.delete("/api/assist/review/runs/rev_a").status_code == 404


@pytest.mark.parametrize("run_id", ["bad.id", "has space", "x" * 81])
def test_runs_endpoints_reject_bad_ids(client, run_id):
    c, _st = client
    assert c.get(f"/api/assist/review/runs/{run_id}").status_code == 400
    assert c.delete(f"/api/assist/review/runs/{run_id}").status_code == 400


def test_existing_review_routes_still_resolve(client):
    c, _st = client
    assert c.post("/api/assist/review/stop/whatever").status_code == 200


# ---------------------------------------------------------------------------
# Telemetry fields on _log_simple_assist
# ---------------------------------------------------------------------------

def test_log_simple_assist_writes_review_fields_only_when_set(tmp_path):
    st = make_storage(tmp_path, {})
    with patch.object(assist, "storage", st):
        entry = assist._log_simple_assist(
            "review", "sys", "user", "out", "instr", session_id="rev_a", run_id="rev_a", stage="metrics",
            tier="chunked", budget={"window": 8192, "budget_tokens": 2000, "allowance": 0, "used": 0},
            template={"id": "line-edit", "source": "app", "hash": "abc"}, funnel={"found": 3}, computed=True,
            changeset_ids=[], guard=None)
        plain = assist._log_simple_assist("chat", "s", "u", "o", "i", session_id="chat1")
    assert entry["run_id"] == "rev_a" and entry["stage"] == "metrics" and entry["computed"] is True
    assert entry["changeset_ids"] == [] and "guard" not in entry and "issue_id" not in entry
    for key in ("run_id", "issue_id", "thread_id", "stage", "tier", "budget", "template", "guard", "funnel",
                "changeset_ids", "computed"):
        assert key not in plain
    saved = json.loads((st.workspace_dir / "outputs" / "ai_logs" / "rev_a.json").read_text(encoding="utf-8"))
    assert saved[0]["template"] == {"id": "line-edit", "source": "app", "hash": "abc"}


# ---------------------------------------------------------------------------
# Harness shutdown and atomic session files
# ---------------------------------------------------------------------------

class _FakeProc:
    pid = 4242

    def __init__(self, exits_on_terminate: bool):
        self.exits_on_terminate, self.calls = exits_on_terminate, []
        self.dead = False

    def terminate(self):
        self.calls.append("terminate")
        self.dead = self.exits_on_terminate

    def kill(self):
        self.calls.append("kill")
        self.dead = True

    def wait(self, timeout=None):
        self.calls.append(f"wait({timeout})")
        if not self.dead:
            import subprocess as sp
            raise sp.TimeoutExpired("cmd", timeout)
        return 0


def test_harness_shutdown_escalates_terminate_wait_kill():
    proc = _FakeProc(exits_on_terminate=False)
    assist._terminate_process(proc, grace_s=0.1, platform="linux")
    assert proc.calls[:3] == ["terminate", "wait(0.1)", "kill"] and proc.calls[-1].startswith("wait(")
    polite = _FakeProc(exits_on_terminate=True)
    assist._terminate_process(polite, grace_s=0.1, platform="linux")
    assert "kill" not in polite.calls


def test_harness_shutdown_kills_the_process_tree_on_windows_only():
    with patch.object(assist.subprocess, "run") as run:
        assist._terminate_process(_FakeProc(True), grace_s=0.1, platform="win32")
        argv = run.call_args.args[0]
        assert argv == ["taskkill", "/T", "/F", "/PID", "4242"] and run.call_args.kwargs["timeout"] > 0
        run.reset_mock()
        assist._terminate_process(_FakeProc(True), grace_s=0.1, platform="linux")
        run.assert_not_called()


def test_session_file_writes_are_atomic(tmp_path):
    from api.services import review_pipeline as rp
    rp.init_review_session(tmp_path, "rev_x", cap=4, show=2)
    path = rp.session_issues_path(tmp_path, "rev_x")
    assert json.loads(path.read_text(encoding="utf-8"))["cap"] == 4
    with patch("api.services.review_pipeline.os.replace", side_effect=OSError("disk")):
        with pytest.raises(OSError):
            rp.init_review_session(tmp_path, "rev_x", cap=9, show=2)
    assert json.loads(path.read_text(encoding="utf-8"))["cap"] == 4          # untouched by the failed write
    assert not list(path.parent.glob("*.tmp"))
    import margin_mcp_server as mcp
    target = tmp_path / "s_issues.json"
    with patch("margin_mcp_server.os.replace", side_effect=OSError("disk")):
        with pytest.raises(OSError):
            mcp._write_text_atomic(target, "{}")
    assert not target.exists() and not list(tmp_path.glob("s_issues*.tmp"))


# ---------------------------------------------------------------------------
# Renamed chapters
# ---------------------------------------------------------------------------

def _review_of(st, chapter, run_id="rev_old"):
    rr.create_run({"run_id": run_id, "target": chapter})
    away = {"file": "chapters/01.md", "prefix": "", "exact_quote": "z", "suffix": "", "role": "related"}
    here = {"file": chapter, "prefix": "", "exact_quote": "q", "suffix": "", "role": "primary"}
    rr.save_issues(run_id, [issue("i1", anchors=[here, away])], [issue("h1", anchors=[here])])


def _names(run_id="rev_old"):
    run = rr.get_run(run_id)
    listed = next(r["target"] for r in rr.list_runs() if r["run_id"] == run_id)
    return {run["run"]["target"], listed, run["issues"][0]["chapter"], run["issues"][0]["anchors"][0]["file"], run["held"][0]["chapter"]}


def _write(st, *paths):
    for rel in paths:
        path = st.workspace_dir / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("Text.", encoding="utf-8")


def test_a_saved_review_follows_its_renamed_chapter(st):
    _review_of(st, "chapters/0207.md")
    _review_of(st, "chapters/0205.md", "rev_other")
    rr.record_rename("chapters\\0207.md", "chapters/0311.md")
    assert _names() == {"chapters/0311.md"}
    assert rr.get_run("rev_old")["issues"][0]["anchors"][1]["file"] == "chapters/01.md"
    assert _names("rev_other") == {"chapters/0205.md"}


@pytest.mark.parametrize("files, now", [
    (["chapters/0207-The_Old_Boat.md", "chapters/0207b.md", "chapters/02071.md"], "chapters/0207-The_Old_Boat.md"),
    (["chapters/0207.md", "chapters/0207-Other.md"], "chapters/0207.md"),
    (["chapters/0207-One.md", "chapters/0207-Two.md"], "chapters/0207.md"),
    (["chapters/0208.md", "notes/0207-After.md"], "chapters/0207.md"),
])
def test_a_review_saved_before_a_rename_finds_the_only_chapter_with_its_number(st, files, now):
    _review_of(st, "chapters/0207.md")
    _write(st, *files)
    assert _names() == {now}


def test_what_was_settled_before_a_rename_still_counts(st):
    from api.services.review_history import load_settled
    _review_of(st, "chapters/0207.md")
    rr.update_issue("rev_old", "i1", {"status": "dismissed"})
    _write(st, "chapters/0207-The_Old_Boat.md")
    assert [s.file for s in load_settled("chapters/0207-The_Old_Boat.md")] == ["chapters/0207-The_Old_Boat.md"]
