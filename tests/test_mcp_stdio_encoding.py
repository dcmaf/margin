"""The MCP bridge speaks UTF-8 with LF line endings, whatever the locale or environment.

On Windows, Python opens piped stdio with the system code page, so a harness's UTF-8 dashes and
arrows were saved to issues.json as mojibake. These tests start the real server as a subprocess
and send it raw UTF-8 bytes; everything lives in a temp workspace and settings folder.
"""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

import margin_mcp_server

SERVER = Path(margin_mcp_server.__file__).resolve()
RUN_ID = "rev_utf8"
NOTE = "Cut the echo \u2014 door \u2192 window\u2026 \u201cshe\u2019d left\u201d"

# PYTHONIOENCODING=cp1252 also reproduces the Windows default on Linux and macOS
ENVIRONMENTS = {
    "nothing-set": {},
    "legacy-code-page": {"PYTHONUTF8": "0", "PYTHONIOENCODING": "cp1252"},
    "utf8-mode": {"PYTHONUTF8": "1"},
}


@pytest.fixture
def workspace(tmp_path):
    ws = tmp_path / "ws"
    run_dir = ws / "outputs" / "reviews" / RUN_ID
    run_dir.mkdir(parents=True)
    issue = {"id": "iss_1", "run_id": RUN_ID, "kind": "span", "title": "Door", "category": "style",
             "severity": "minor", "diagnosis": "Weak verb.", "chapter": "chapters/01.md",
             "exact_quote": "She glanced at the door.", "status": "pending"}
    (run_dir / "run.json").write_text(json.dumps({"run_id": RUN_ID, "status": "running"}), encoding="utf-8")
    (run_dir / "issues.json").write_text(json.dumps({"queue": [issue], "held": []}), encoding="utf-8")
    return ws


def _server_env(tmp_path: Path, ws: Path, overrides: dict) -> dict:
    """This process's environment minus Python and Margin settings, with every folder a temp one."""
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("PYTHON", "MARGIN_"))}
    dirs = {name: tmp_path / name for name in ("config", "tmp")}
    for folder in dirs.values():
        folder.mkdir()
    env.update({"MARGIN_CONFIG_DIR": str(dirs["config"]), "MARGIN_DEFAULT_WORKSPACE_DIR": str(ws),
                "MARGIN_BRIDGE_TOOLS": "native", "PYTHONDONTWRITEBYTECODE": "1"})
    env.update({name: str(dirs["tmp"]) for name in ("TEMP", "TMP", "TMPDIR")})
    env.update(overrides)
    return env


def _call_resolve(tmp_path: Path, ws: Path, overrides: dict, note: bytes) -> bytes:
    """Send one margin_resolve_issue request as raw bytes; returns the server's raw stdout."""
    request = json.dumps({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "margin_resolve_issue",
                   "arguments": {"run_id": RUN_ID, "issue_id": "iss_1", "note": "@NOTE@"}},
    }).encode("ascii").replace(b"@NOTE@", note)
    listing = b'{"jsonrpc": "2.0", "id": 2, "method": "tools/list"}'
    proc = subprocess.run(
        [sys.executable, str(SERVER), "--workspace", str(ws), "--session-id", RUN_ID],
        input=request + b"\n" + listing + b"\n", capture_output=True, timeout=60,
        cwd=tmp_path, env=_server_env(tmp_path, ws, overrides),
    )
    assert proc.returncode == 0, proc.stderr.decode("utf-8", errors="replace")
    return proc.stdout


def _saved_note(ws: Path) -> str:
    data = json.loads((ws / "outputs" / "reviews" / RUN_ID / "issues.json").read_text(encoding="utf-8"))
    return data["queue"][0]["resolution"]["note"]


@pytest.mark.parametrize("overrides", ENVIRONMENTS.values(), ids=ENVIRONMENTS.keys())
def test_utf8_note_survives_the_bridge(tmp_path, workspace, overrides):
    out = _call_resolve(tmp_path, workspace, overrides, NOTE.encode("utf-8"))

    replies = [json.loads(line) for line in out.decode("utf-8").splitlines()]
    assert [r["id"] for r in replies] == [1, 2]
    assert json.loads(replies[0]["result"]["content"][0]["text"]).get("status") != "error"
    assert _saved_note(workspace) == NOTE
    assert b"\r" not in out


def test_dashes_arrows_and_ellipses_are_not_garbled(tmp_path, workspace):
    """The reported symptom: these decode under cp1252 without an error, as mojibake."""
    note = "door \u2014 window \u2192 hall\u2026"
    _call_resolve(tmp_path, workspace, {}, note.encode("utf-8"))

    assert _saved_note(workspace) == note


def test_invalid_utf8_does_not_stop_the_server(tmp_path, workspace):
    out = _call_resolve(tmp_path, workspace, {}, b"bad \xff byte")

    assert _saved_note(workspace) == "bad \ufffd byte"
    assert [json.loads(line)["id"] for line in out.splitlines()] == [1, 2]


def test_delegated_harness_output_is_read_as_utf8(workspace, monkeypatch):
    """The bridge's own harness fallback reads the CLI's UTF-8 output, not the system code page."""
    real_run = subprocess.run
    reply = json.dumps({"type": "message", "text": NOTE}, ensure_ascii=False).encode("utf-8")
    fake_cli = [sys.executable, "-c", f"import sys; sys.stdout.buffer.write({reply!r})"]

    monkeypatch.setenv("MARGIN_WORKSPACE_DIR", str(workspace))
    monkeypatch.setattr(margin_mcp_server, "_which_harness", lambda name: name)
    monkeypatch.setattr(margin_mcp_server.subprocess, "run", lambda argv, **kw: real_run(fake_cli, **kw))

    assert margin_mcp_server.call_harness([{"role": "user", "content": "Audit"}]) == NOTE
