"""Session-wide isolation from the user's real Margin settings and app state.

`api.services.file_storage` builds a module-level `storage` on import, which
reads settings.json and creates folders in the linked workspace. Pointing
$MARGIN_CONFIG_DIR at a throwaway folder before any test imports it means
no test can read or write the real settings file or touch the user's linked
workspace: with no settings there, storage falls back to the repo's
sample-workspace. (The default-workspace override is deliberately left
alone; tests that build their own FileStorageService rely on the
<base_dir>/sample-workspace fallback.)

The system temp directory is isolated too. A running Margin app keeps a
shared harness marker there (`margin_active_review_session.json`, holding the
live session id and workspace path), which the MCP server reads before
anything else. Sharing it would let tests pick up the app's live session and
workspace, and let tests overwrite or delete the marker of a run in progress.
"""
import os
import shutil
import tempfile

_ISOLATED_TEMP = tempfile.mkdtemp(prefix="margin-test-tmp-")
tempfile.tempdir = _ISOLATED_TEMP

_ISOLATED_CONFIG = None
if not os.environ.get("MARGIN_CONFIG_DIR", "").strip():
    _ISOLATED_CONFIG = tempfile.mkdtemp(prefix="margin-test-config-")
    os.environ["MARGIN_CONFIG_DIR"] = _ISOLATED_CONFIG


def pytest_sessionfinish(session, exitstatus):
    # The config folder lives inside the isolated temp folder when we made it.
    if _ISOLATED_CONFIG:
        shutil.rmtree(_ISOLATED_CONFIG, ignore_errors=True)
    shutil.rmtree(_ISOLATED_TEMP, ignore_errors=True)
