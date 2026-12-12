"""Capability profile, tiers and per-template availability (design 8.2, 8.3)."""
import json
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.services import prompt_files
from api.services import review_capabilities as rc
from api.services.file_storage import FileStorageService
from api.services.review_service import MIN_REVIEW_CONTEXT_TOKENS
from api.services.review_templates import parse_template

TRIAGE_CHARS = 3500            # → 1,000 tokens at 3.5 chars per token
SYSTEM = 1000 + rc.TEMPLATE_ALLOWANCE_TOKENS
OUT = 320 * 5                  # COMPOSE_OUT_PER_FINDING × COMPOSE_BATCH_SIZE
THINK = 800 + 400 * 5          # compose_think_tokens(5, 0)
CHAPTER = "x" * 31500          # 9,000 tokens


@pytest.fixture(autouse=True)
def prompts(tmp_path, monkeypatch):
    d = tmp_path / "prompts"
    d.mkdir()
    (d / "review-triage.md").write_text("t" * TRIAGE_CHARS, encoding="utf-8")
    monkeypatch.setenv(prompt_files.PROMPTS_DIR_ENV, str(d))
    return d


def endpoint_settings(window=16384, thinking=True, **kw):
    s = {
        "endpoints": {"lm": {"name": "LM Studio", "model": "qwen3-14b", "url": "http://localhost:1234",
                             "context_window": window, "is_thinking": thinking}},
        "active_endpoint": "lm", "ignored_ref_files": [], "pinned_ref_files": [],
    }
    s.update(kw)
    return s


def test_budget_formula():
    assert rc.system_prompt_tokens() == SYSTEM
    assert rc.review_budget(16384, True) == int(16384 * 0.95) - SYSTEM - OUT - THINK
    assert rc.review_budget(16384, False) == int(16384 * 0.95) - SYSTEM - OUT
    assert rc.review_budget(1000, True) == 0


@pytest.mark.parametrize("budget,chapter,harness,window,tier", [
    (50000, 9000, True, None, "agent"),
    (50000, 9000, False, 4096, "minimal"),
    (1000, 100, False, 8192, "minimal"),
    (12000, 9000, False, 16384, "whole"),
    (9500, 9000, False, 16384, "windowed"),
    (5000, 9000, False, 8192, "chunked"),
])
def test_tier_for(budget, chapter, harness, window, tier):
    assert rc.tier_for(budget, chapter, harness, window) == tier


@pytest.mark.parametrize("window,thinking,tier", [
    (8192, True, "chunked"),
    (8192, False, "chunked"),
    (16384, True, "windowed"),
    (16384, False, "whole"),
    (131072, True, "whole"),
    (131072, False, "whole"),
    (6000, False, "minimal"),
])
def test_same_chapter_lands_on_different_tiers(window, thinking, tier):
    profile = rc.review_capabilities(endpoint_settings(window, thinking), "chapters/01.md", None, target_text=CHAPTER)
    assert profile["chapter_tokens"] == 9000
    assert profile["tier"] == tier, profile
    assert profile["context_window"] == window and profile["thinking"] is thinking
    assert profile["features"] == rc.FEATURES[tier]


def test_profile_fields_and_notes():
    profile = rc.review_capabilities(endpoint_settings(16384, True), None, "none", target_text=CHAPTER)
    assert set(profile) == {"mode", "endpoint", "harness", "context_window", "thinking", "budget_tokens",
                            "chapter_tokens", "tier", "features", "notes"}
    assert profile["mode"] == "endpoint" and profile["endpoint"] == "LM Studio (qwen3-14b)"
    assert any("Thinking reserves" in n for n in profile["notes"])
    assert any("summarized" in n for n in profile["notes"])


def test_minimal_notes_explain_what_unlocks_review():
    profile = rc.review_capabilities(endpoint_settings(4096, False), None, None, target_text=CHAPTER)
    assert profile["tier"] == "minimal"
    assert any(f"{MIN_REVIEW_CONTEXT_TOKENS:,}" in n for n in profile["notes"])
    assert any("selection" in n for n in profile["notes"])


def test_harness_modes():
    bridged = rc.review_capabilities(endpoint_settings(), None, "claude-code", target_text=CHAPTER)
    assert bridged["mode"] == "harness+bridge" and bridged["tier"] == "agent" and bridged["harness"] == "Claude Code"
    assert bridged["context_window"] == 200000 and bridged["endpoint"] == "LM Studio (qwen3-14b)"
    alone = rc.review_capabilities({"endpoints": {}, "active_endpoint": None}, None, "claude-code", target_text="")
    assert alone["mode"] == "harness" and alone["endpoint"] is None
    disabled = rc.review_capabilities(endpoint_settings(nsfw_mcp_enabled=False), None, "claude-code", target_text="")
    assert disabled["mode"] == "harness"
    unknown = rc.review_capabilities(endpoint_settings(), None, "not-a-harness", target_text="")
    assert unknown["mode"] == "endpoint"


def test_no_endpoint_note():
    profile = rc.review_capabilities({"endpoints": {}, "active_endpoint": None}, None, None, target_text="short")
    assert profile["endpoint"] is None
    assert any("No endpoint is configured" in n for n in profile["notes"])


def test_lower_tier_steps_down_once():
    assert rc.lower_tier("whole") == "windowed"
    assert rc.lower_tier("windowed") == "chunked"
    assert rc.lower_tier("chunked") == "minimal"
    assert rc.lower_tier("minimal") == "minimal" and rc.lower_tier("agent") == "agent"


def test_values_budget_by_tier():
    base = {"context_window": 16384, "budget_tokens": 10000, "chapter_tokens": 4000}
    assert rc.values_budget({**base, "tier": "agent"}) is None
    assert rc.values_budget({**base, "tier": "whole"}) == int(6000 * 3.5)
    assert rc.values_budget({**base, "tier": "windowed"}) == int(rc.REFERENCE_RESERVE_TOKENS * 3.5)
    assert rc.values_budget({**base, "tier": "chunked"}) == int(10000 * 0.2 * 3.5)


def _tpl(extra=""):
    return parse_template(f"---\nid: t\nname: Developmental pass\noutput: letter\n{extra}---\nBody\n", "t.md", "app")


def test_template_availability_badges():
    whole_needed = _tpl("requires: [whole_chapter]\n")
    chunked = rc.review_capabilities(endpoint_settings(8192, False), None, None, target_text=CHAPTER)
    status = rc.template_availability(whole_needed, chunked)
    assert status["status"] == "unavailable"
    assert "needs the whole chapter in one call (~9,000 tokens)" in status["reason"]
    assert "16K+" in status["reason"]
    adapted = rc.template_availability(_tpl("cross_chapter: true\n"), chunked)
    assert adapted["status"] == "adapted" and "Chunked on this 8K endpoint" in adapted["reason"]
    assert "Cross-chapter checks use cached audit facts only." in adapted["notes"]
    windowed = rc.review_capabilities(endpoint_settings(16384, True), None, None, target_text=CHAPTER)
    assert rc.template_availability(whole_needed, windowed)["status"] == "adapted"
    agent = rc.review_capabilities(endpoint_settings(), None, "claude-code", target_text=CHAPTER)
    assert rc.template_availability(whole_needed, agent) == {"status": "full", "reason": "", "notes": []}
    whole = rc.review_capabilities(endpoint_settings(131072, True), None, None, target_text=CHAPTER)
    assert rc.template_availability(_tpl(), whole)["status"] == "full"


# ---------------------------------------------------------------------------
# Endpoint
# ---------------------------------------------------------------------------

@pytest.fixture
def client(tmp_path):
    ws = tmp_path / "ws"
    (ws / "chapters").mkdir(parents=True)
    (ws / "chapters" / "01.md").write_text(CHAPTER, encoding="utf-8")
    st = FileStorageService.__new__(FileStorageService)
    st.base_dir, st.workspace_dir, st.outputs_dir = tmp_path, ws, ws / "outputs"
    st.settings_path = tmp_path / "settings.json"
    st.settings_path.write_text(json.dumps(endpoint_settings(16384, False)), encoding="utf-8")
    with patch("api.routers.review_runs.storage", st), patch("api.services.review_capabilities.storage", st), \
            patch("api.services.review_templates.storage", st):
        yield TestClient(app)


def test_capabilities_endpoint(client):
    res = client.get("/api/assist/review/capabilities", params={"file": "chapters/01.md"})
    assert res.status_code == 200
    body = res.json()
    assert body["chapter_tokens"] == 9000 and body["tier"] == "whole"
    harness = client.get("/api/assist/review/capabilities", params={"file": "chapters/01.md", "harness": "claude-code"})
    assert harness.json()["tier"] == "agent"


@pytest.mark.parametrize("file,status", [
    ("../outside.md", 403),
    ("chapters/missing.md", 404),
    ("chapters/notes.txt", 400),
    (".git/x.md", 403),
])
def test_capabilities_endpoint_rejects_bad_paths(client, file, status):
    res = client.get("/api/assist/review/capabilities", params={"file": file})
    assert res.status_code == status
    assert "/tmp" not in res.text and "\\" not in res.text
