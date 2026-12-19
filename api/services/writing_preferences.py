"""The author's standing writing preferences: `prompts/writing-preferences.md` in the workspace.

Rules that hold whatever the style, added to every prompt that writes or suggests prose.
Standard library only: `margin_mcp_server.py` imports it standalone.
"""
import re
from pathlib import Path
from typing import Any, Mapping

PREFERENCES_REL = "prompts/writing-preferences.md"

#: About 1,500 tokens. Every prose prompt carries the text, so a local model must have room for it.
MAX_CHARS = 6000

#: The file itself, or its whole folder, blocked under Settings > Context > Reference Files
_BLOCKED_BY = {PREFERENCES_REL, "prompts/PROMPTS.md"}

HEADER = ("USER PREFERENCES (the author's standing rules for all prose, whatever the style; "
          "always follow them):")

_COMMENT = re.compile(r"<!--.*?-->", re.DOTALL)


def _clip(text: str) -> str:
    """`text` cut at a line end so it fits MAX_CHARS."""
    if len(text) <= MAX_CHARS:
        return text
    cut = text.rfind("\n", 0, MAX_CHARS + 1)
    return text[:cut if cut > 0 else MAX_CHARS].rstrip()


def load_preferences(workspace: Path, settings: Mapping[str, Any]) -> str:
    """The preferences text, or "" when the file is missing, blocked, unreadable or has only headings."""
    if _BLOCKED_BY.intersection(settings.get("ignored_ref_files") or []):
        return ""
    root = Path(workspace).resolve()
    path = (root / PREFERENCES_REL).resolve()
    if not path.is_relative_to(root) or not path.is_file():
        return ""
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError) as e:
        print(f"Skipping unreadable {PREFERENCES_REL}: {type(e).__name__}")
        return ""
    text = _COMMENT.sub("", raw).strip()
    if all(not line.strip() or line.startswith("#") for line in text.splitlines()):
        return ""
    return _clip(text)


def with_preferences(prompt: str, workspace: Path, settings: Mapping[str, Any]) -> str:
    """`prompt` followed by the author's preferences; unchanged when there are none."""
    text = load_preferences(workspace, settings)
    return f"{prompt.rstrip()}\n\n{HEADER}\n{text}" if text else prompt
