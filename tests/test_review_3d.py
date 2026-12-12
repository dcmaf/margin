"""Unit tests for Phase 3d: MCP issue tools & cap, endpoint blocks, split, known-tics, recheck, fork, audits."""
import json

import pytest

from api.routers import assist
from api.services import audits, review_recheck as recheck, review_runs, review_templates, review_thread_ops as ops, review_threads as threads
from api.services.file_storage import FileStorageService


@pytest.fixture
def ws_run(tmp_path, monkeypatch):
    fs = FileStorageService(str(tmp_path))
    fs.workspace_dir = tmp_path
    fs.outputs_dir = tmp_path / "outputs"
    for mod in (review_runs, threads, ops, assist):
        monkeypatch.setattr(mod, "storage", fs)

    (tmp_path / "chapters").mkdir(parents=True, exist_ok=True)
    (tmp_path / "chapters" / "01.md").write_text(
        "## Opening\n\nShe glanced at the door.\n\nHe nodded slowly.\n",
        encoding="utf-8",
    )
    run_id = "rev_test3d"
    review_runs.create_run({
        "run_id": run_id,
        "template_id": "line-edit",
        "template_name": "Line edit",
        "target": "chapters/01.md",
        "tier": "whole",
        "harness": "claude-code",
    })
    review_runs.save_issues(
        run_id,
        [{
            "id": "iss_1",
            "run_id": run_id,
            "kind": "span",
            "title": "Door glance",
            "category": "style",
            "severity": "minor",
            "diagnosis": "Weak verb.",
            "chapter": "chapters/01.md",
            "exact_quote": "She glanced at the door.",
            "status": "pending",
        }],
        [],
    )
    return tmp_path, run_id


def test_thread_issue_add_fold_update_resolve_and_cap_10(ws_run):
    _root, run_id = ws_run

    # Folding: same quote as parent folds into iss_1 instead of adding new held item
    folded = ops.add_thread_issue(
        run_id,
        {"chapter": "chapters/01.md", "exact_quote": "She glanced at the door.", "diagnosis": "Also flat rhythm."},
        from_thread_id="iss_1",
        parent_issue_id="iss_1",
    )
    assert folded["status"] == "folded"
    assert "Also flat rhythm." in folded["issue"]["diagnosis"]

    # Add up to THREAD_ADDITION_CAP (10) distinct issues -> all land in Held
    for i in range(ops.THREAD_ADDITION_CAP):
        res = ops.add_thread_issue(
            run_id,
            {"title": f"Extra {i}", "chapter": "chapters/01.md", "exact_quote": f"Unique quote {i}", "diagnosis": f"Diag {i}"},
            from_thread_id="iss_1",
            parent_issue_id="iss_1",
        )
        assert res["status"] == "added"
        assert res["issue"]["placement"] == "held"
        assert res["issue"]["new_from_thread"] == "iss_1"

    # 11th addition hits cap_reached (design 9.4, 9.5)
    capped = ops.add_thread_issue(
        run_id,
        {"title": "Overflow", "chapter": "chapters/01.md", "exact_quote": "Overflow quote", "diagnosis": "Too many"},
        from_thread_id="iss_1",
    )
    assert capped["status"] == "cap_reached"
    assert capped["recorded"] == ops.THREAD_ADDITION_CAP

    # Update & Resolve
    upd = ops.update_run_issue(run_id, "iss_1", {"diagnosis": "Updated diagnosis."})
    assert upd["issue"]["diagnosis"] == "Updated diagnosis."
    resv = ops.resolve_run_issue(run_id, "iss_1", "Fixed in prose.")
    assert resv["issue"]["status"] == "resolved"
    assert resv["issue"]["resolution"]["note"] == "Fixed in prose."


def test_endpoint_reply_blocks_parsed_on_whole_windowed_and_disabled_on_chunked(ws_run):
    _root, run_id = ws_run
    reply = (
        "Good point.\n"
        "```margin-issue\n"
        '{"title": "Pacing dip", "category": "pacing", "exact_quote": "He nodded slowly.", "diagnosis": "Stalls beat."}\n'
        "```\n"
        "```margin-resolve\n"
        '{"issue_id": "iss_1", "note": "Author accepted fix."}\n'
        "```\n"
    )
    # Disabled on chunked & minimal
    assert ops.parse_endpoint_reply_blocks(run_id, "iss_1", reply, tier="chunked") == {"added": [], "resolved": []}
    assert ops.parse_endpoint_reply_blocks(run_id, "iss_1", reply, tier="minimal") == {"added": [], "resolved": []}

    # Active on windowed & whole
    parsed = ops.parse_endpoint_reply_blocks(run_id, "iss_1", reply, tier="windowed")
    assert len(parsed["added"]) == 1 and parsed["added"][0]["status"] == "added"
    assert len(parsed["resolved"]) == 1 and parsed["resolved"][0]["status"] == "resolved"


def test_split_thread_creates_child_issue_and_seeded_summary(ws_run):
    _root, run_id = ws_run
    threads.append_turn(run_id, "iss_1", {"mode": "discuss", "message": "What about the ending?", "reply": "Let's track the ending separately."})
    res = ops.split_thread_issue(run_id, "iss_1", "Let's track the ending separately.", title="Ending tension")
    child = res["issue"]
    assert child["parent_issue_id"] == "iss_1"
    assert child["title"] == "Ending tension"
    summary = threads.load_summary(run_id, child["id"])
    assert summary is not None
    assert isinstance(summary.get("decisions"), str)
    assert isinstance(summary.get("constraints"), str)
    assert "Split from thread" in summary.get("constraints", "")


def test_promote_to_known_tic_appends_and_deduplicates(ws_run):
    root, _run_id = ws_run
    r1 = ops.promote_to_known_tic("nodded slowly", workspace_dir=root)
    assert r1["status"] == "added"
    assert (root / "prompts" / "reviews" / "known-tics.md").is_file()
    assert "nodded slowly" in review_templates.load_known_tics(root)

    r2 = ops.promote_to_known_tic("Nodded Slowly", workspace_dir=root)
    assert r2["status"] == "exists"


def test_recheck_plan_budget_parser_cutoff_and_mechanical_delta():
    issues = [
        {"id": "iss_same", "chapter": "chapters/01.md", "exact_quote": "Unchanged line.", "status": "pending", "diagnosis": "d"},
        {"id": "iss_gone", "chapter": "chapters/01.md", "exact_quote": "Old deleted line.", "status": "pending", "diagnosis": "d"},
        {"id": "iss_rep", "chapter": "chapters/01.md", "exact_quote": "phone", "category": "repetition", "status": "pending", "diagnosis": "Repeated ×16"},
    ]
    held = [
        {"id": "h_gone", "chapter": "chapters/01.md", "exact_quote": "Held deleted line.", "status": "pending", "diagnosis": "d"},
    ]
    file_texts = {"chapters/01.md": "Unchanged line.\n\nFresh rewritten paragraph."}

    plan = recheck.plan_recheck(issues, held, file_texts)
    assert [i["id"] for i in plan.unchanged] == ["iss_same"]
    assert {i["id"] for i in plan.changed} == {"iss_gone", "iss_rep", "h_gone"}

    # Mechanical delta resolves repetition issue whose count dropped to 0
    mech = recheck.mechanical_recheck(issues, file_texts["chapters/01.md"])
    assert any(m["issue_id"] == "iss_rep" and m["resolved"] is True and "16 → 0" in m["note"] for m in mech)

    # Budget test across tiers (design 10.4, 14): prompt + max_tokens fits window
    for window in (8192, 16384, 65536):
        sys_p, usr_p, max_tok = recheck.build_recheck_prompt(plan.changed, file_texts, window)
        assert max_tok >= 96
        est_prompt_tok = (len(sys_p) + len(usr_p)) // 4
        assert est_prompt_tok + max_tok < window

    # Cut-off test: parser stops at len(batch) and leaves unanswered items in unanswered list
    verdicts, unanswered = recheck.parse_recheck_lines(
        "iss_gone | no | Rewritten cleanly.\nEXTRA | yes | ignored\n",
        ["iss_gone", "h_gone"],
    )
    assert len(verdicts) == 1 and verdicts[0].applies == "no"
    assert unanswered == ["h_gone"]


def test_harness_fork_flag_added_only_when_supported(monkeypatch):
    monkeypatch.setattr(assist.harness_env, "which_harness", lambda cmd: f"/usr/bin/{cmd}")
    argv_claude = assist._resolve_harness_argv("claude-code", "hi", "/ws", resume_id="sess_123", fork=True)
    assert "--resume" in argv_claude and "sess_123" in argv_claude and "--fork-session" in argv_claude

    with pytest.raises(ValueError, match="does not support session forking"):
        assist._resolve_harness_argv("agy", "hi", "/ws", resume_id="sess_123", fork=True)


def test_audits_load_cached_audit_facts_nested_layout(tmp_path):
    cache = audits.audit_cache_dir(tmp_path)
    (cache / "timeline_markers" / "chapters").mkdir(parents=True, exist_ok=True)
    (cache / "timeline_markers" / "chapters" / "01.json").write_text(json.dumps({"day": "Wednesday"}), encoding="utf-8")
    (cache / "phys_elena" / "chapters").mkdir(parents=True, exist_ok=True)
    (cache / "phys_elena" / "chapters" / "01.json").write_text(json.dumps({"injury": "left wrist"}), encoding="utf-8")

    res = audits.load_cached_audit_facts(tmp_path, kinds=["timeline", "physical_continuity"])
    assert res["count"] == 2
    assert "Wednesday" in res["summary_text"]
    assert "left wrist" in res["summary_text"]


def test_mechanical_recheck_handles_prose_metrics_finding_shape():
    items = [{
        "id": "iss_tic",
        "category": "known_tic",
        "title": "Known tic 'nodded' ×5",
        "diagnosis": "Recurring tic.",
        "exact_quote": "nodded",
        "metric": {"count": 5},
        "status": "pending",
    }]
    mech = recheck.mechanical_recheck(items, "He nodded once and left.")
    assert len(mech) == 1
    assert mech[0]["note"] == "nodded: 5 → 1"
    assert mech[0]["resolved"] is True
