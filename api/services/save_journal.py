"""In-memory journal of the texts Margin itself wrote to workspace files.

Why it exists: a Discuss turn runs without the write lease and without held autosaves, so the
author can keep typing while the agent works. Both the author's autosave and the agent write the
same workspace, and a before/after snapshot cannot tell them apart. Every Margin-side write
(autosave, accepting or rejecting a changeset, a finished Propose turn) is recorded here, so
changeset capture can discount text the author or Margin put on disk during the turn.

The journal is bounded (the latest text per path, a capped number of paths), thread-safe, and
deliberately imports nothing from storage or changesets so both can use it.
"""
from __future__ import annotations

import os
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Optional, Tuple, Union

MAX_PATHS = 256

_lock = threading.Lock()
_seq = 0
_latest: "OrderedDict[str, Tuple[int, str]]" = OrderedDict()


def normalise(text: str) -> str:
    """LF endings and one trailing newline for non-empty text, as Margin writes files."""
    out = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    if out and not out.endswith("\n"):
        out += "\n"
    return out


def _key(path: Union[str, Path]) -> str:
    try:
        resolved = Path(path).resolve()
    except (OSError, RuntimeError):
        resolved = Path(os.path.abspath(str(path)))
    return os.path.normcase(str(resolved))


def mark() -> int:
    """Current sequence number; `last_since` reports only records made after it."""
    with _lock:
        return _seq


def record(path: Union[str, Path], text: str) -> None:
    """Remember `text` as the latest content Margin wrote to `path`."""
    global _seq
    key = _key(path)
    with _lock:
        _seq += 1
        _latest.pop(key, None)
        _latest[key] = (_seq, normalise(text))
        while len(_latest) > MAX_PATHS:
            _latest.popitem(last=False)


def last_since(path: Union[str, Path], since: int) -> Optional[str]:
    """Latest text Margin wrote to `path` after `since`, or None if it wrote nothing."""
    with _lock:
        entry = _latest.get(_key(path))
    if entry is None or entry[0] <= since:
        return None
    return entry[1]
