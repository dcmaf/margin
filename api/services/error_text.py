"""Short, path-free error text for run notes and SSE events.

Raw exception text can carry absolute filesystem paths (and, for harness failures, CLI output).
`safe_error` logs the full detail server-side only and returns a message that is safe to persist
in `run.json` or send to the browser.
"""
from __future__ import annotations

import re

MAX_ERROR_CHARS = 300

_WINDOWS_PATH = re.compile(r"[A-Za-z]:[\\/][^\s'\"`)\]]*")
_UNC_PATH = re.compile(r"\\\\[^\s'\"`)\]]+")
_POSIX_PATH = re.compile(r"(?<![\w.:/])(?:/[^\s/'\"`)\]]+)+/?")


def scrub_paths(text: str) -> str:
    """Replace absolute Windows/UNC/POSIX paths with `<path>`."""
    text = _WINDOWS_PATH.sub("<path>", text)
    text = _UNC_PATH.sub("<path>", text)
    return _POSIX_PATH.sub("<path>", text)


def safe_error(exc: BaseException, *, log: bool = True) -> str:
    """A short message for `exc` with no absolute paths; details are printed server-side only."""
    if log:
        print(f"[Review] {type(exc).__name__}: {exc}")
    if isinstance(exc, OSError) and not isinstance(exc, TimeoutError):
        return "A file operation failed."
    text = re.sub(r"\s+", " ", scrub_paths(str(exc) or "")).strip()
    if not text:
        return f"{type(exc).__name__}"
    return text if len(text) <= MAX_ERROR_CHARS else text[: MAX_ERROR_CHARS - 1].rstrip() + "…"
