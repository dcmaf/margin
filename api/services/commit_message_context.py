"""Describe selected image assets and image groups for the commit-message prompt.

Images are listed by path and change type (their bytes mean nothing to a text
model). The image-group file is summarized from what the commit will contain
versus HEAD, instead of sending its raw JSON diff.
"""
from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Dict, List, Optional

from api.services import git_service
from api.services.image_group_summary import summarize_image_group_changes

_STAGED_VERB = {"A": "Added image", "M": "Replaced image file", "D": "Deleted image", "T": "Replaced image file"}
_PENDING_VERB = {"untracked": "Added image", "modified": "Replaced image file", "deleted": "Deleted image"}


def _git_show(workspace_root: Path, spec: str) -> Optional[str]:
    """Blob text for `HEAD:./path` / `:./path`, or None when it doesn't exist."""
    try:
        res = subprocess.run(
            ["git", "show", spec],
            cwd=str(workspace_root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
    except (subprocess.SubprocessError, OSError):
        return None
    return res.stdout if res.returncode == 0 else None


def _staged_asset_codes(workspace_root: Path, paths: List[str]) -> Dict[str, tuple]:
    """path -> (status letter, rename source) for staged changes among `paths`."""
    res = git_service._run_git_text(
        workspace_root,
        ["diff", "--cached", "--relative", "--name-status", "-z", "-M", "--", *paths],
        timeout=10,
    )
    if res.returncode != 0:
        return {}
    return {path: (code, source) for code, path, source in git_service._parse_name_status_z(res.stdout)}


def _image_line(path: str, status: str, staged: Dict[str, tuple]) -> Optional[str]:
    if status != "staged":
        verb = _PENDING_VERB.get(status)
        return f"{verb}: {path}" if verb else None
    code, source = staged.get(path, ("", None))
    if code == "R" and source:
        return f"Renamed image: {source} -> {path}"
    verb = _STAGED_VERB.get(code)
    return f"{verb}: {path}" if verb else None


def _committed_groups_text(workspace_root: Path, status: str) -> Optional[str]:
    """variants.json as it will be committed: worktree when auto-staged, else the index."""
    rel = git_service.IMAGE_GROUPS_FILE
    if status == "deleted":
        return None
    if status in ("untracked", "modified"):
        try:
            with open(workspace_root / rel, "r", encoding="utf-8") as f:
                return f.read()
        except (OSError, UnicodeDecodeError):
            return ""
    return _git_show(workspace_root, f":./{rel}")


def _image_group_lines(workspace_root: Path, status: str) -> List[str]:
    before = _git_show(workspace_root, f"HEAD:./{git_service.IMAGE_GROUPS_FILE}")
    after = _committed_groups_text(workspace_root, status)
    if status == "staged" and after is None:
        return ["All image variant groups removed (image-group file deleted)"]
    return summarize_image_group_changes(before, after)


def describe_selected_assets(workspace_root: Path, asset_paths: List[str]) -> List[str]:
    """One line per changed image, then the image-group summary, for the selected assets."""
    if not asset_paths:
        return []
    statuses = {c["path"]: c["status"] for c in git_service.list_git_asset_commit_candidates(workspace_root)}
    selected = [p for p in sorted(asset_paths) if p in statuses]
    staged_paths = [p for p in selected if statuses[p] == "staged"]
    staged_codes = _staged_asset_codes(workspace_root, staged_paths) if staged_paths else {}

    lines: List[str] = []
    for p in selected:
        if p == git_service.IMAGE_GROUPS_FILE:
            continue
        line = _image_line(p, statuses[p], staged_codes)
        if line:
            lines.append(line)
    if git_service.IMAGE_GROUPS_FILE in selected:
        lines.extend(_image_group_lines(workspace_root, statuses[git_service.IMAGE_GROUPS_FILE]))
    return lines
