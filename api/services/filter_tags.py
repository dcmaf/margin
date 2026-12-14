"""Placeholders the content filter puts in place of explicit passages.

A filtered copy is for reading only. If an agent saves one over the real file, these tags are what
gives it away. Standard library only: `margin_mcp_server.py` imports it standalone.
"""
import re

REDACTION_TAG_RE = re.compile(
    r"\[(INTIMATE SCENE|MCP_REDACTED|REDACTED|PRIVATE MOMENT|BODY COMPARISON|BODY INSECURITY|CONDESCENDING APPRAISAL)[^\]]*\]",
    re.IGNORECASE,
)


def placeholders_added(before: str, after: str) -> int:
    """How many more filter placeholders `after` has than `before` (0 when none were added)."""
    # The editor may save "[" as "\[" in Markdown.
    count = [len(REDACTION_TAG_RE.findall(t.replace("\\[", "[").replace("\\]", "]"))) for t in (before, after)]
    return max(0, count[1] - count[0])
