"""What each top-level workspace folder is for, and which AI inputs it may reach.

One definition shared by prompts, reviews, scene search, image prompts and the
MCP bridge. Standard library only: `margin_mcp_server.py` imports it standalone.
"""
from pathlib import Path

#: Working files, media and agent instructions: never story material.
NON_STORY_FOLDERS = frozenset({"outputs", "assets", "prompts"})

#: Planning documents: what the author intends, not what has happened.
PLANS_FOLDER = "plans"
PLANS_MANIFEST = f"{PLANS_FOLDER}/{PLANS_FOLDER.upper()}.md"

#: Folders left out wherever the AI gathers established story by itself. Plans
#: are still available when named: tagged, pinned, or asked for by folder.
NOT_ESTABLISHED_FOLDERS = NON_STORY_FOLDERS | {PLANS_FOLDER}

#: Heading for every plan that does reach a prompt.
PLAN_LABEL = "PLANNED, NOT YET WRITTEN"


def top_folder(rel_path: str) -> str:
    """Lower-cased top-level folder of a workspace-relative path ("" for root files)."""
    parts = (rel_path or "").replace("\\", "/").strip("/").split("/")
    return parts[0].lower() if len(parts) > 1 else ""


def is_plan_path(rel_path: str) -> bool:
    return top_folder(rel_path) == PLANS_FOLDER


def plan_header(rel_path: str) -> str:
    """Prompt heading for an included plan."""
    return f"--- {PLAN_LABEL}: {Path(rel_path).stem.replace('_', ' ').upper()} ---"


def reference_file_header(rel_path: str) -> str:
    """Prompt heading for a reference file in a review."""
    note = f" ({PLAN_LABEL})" if is_plan_path(rel_path) else ""
    return f"--- REFERENCE FILE: {rel_path}{note} ---"
