"""Review file writes wait out a file another program has open for a moment (Windows sharing errors)."""
import os
import sys
import threading
import time
from unittest.mock import patch

import pytest

import margin_mcp_server
from api.services import review_changesets, review_pipeline, review_runs

REAL_REPLACE = os.replace
WRITERS = {
    "changesets": review_changesets._atomic_write_text,
    "runs": review_runs._write_atomic,
    "session file": review_pipeline._write_atomic_text,
    "bridge": margin_mcp_server._write_text_atomic,
}


def busy_error(code=32):
    err = PermissionError(13, "The file is in use")
    err.winerror = code
    return err


def failing_replace(times, error):
    calls = []

    def replace(src, dst):
        calls.append(dst)
        if len(calls) <= times:
            raise error
        REAL_REPLACE(src, dst)
    return replace, calls


@pytest.mark.parametrize("name", WRITERS)
@pytest.mark.parametrize("code", [5, 32])
def test_a_briefly_busy_file_is_written(tmp_path, name, code):
    target = tmp_path / "chapter.md"
    target.write_text("old\n", encoding="utf-8")
    replace, calls = failing_replace(2, busy_error(code))
    with patch("os.replace", replace):
        WRITERS[name](target, "new\n")
    assert target.read_text(encoding="utf-8") == "new\n" and len(calls) == 3


@pytest.mark.parametrize("name", WRITERS)
def test_a_file_that_stays_busy_fails_and_leaves_no_temp_file(tmp_path, name):
    target = tmp_path / "chapter.md"
    target.write_text("old\n", encoding="utf-8")
    replace, _calls = failing_replace(1000, busy_error())
    started = time.monotonic()
    with patch("os.replace", replace), pytest.raises(PermissionError):
        WRITERS[name](target, "new\n")
    assert time.monotonic() - started < 5
    assert [p.name for p in tmp_path.iterdir()] == ["chapter.md"]
    assert target.read_text(encoding="utf-8") == "old\n"


def test_other_errors_are_not_retried(tmp_path):
    replace, calls = failing_replace(1000, OSError(28, "No space left on device"))
    with patch("os.replace", replace), pytest.raises(OSError):
        review_changesets._atomic_write_text(tmp_path / "chapter.md", "new\n")
    assert len(calls) == 1


@pytest.mark.skipif(sys.platform != "win32", reason="only Windows refuses to replace an open file")
def test_a_real_reader_only_delays_the_write(tmp_path):
    target = tmp_path / "chapter.md"
    target.write_text("old\n", encoding="utf-8")
    handle = open(target, encoding="utf-8")
    timer = threading.Timer(0.2, handle.close)
    timer.start()
    try:
        review_changesets._atomic_write_text(target, "new\n")
    finally:
        timer.join()
        handle.close()
    assert target.read_text(encoding="utf-8") == "new\n"
