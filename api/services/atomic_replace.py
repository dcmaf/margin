"""`os.replace` that waits out a file another program has open for a moment.

Windows refuses to replace a file while something reads it (a virus scan, a sync client, the MCP
bridge), usually for a few milliseconds. The MCP bridge imports this too, so keep it dependency-free.
"""
from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Union

# ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
_BUSY_WINERRORS = frozenset({5, 32, 33})
_RETRY_DELAYS = (0.01, 0.02, 0.05, 0.1, 0.2, 0.3, 0.3)  # about a second in all


def replace_file(src: Union[str, Path], dst: Union[str, Path]) -> None:
    """Move `src` over `dst`, retrying briefly while `dst` is in use; the last error is raised."""
    for delay in _RETRY_DELAYS:
        try:
            os.replace(src, dst)
            return
        except OSError as e:
            if getattr(e, "winerror", None) not in _BUSY_WINERRORS:
                raise
        time.sleep(delay)
    os.replace(src, dst)
