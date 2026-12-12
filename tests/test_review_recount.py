"""Recount of one mechanical finding: the pure service and the recount route.

Each route test gets its own temp workspace and settings file; the module-level `storage`
globals are patched to it (tests/conftest.py already points MARGIN_CONFIG_DIR at a temp dir).
"""
import json
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.services import prose_metrics, review_recount
from api.services import review_runs as rr
from api.services.file_storage import FileStorageService

CH = "chapters/01-harbour.md"
SENTENCES = [
    "The lamp turned above the harbour.",
    "Ada lit a lamp again before the tide.",
    "Tom carried one lamp more down to the boats.",
    "A lamp swung from the mast of the ferry.",
    "Her lamp guttered in the wind by the steps.",
    "The keeper trimmed the lamp at dusk.",
]
TEXT = "# Harbour\n\n" + "\n\n".join(SENTENCES) + "\n"


def lamp_finding(text: str = TEXT) -> dict:
    metrics = prose_metrics.compute_metrics(text)
    found = [f for f in prose_metrics.metrics_to_findings(metrics, CH, text) if f["metric"].get("text") == "lamp"]
    assert found, "the fixture text must flag 'lamp'"
    return found[0]


# ---------------------------------------------------------------------------
# Service
# ---------------------------------------------------------------------------

def test_still_flagged_gets_fresh_count_and_occurrences_and_keeps_kept_marks():
    issue = lamp_finding()
    assert issue["metric"]["count"] == 6
    issue["anchors"][3]["kept"] = True  # "A lamp swung from the mast"
    edited = TEXT.replace("Ada lit a lamp again", "Ada lit a candle again")

    result = review_recount.recount_issue(issue, edited)

    assert result.flagged is True
    assert (result.previous_count, result.count) == (6, 5)
    anchors = result.fields["anchors"]
    assert len(anchors) == 5
    assert all("candle" not in a["prefix"] + a["exact_quote"] for a in anchors)
    assert [a.get("kept", False) for a in anchors] == [False, False, True, False, False]
    assert "×5" in result.fields["title"]
    assert result.note == "Recounted: 6 → 5 uses, flagged at 5."


def test_below_threshold_is_not_flagged_and_reports_the_new_count():
    issue = lamp_finding()
    edited = TEXT.replace("Ada lit a lamp", "Ada lit a candle").replace("Her lamp guttered", "Her torch guttered")

    result = review_recount.recount_issue(issue, edited)

    assert result.flagged is False
    assert (result.count, result.threshold) == (4, 5)
    assert result.fields == {"metric": {**issue["metric"], "count": 4}}
    assert result.note == "Recounted: 6 → 4 uses, under the limit of 5."


def test_an_opening_below_threshold_counts_only_sentence_openings():
    # Three sentences open with "I didn't"; a fourth use sits mid-sentence and is not an opening
    text = "# Studio\n\nI didn't know why. I didn't ask. I didn't sleep. Then I said it, and I didn't move.\n"
    metrics = prose_metrics.compute_metrics(text)
    issue = next(f for f in prose_metrics.metrics_to_findings(metrics, CH, text) if f["metric"].get("kind") == "opening")
    assert issue["metric"]["count"] == 3
    edited = text.replace("I didn't sleep.", "I was up all night.")

    result = review_recount.recount_issue(issue, edited)

    assert result.flagged is False
    assert (result.count, result.threshold) == (2, 3)
    assert result.note == "Recounted: 3 → 2 uses, under the limit of 3."


def test_opening_count_ignores_mid_sentence_uses_and_case():
    text = "I didn't go. Then I didn't stay.\n\ni didn't care. \"I didn't ask.\""
    assert prose_metrics.opening_count(text, "i didn't") == 3
    assert prose_metrics.opening_count(text, "") == 0


def test_model_findings_cannot_be_recounted():
    with pytest.raises(ValueError):
        review_recount.recount_issue({"id": "x", "origin": "review", "chapter": CH}, TEXT)


def test_a_kept_mark_needs_the_same_words_beside_it():
    old = [{"exact_quote": "lamp", "prefix": "Ada lit a ", "suffix": " again", "kept": True}]
    moved = [{"exact_quote": "lamp", "prefix": "Tom carried one ", "suffix": " more"},
             {"exact_quote": "lamp", "prefix": "Ada lit a ", "suffix": " later"}]
    assert [a.get("kept", False) for a in review_recount.carry_kept(old, moved)] == [False, True]


# ---------------------------------------------------------------------------
# Route
# ---------------------------------------------------------------------------

def make_storage(tmp_path: Path) -> FileStorageService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    st = FileStorageService.__new__(FileStorageService)
    st.base_dir, st.workspace_dir, st.outputs_dir = tmp_path, ws, ws / "outputs"
    st.settings_path = tmp_path / "settings.json"
    st.settings_path.write_text(json.dumps({"ignored_ref_files": [], "pinned_ref_files": []}), encoding="utf-8")
    return st


@pytest.fixture
def client(tmp_path):
    st = make_storage(tmp_path)
    (st.workspace_dir / CH).parent.mkdir(parents=True, exist_ok=True)
    patches = [patch(f"{mod}.storage", st) for mod in (
        "api.routers.review_runs", "api.services.review_runs", "api.services.review_templates")]
    for p in patches:
        p.start()
    rr.create_run({"run_id": "rev_recount", "template_id": "line-edit", "target": CH, "status": "complete"})
    yield TestClient(app), st
    for p in patches:
        p.stop()


def write_chapter(st: FileStorageService, text: str) -> None:
    with open(st.workspace_dir / CH, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)


def test_route_recounts_and_stores_the_fresh_occurrences(client):
    api, st = client
    issue = lamp_finding()
    rr.save_issues("rev_recount", [issue], [])
    write_chapter(st, TEXT.replace("Ada lit a lamp again", "Ada lit a candle again"))

    res = api.post(f"/api/assist/review/runs/rev_recount/issues/{issue['id']}/recount")

    assert res.status_code == 200
    body = res.json()
    assert body["flagged"] is True and body["count"] == 5
    stored = rr.get_run("rev_recount")["issues"][0]
    assert stored["metric"]["count"] == 5 and len(stored["anchors"]) == 5


def test_route_reports_an_unflagged_count(client):
    api, st = client
    issue = lamp_finding()
    rr.save_issues("rev_recount", [issue], [])
    write_chapter(st, TEXT.replace("lamp", "light"))

    body = api.post(f"/api/assist/review/runs/rev_recount/issues/{issue['id']}/recount").json()

    assert body["flagged"] is False and body["count"] == 0
    assert body["note"] == "Recounted: 6 → 0 uses, under the limit of 5."


def test_route_refuses_model_findings_and_unknown_issues(client):
    api, _st = client
    rr.save_issues("rev_recount", [{"id": "span_1", "kind": "span", "title": "t", "category": "style",
                                     "severity": "minor", "diagnosis": "d", "origin": "review",
                                     "anchors": [{"file": CH, "prefix": "", "exact_quote": "lamp", "suffix": ""}]}], [])
    assert api.post("/api/assist/review/runs/rev_recount/issues/span_1/recount").status_code == 400
    assert api.post("/api/assist/review/runs/rev_recount/issues/nope/recount").status_code == 404
