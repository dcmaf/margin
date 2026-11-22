"""The shared harness session marker in the system temp folder.

It tells an MCP bridge started without explicit arguments which session and
workspace are live, so every run that writes it must remove it when done.
(conftest.py isolates the temp folder, so these tests never see the app's.)
"""
import json
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.services.file_storage import storage
from api.services.harness_mcp import (
    clear_shared_session_marker,
    shared_session_marker_path,
    write_shared_session_marker,
)


@pytest.fixture
def workspace(tmp_path):
    orig = storage.workspace_dir
    ws = tmp_path / "ws"
    (ws / "chapters").mkdir(parents=True)
    (ws / "chapters" / "01.md").write_text("Marcus wore a blue coat.", encoding="utf-8")
    storage.workspace_dir = ws
    shared_session_marker_path().unlink(missing_ok=True)
    yield ws
    storage.workspace_dir = orig
    shared_session_marker_path().unlink(missing_ok=True)


def test_write_then_clear_removes_the_marker(workspace):
    write_shared_session_marker("s1", workspace)
    data = json.loads(shared_session_marker_path().read_text(encoding="utf-8"))
    assert data["session_id"] == "s1"
    assert data["workspace_dir"] == str(workspace)
    clear_shared_session_marker("s1")
    assert not shared_session_marker_path().exists()


def test_clear_leaves_another_sessions_marker(workspace):
    write_shared_session_marker("newer-run", workspace)
    clear_shared_session_marker("older-run")
    assert json.loads(shared_session_marker_path().read_text(encoding="utf-8"))["session_id"] == "newer-run"


def test_clear_tolerates_missing_or_corrupt_marker(workspace):
    clear_shared_session_marker("s1")  # missing: no error
    shared_session_marker_path().write_text("{not json", encoding="utf-8")
    clear_shared_session_marker("s1")  # corrupt: left alone, no error
    assert shared_session_marker_path().exists()


def _assist_harness_run(session_id: str, seen: dict, fail: bool = False):
    async def fake_run_harness(argv, cwd, stop_event, queue, extra_env=None):
        marker = shared_session_marker_path()
        seen["during"] = json.loads(marker.read_text(encoding="utf-8")) if marker.exists() else None
        if fail:
            await queue.put(("chunk", "boom\n"))
            await queue.put(("done", 1))
        else:
            await queue.put(("chunk", '{"type":"result","result":"Done."}\n'))
            await queue.put(("done", 0))

    with patch("api.routers.assist.run_harness", side_effect=fake_run_harness), \
         patch("api.services.harness_env.which_harness", return_value="/bin/claude"), \
         patch("api.routers.assist.is_endpoint_configured", return_value=False):
        res = TestClient(app).post("/api/assist/simple", json={
            "message": "Tighten the opening.",
            "mode": "chat",
            "harness": "claude-code",
            "session_id": session_id,
            "active_file_path": "chapters/01.md",
        })
    assert res.status_code == 200
    return res.text


@pytest.mark.parametrize("fail", [False, True])
def test_assist_harness_run_removes_its_marker(workspace, fail):
    """Regression: assist harness runs wrote the marker and never removed it."""
    seen: dict = {}
    _assist_harness_run("assist-marker-1", seen, fail=fail)
    assert seen["during"] and seen["during"]["session_id"] == "assist-marker-1"
    assert not shared_session_marker_path().exists()
