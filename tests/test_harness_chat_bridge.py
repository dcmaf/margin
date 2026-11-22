"""Chat-mode harness runs get the margin-nsfw-bridge when an endpoint is configured.

Regression: the bridge was attached only in edit mode, so chat harness runs
(which edit files too) could not see margin_search or any other bridge tool.
"""
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.routers.assist import _bridge_directive
from api.services.file_storage import storage
from api.services.harness_mcp import shared_session_marker_path


@pytest.fixture
def workspace(tmp_path):
    orig = storage.workspace_dir
    ws = tmp_path / "ws"
    (ws / "chapters").mkdir(parents=True)
    (ws / "chapters" / "01.md").write_text("Marcus wore a blue coat.", encoding="utf-8")
    storage.workspace_dir = ws
    yield ws
    storage.workspace_dir = orig
    shared_session_marker_path().unlink(missing_ok=True)


def _run(mode: str, endpoint: bool, session_id: str) -> dict:
    seen: dict = {}

    async def fake_run_harness(argv, cwd, stop_event, queue, extra_env=None):
        seen["argv"] = list(argv)
        seen["prompt"] = (argv.stdin_data or b"").decode("utf-8")
        cfg = next((a for a in argv if a.endswith(".json") and "mcp" in a.lower()), None)
        seen["config_existed"] = bool(cfg and Path(cfg).exists())
        await queue.put(("chunk", '{"type":"result","result":"Done."}\n'))
        await queue.put(("done", 0))

    with patch("api.routers.assist.run_harness", side_effect=fake_run_harness), \
         patch("api.services.harness_env.which_harness", return_value="/bin/claude"), \
         patch("api.routers.assist.is_endpoint_configured", return_value=endpoint):
        res = TestClient(app).post("/api/assist/simple", json={
            "message": "Where did Marcus get the coat?",
            "mode": mode,
            "harness": "claude-code",
            "session_id": session_id,
            "active_file_path": "chapters/01.md",
        })
    assert res.status_code == 200
    return seen


@pytest.mark.parametrize("mode", ["chat", "edit"])
def test_bridge_attached_with_directive_when_endpoint_configured(workspace, mode):
    seen = _run(mode, endpoint=True, session_id=f"bridge-{mode}")
    assert "--mcp-config" in seen["argv"]
    assert seen["config_existed"]
    assert any(a.startswith("--allowedTools=") and "mcp__margin-nsfw-bridge" in a for a in seen["argv"])
    assert seen["prompt"].startswith("--- MARGIN NSFW & MCP BRIDGE DIRECTIVE ---")
    assert "margin_search(" in seen["prompt"]


@pytest.mark.parametrize("mode", ["chat", "edit"])
def test_no_bridge_or_directive_without_endpoint(workspace, mode):
    seen = _run(mode, endpoint=False, session_id=f"nobridge-{mode}")
    assert "--mcp-config" not in seen["argv"]
    assert "margin-nsfw-bridge" not in seen["prompt"]
    assert "margin_search" not in seen["prompt"]


def test_directive_names_where_the_request_is():
    assert "the USER MESSAGE" in _bridge_directive("the USER MESSAGE")
    assert "`INSTRUCTION`" not in _bridge_directive("the USER MESSAGE")
    assert "`INSTRUCTION`" in _bridge_directive("`INSTRUCTION`")
