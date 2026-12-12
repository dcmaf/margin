"""Prompt files: the /api/assist/prompts endpoints and the prompt loader.

Every test points MARGIN_PROMPTS_DIR at a temp folder, so the repository's own
prompts/ are never written.
"""
from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from api.main import app
from api.routers import assist
from api.services import prompt_files
from api.services.assist_helpers import _load_simple_prompt

REPO_PROMPTS = Path(__file__).resolve().parents[1] / "prompts"


@pytest.fixture
def prompts(tmp_path, monkeypatch):
    d = tmp_path / "prompts"
    d.mkdir()
    (d / "simple-chat.md").write_bytes(b"line one\nline two\n")
    monkeypatch.setenv(prompt_files.PROMPTS_DIR_ENV, str(d))
    return d


def test_prompts_dir_defaults_to_the_repository_folder(monkeypatch):
    monkeypatch.delenv(prompt_files.PROMPTS_DIR_ENV, raising=False)
    assert prompt_files.prompts_dir() == REPO_PROMPTS


def test_override_is_used_for_list_read_and_load(prompts):
    client = TestClient(app)
    assert client.get("/api/assist/prompts").json() == [{"name": "simple-chat.md", "path": "simple-chat.md"}]
    assert client.get("/api/assist/prompts/simple-chat.md").json() == {"content": "line one\nline two\n"}
    assert _load_simple_prompt("simple-chat.md") == "line one\nline two"


def test_save_writes_lf_line_endings(prompts):
    """Regression: saving on Windows wrote CRLF, leaving every saved prompt modified in git."""
    res = TestClient(app).post("/api/assist/prompts/simple-chat.md", json={"content": "a\r\nb\rc\n"})
    assert res.status_code == 200
    assert (prompts / "simple-chat.md").read_bytes() == b"a\nb\nc\n"


def test_save_does_not_touch_the_repository_prompts(prompts):
    before = (REPO_PROMPTS / "simple-chat.md").read_bytes()
    TestClient(app).post("/api/assist/prompts/simple-chat.md", json={"content": "changed\n"})
    assert (REPO_PROMPTS / "simple-chat.md").read_bytes() == before


@pytest.mark.parametrize("name", [
    "..\\outside.md",          # backslash traversal (reaches the route on Windows as %5C)
    "sub\\x.md",
    "..",
    ".hidden.md",
    "notes.txt",
    "c:evil.md",               # drive-relative / alternate data stream
    "bad\x00.md",              # NUL byte must be 400, not unhandled ValueError
    "x" * 300 + ".md",
])
def test_rejects_unsafe_or_non_markdown_names(prompts, name):
    for call in (lambda: assist.get_prompt_content(name),
                 lambda: assist.save_prompt_content(name, assist.PromptSaveRequest(content="x"))):
        with pytest.raises(HTTPException) as ctx:
            call()
        assert ctx.value.status_code == 400
    assert not (prompts.parent / "outside.md").exists()
    assert sorted(p.name for p in prompts.iterdir()) == ["simple-chat.md"]


def test_encoded_backslash_is_rejected_over_http(prompts):
    res = TestClient(app).post("/api/assist/prompts/..%5Coutside.md", json={"content": "x"})
    assert res.status_code == 400
    assert not (prompts.parent / "outside.md").exists()


def test_missing_prompt_is_404(prompts):
    assert TestClient(app).get("/api/assist/prompts/nope.md").status_code == 404


def test_save_error_does_not_leak_paths(prompts, monkeypatch):
    def boom(*_a, **_k):
        raise OSError(f"disk full writing {prompts / 'simple-chat.md'}")
    monkeypatch.setattr(prompt_files, "_write_lf", boom)
    res = TestClient(app).post("/api/assist/prompts/simple-chat.md", json={"content": "x"})
    assert res.status_code == 500
    assert str(prompts) not in res.text
    assert res.json()["detail"] == "Failed to save prompt."


def test_list_prompts_skips_dotfiles_and_directories(prompts):
    (prompts / ".hidden.md").write_bytes(b"secret\n")
    (prompts / "subdir.md").mkdir()
    res = TestClient(app).get("/api/assist/prompts")
    assert res.status_code == 200
    assert res.json() == [{"name": "simple-chat.md", "path": "simple-chat.md"}]
