"""The app's prompt templates (prompts/*.md): location, name checks and LF-only I/O.

$MARGIN_PROMPTS_DIR overrides the folder (resolved on every call), so the
isolated E2E backend and tests edit a copy instead of the repository's files.
"""
import os
from pathlib import Path
from typing import Dict, List

PROMPTS_DIR_ENV = "MARGIN_PROMPTS_DIR"
_REPO_PROMPTS = Path(__file__).resolve().parents[2] / "prompts"
_MAX_NAME = 255


class InvalidPromptName(ValueError):
    """A prompt filename that is not a plain .md name inside the prompts folder."""


def prompts_dir() -> Path:
    override = os.environ.get(PROMPTS_DIR_ENV, "").strip()
    return Path(override) if override else _REPO_PROMPTS


_ALLOWED_SUBDIRS = {(), ("reviews",), ("reviews", "craft")}


def prompt_path(filename: str) -> Path:
    """Path of a prompt file, allowing root `<name>.md`, `reviews/<name>.md`, and `reviews/craft/<name>.md`."""
    raw = filename or ""
    if (
        len(raw) > _MAX_NAME
        or any(ord(c) < 32 for c in raw)  # NUL bytes and control characters
        or "\\" in raw
        or ":" in raw  # drive-relative paths and NTFS alternate data streams
        or raw.startswith("/")
        or not raw.lower().endswith(".md")
    ):
        raise InvalidPromptName("Invalid prompt file name.")
    parts = raw.split("/")
    if any(not p or p in (".", "..") or p.startswith(".") for p in parts):
        raise InvalidPromptName("Invalid prompt file name.")
    subdir = tuple(parts[:-1])
    if subdir not in _ALLOWED_SUBDIRS:
        raise InvalidPromptName("Invalid prompt file name.")
    base = prompts_dir().resolve()
    path = (base.joinpath(*parts)).resolve()
    expected_parent = base.joinpath(*subdir).resolve() if subdir else base
    if path.parent != expected_parent:
        raise InvalidPromptName("Invalid prompt file name.")
    return path


def list_prompts() -> List[Dict[str, str]]:
    base = prompts_dir()
    if not base.is_dir():
        return []
    entries: List[Dict[str, str]] = []
    for subdir in sorted(_ALLOWED_SUBDIRS):
        folder = base.joinpath(*subdir) if subdir else base
        if not folder.is_dir():
            continue
        prefix = "/".join(subdir) + "/" if subdir else ""
        for f in sorted(folder.glob("*.md"), key=lambda p: p.name):
            if not f.is_file() or f.name.startswith("."):
                continue
            rel = f"{prefix}{f.name}"
            entries.append({"name": rel, "path": rel})
    return entries


def read_prompt(filename: str) -> str:
    """Prompt text with LF line endings. Raises FileNotFoundError if it doesn't exist."""
    path = prompt_path(filename)
    if not path.is_file():
        raise FileNotFoundError(filename)
    with open(path, encoding="utf-8", newline="") as fh:
        return _to_lf(fh.read())


def write_prompt(filename: str, content: str) -> None:
    path = prompt_path(filename)
    path.parent.mkdir(parents=True, exist_ok=True)
    _write_lf(path, _to_lf(content))


def _to_lf(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _write_lf(path: Path, text: str) -> None:
    # newline="" stops Windows translating "\n" back into "\r\n".
    with open(path, "w", encoding="utf-8", newline="") as fh:
        fh.write(text)
