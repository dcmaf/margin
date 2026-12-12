"""The MCP bridge must read settings from $MARGIN_CONFIG_DIR when it is set.

Without the override it read the user's real settings file during tests, so the
outcome of margin_edit_scene tests depended on the author's own Harness settings.
"""
import os
from pathlib import Path


def test_mcp_server_config_dir_honors_margin_config_dir():
    import margin_mcp_server

    expected = Path(os.environ["MARGIN_CONFIG_DIR"].strip())
    assert margin_mcp_server._CONFIG_DIR == expected
