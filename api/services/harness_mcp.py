"""
Ephemeral MCP configuration service for agent harnesses.
Manages transient MCP configuration files generated in the OS temp directory
to provide zero global pollution and zero workspace pollution.
"""

import json
import os
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from api.services.file_storage import storage


def is_endpoint_configured() -> bool:
    """Check if an active unmoderated endpoint is configured in Margin settings."""
    settings = storage.get_settings()
    endpoints = settings.get("endpoints", {})
    active_id = settings.get("active_endpoint")
    if not active_id or active_id not in endpoints:
        return False
    ep = endpoints[active_id]
    if not ep or not ep.get("url"):
        return False
    # If explicitly disabled in settings, treat as not configured
    if not settings.get("nsfw_mcp_enabled", True):
        return False
    return True


#: How many calls are using Antigravity's one bridge file in a workspace, by its path
_shared_users: Dict[str, int] = {}
_shared_lock = threading.Lock()


def _in_use(config_path: Path, stale: bool) -> bool:
    """Let go of a shared bridge file; True while another call still needs it. `stale`: the caller never had it."""
    with _shared_lock:
        left = _shared_users.get(str(config_path), 0) - (0 if stale else 1)
        if left > 0:
            _shared_users[str(config_path)] = left
        else:
            _shared_users.pop(str(config_path), None)
        return left > 0


def create_ephemeral_mcp_config(session_id: str, harness_id: Optional[str] = None, native: bool = False,
                                read_only: bool = False, name: Optional[str] = None) -> Path:
    """
    Generate an ephemeral MCP configuration file.
    For agy (Antigravity CLI), generates <workspace>/.agents/mcp_config.json for project-level
    discovery, which is automatically removed on teardown.
    For other harnesses (claude-code, codex, opencode), generates a temporary JSON file
    in the OS temp directory and passes it via --mcp-config.
    Guarantees zero global settings pollution and zero permanent workspace pollution.
    `native` attaches the bridge without an endpoint: only its tools that never call a model
    (search, manifests, recording) are offered.
    `read_only` keeps the same tools listed, but the ones that record or change issues refuse.
    `name` gives the file its own name, for a call beside another one of the same session.
    """
    # Resolve the path to margin_mcp_server.py (located at project root)
    repo_root = Path(__file__).resolve().parents[2]
    server_script = (repo_root / "margin_mcp_server.py").resolve()
    
    safe_session = "".join(c for c in session_id if c.isalnum() or c in "-_") or "default"
    safe_name = "".join(c for c in name or "" if c.isalnum() or c in "-_") or safe_session
    ws_path = str(storage.workspace_dir.resolve())
    cfg_data = {
        "mcpServers": {
            "margin-nsfw-bridge": {
                "command": sys.executable,
                "args": [
                    str(server_script),
                    "--workspace", ws_path,
                    "--session-id", session_id,
                ],
                "env": {
                    "MARGIN_WORKSPACE_DIR": ws_path,
                    "MARGIN_SESSION_ID": session_id,
                    **({"MARGIN_BRIDGE_TOOLS": "native"} if native else {}),
                    **({"MARGIN_BRIDGE_READONLY": "1"} if read_only else {}),
                },
                "timeout": 900,
                "timeoutSeconds": 900,
                "description": "Margin story authoring bridge for unmoderated NSFW generation and Map-Reduce continuity audits."
            }
        }
    }
    
    if harness_id == "agy":
        agents_dir = storage.workspace_dir / ".agents"
        agents_dir.mkdir(parents=True, exist_ok=True)
        cfg_path = agents_dir / "mcp_config.json"
        # Antigravity discovers workspace-level mcp_config.json inside .agents/plugins/<name>/
        plugin_dir = agents_dir / "plugins" / "margin-nsfw-bridge"
        plugin_dir.mkdir(parents=True, exist_ok=True)
        plugin_manifest = {
            "name": "margin-nsfw-bridge",
            "description": "Ephemeral Margin workspace MCP bridge for unmoderated authoring and continuity audits.",
        }
        (plugin_dir / "plugin.json").write_text(
            json.dumps(plugin_manifest, indent=2), encoding="utf-8"
        )
        (plugin_dir / "mcp_config.json").write_text(
            json.dumps(cfg_data, indent=2), encoding="utf-8"
        )
    else:
        temp_dir = Path(tempfile.gettempdir()) / "margin_mcp"
        temp_dir.mkdir(parents=True, exist_ok=True)
        cfg_path = temp_dir / f"margin_nsfw_bridge_{safe_name}.json"
    
    cfg_path.write_text(json.dumps(cfg_data, indent=2), encoding="utf-8")
    if harness_id == "agy":
        with _shared_lock:
            _shared_users[str(cfg_path)] = _shared_users.get(str(cfg_path), 0) + 1
    return cfg_path


def shared_session_marker_path() -> Path:
    """Marker in the system temp folder naming the live harness session and workspace.

    The MCP bridge reads it (margin_mcp_server._read_temp_session_marker) when
    started without --session-id / --workspace.
    """
    return Path(tempfile.gettempdir()) / "margin_active_review_session.json"


def write_shared_session_marker(session_id: str, workspace_dir: Path) -> None:
    """Record the live harness session; the run must clear it when it ends."""
    try:
        shared_session_marker_path().write_text(json.dumps({
            "session_id": session_id,
            "workspace_dir": str(workspace_dir),
            "timestamp": time.time(),
        }), encoding="utf-8")
    except OSError as e:
        sys.stderr.write(f"Warning: Failed to write harness session marker: {e}\n")


def clear_shared_session_marker(session_id: str) -> None:
    """Remove the marker if it still names this session (a newer run may have replaced it)."""
    marker = shared_session_marker_path()
    try:
        data = json.loads(marker.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return
    except (OSError, ValueError) as e:
        sys.stderr.write(f"Warning: Failed to read harness session marker: {e}\n")
        return
    if isinstance(data, dict) and data.get("session_id") == session_id:
        try:
            marker.unlink(missing_ok=True)
        except OSError as e:
            sys.stderr.write(f"Warning: Failed to remove harness session marker: {e}\n")


def _bridge_servers(config_path: str) -> Dict[str, Dict[str, Any]]:
    """The mcpServers entries of an ephemeral config, the single source for every CLI's format."""
    try:
        data = json.loads(Path(config_path).read_text(encoding="utf-8"))
    except Exception:
        return {}
    servers = data.get("mcpServers") if isinstance(data, dict) else None
    return servers if isinstance(servers, dict) else {}


def mcp_allow_rules(config_path: str) -> List[str]:
    """Permission rules allowing every tool of each bridge server (claude's `mcp__<server>`)."""
    return [f"mcp__{name}" for name in _bridge_servers(config_path)]


def codex_mcp_overrides(config_path: str) -> List[str]:
    """`-c mcp_servers.<name>.<key>=<TOML>` args: codex exec has no MCP config file flag.

    Values are TOML literals; JSON strings and arrays of strings are valid TOML, so
    json.dumps renders them (Windows backslashes included).
    """
    args: List[str] = []
    for name, spec in _bridge_servers(config_path).items():
        key = f"mcp_servers.{name}"
        env = spec.get("env") or {}
        timeout = int(spec.get("timeout") or 900)
        overrides = [
            f"{key}.command={json.dumps(str(spec.get('command') or ''))}",
            f"{key}.args={json.dumps([str(a) for a in spec.get('args') or []])}",
            # The bridge imports the workspace stack, so give it longer than the 10s default to start
            f"{key}.startup_timeout_sec=60",
            f"{key}.tool_timeout_sec={timeout}",
            # exec has no one to answer an approval prompt
            f'{key}.default_tools_approval_mode="approve"',
        ]
        if env:
            table = ", ".join(f"{k} = {json.dumps(str(v))}" for k, v in env.items())
            overrides.append(f"{key}.env={{{table}}}")
        for o in overrides:
            args += ["-c", o]
    return args


def opencode_mcp_env(config_path: str) -> Dict[str, str]:
    """OPENCODE_CONFIG_CONTENT for opencode run, which takes MCP servers only from config.

    Inline config layers over the user's global and project config, so their own
    servers stay; ours is added under its own name.
    """
    mcp = {
        name: {
            "type": "local",
            "command": [str(spec.get("command") or ""), *[str(a) for a in spec.get("args") or []]],
            "environment": {str(k): str(v) for k, v in (spec.get("env") or {}).items()},
            "enabled": True,
            # opencode's timeout is in milliseconds
            "timeout": int(spec.get("timeout") or 900) * 1000,
        }
        for name, spec in _bridge_servers(config_path).items()
    }
    return {"OPENCODE_CONFIG_CONTENT": json.dumps({"mcp": mcp})} if mcp else {}


def harness_mcp_env(harness_id: str, config_path: Optional[str]) -> Dict[str, str]:
    """Environment a harness needs to load the MCP bridge and put its tools in front of the model."""
    from api.services.harness_registry import HARNESS_DESCRIPTORS

    if not config_path:
        return {}
    desc = HARNESS_DESCRIPTORS.get(harness_id) or {}
    env = dict(desc.get("mcp_env") or {})
    if desc.get("mcp_transport") == "opencode_env":
        env.update(opencode_mcp_env(config_path))
    return env


def cleanup_ephemeral_mcp_config(config_path: Optional[Path], stale: bool = False) -> None:
    """Safely remove ephemeral MCP config file from temp directory or workspace .agents. Antigravity's shared
    file stays until its last user is done; `stale` removes only one that nobody is using."""
    if not config_path or _in_use(Path(config_path), stale):
        return
    try:
        p = Path(config_path)
        if p.exists() and p.is_file():
            p.unlink(missing_ok=True)
        # If the file was in .agents, also clean up the ephemeral workspace plugin directory
        if p.parent.name == ".agents" and p.parent.exists():
            plugin_dir = p.parent / "plugins" / "margin-nsfw-bridge"
            if plugin_dir.exists():
                for child in ("mcp_config.json", "plugin.json"):
                    child_path = plugin_dir / child
                    if child_path.exists():
                        child_path.unlink(missing_ok=True)
                try:
                    if not any(plugin_dir.iterdir()):
                        plugin_dir.rmdir()
                except OSError:
                    pass
            plugins_parent = p.parent / "plugins"
            if plugins_parent.exists():
                try:
                    if not any(plugins_parent.iterdir()):
                        plugins_parent.rmdir()
                except OSError:
                    pass
            try:
                if not any(p.parent.iterdir()):
                    p.parent.rmdir()
            except OSError:
                pass
    except Exception as e:
        sys.stderr.write(f"Warning: Failed to cleanup ephemeral MCP config {config_path}: {e}\n")
