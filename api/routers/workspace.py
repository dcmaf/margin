from fastapi import APIRouter, HTTPException, UploadFile, File
from fastapi.responses import FileResponse, Response
from typing import List, Dict, Any, Optional, Tuple
from pydantic import BaseModel
from pathlib import Path
import urllib.parse
import urllib.request
import sys
import subprocess
import tempfile
import os
import shutil
import uuid
import asyncio
import time
import re
import json
import difflib

from api.services.file_storage import (
    BlankOverwriteRejected,
    storage,
    _is_subpath,
    _SENSITIVE_PATH_PREFIXES,
    ALLOWED_IMAGE_EXTS,
)
from api.services.git_service import _init_git_repo, is_git_repo
from api.services import git_service, commit_message_context

router = APIRouter(prefix="/api/workspace", tags=["workspace"])



class CreateFileRequest(BaseModel):
    folder: str
    name: str
    content: str = ""


class CreateWorkspaceRequest(BaseModel):
    parent_path: str
    name: str
    init_git: bool = False
    set_as_active: bool = True




class ProfileUpsertRequest(BaseModel):
    path: str
    name: str = ""


class LinkWorkspaceRequest(BaseModel):
    path: str
    name: str = ""
    init_git: bool = False


class ProfileRenameRequest(BaseModel):
    name: str


class RenameFileRequest(BaseModel):
    name: str


class UpdateFileRequest(BaseModel):
    content: str
    # True only when the user emptied a document the editor had loaded.
    allow_empty: bool = False


class GenerateManifestSummaryRequest(BaseModel):
    path: str
    content: Optional[str] = None
    max_words: int = 50
    current_title: Optional[str] = None
    current_summary: Optional[str] = None


class UpdateManifestSummaryRequest(BaseModel):
    path: str
    summary: str
    stage: bool = False
    max_chars: Optional[int] = None


class MediaFromUrlRequest(BaseModel):
    url: str
    name: str = ""




class CommitSelectedRequest(BaseModel):
    path: Optional[str] = None
    paths: Optional[List[str]] = None
    auto_stage_paths: Optional[List[str]] = None
    title: str
    comment: Optional[str] = None


class GenerateCommitMessageRequest(BaseModel):
    path: str
    base_content: Optional[str] = None
    current_content: Optional[str] = None
    # Files selected in the commit dialog. When given, only these files'
    # changes are described; when omitted, every staged change is.
    paths: Optional[List[str]] = None


# ---------------------------------------------------------------------------
# Cross-platform folder picker
# ---------------------------------------------------------------------------

# Interactive folder picker timeout (seconds). A picker is deliberately
# interactive — a user may legitimately spend minutes browsing — so this is
# intentionally long. Contrast with short backend timeouts (e.g. git
# rev-parse timeout=5, git init/add/commit timeout=10). On timeout/expiry the
# picker must degrade gracefully to the next picker (ultimately Tk), never
# fail outright.
PICKER_TIMEOUT = 120


def _open_folder_picker() -> str | None:
    """Open a native folder-picker dialog in an isolated subprocess.

    On Windows, uses the modern native IFileOpenDialog (with FOS_PICKFOLDERS)
    via ctypes in an isolated child process. This opens the modern Windows
    File Explorer folder picker (with 'Select Folder' button, toolbar 'New folder',
    navigation bar, and full shell context menu support) without freezing.
    """
    try:
        # Windows: modern native Explorer folder picker (IFileOpenDialog with FOS_PICKFOLDERS)
        if sys.platform == "win32":
            win_code = (
                "import ctypes\n"
                "from ctypes import wintypes\n"
                "class GUID(ctypes.Structure):\n"
                "    _fields_ = [('Data1', ctypes.c_uint32), ('Data2', ctypes.c_uint16), ('Data3', ctypes.c_uint16), ('Data4', ctypes.c_uint8 * 8)]\n"
                "ole32 = ctypes.windll.ole32\n"
                "ole32.OleInitialize(None)\n"
                "def g(s):\n"
                "    res = GUID()\n"
                "    ole32.IIDFromString(ctypes.c_wchar_p(s), ctypes.byref(res))\n"
                "    return res\n"
                "clsid = g('{DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7}')\n"
                "iid_open = g('{d57c7288-d4ad-4768-be02-9d969532d960}')\n"
                "pDialog = ctypes.c_void_p()\n"
                "hr = ole32.CoCreateInstance(ctypes.byref(clsid), None, 1, ctypes.byref(iid_open), ctypes.byref(pDialog))\n"
                "if hr == 0 and pDialog.value:\n"
                "    try:\n"
                "        vt = ctypes.cast(pDialog, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents\n"
                "        Show = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, wintypes.HWND)(vt[3])\n"
                "        SetOptions = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, wintypes.DWORD)(vt[9])\n"
                "        SetTitle = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, wintypes.LPCWSTR)(vt[17])\n"
                "        SetOkButtonLabel = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, wintypes.LPCWSTR)(vt[18])\n"
                "        GetResult = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p))(vt[20])\n"
                "        Release = ctypes.WINFUNCTYPE(wintypes.ULONG, ctypes.c_void_p)(vt[2])\n"
                "        SetOptions(pDialog, 0x00000020 | 0x00000040 | 0x00000800)\n"
                "        SetTitle(pDialog, 'Select Workspace Folder')\n"
                "        SetOkButtonLabel(pDialog, 'Select Folder')\n"
                "        if Show(pDialog, None) == 0:\n"
                "            pItem = ctypes.c_void_p()\n"
                "            if GetResult(pDialog, ctypes.byref(pItem)) == 0 and pItem.value:\n"
                "                item_vt = ctypes.cast(pItem, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents\n"
                "                GetDisplayName = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.LPWSTR))(item_vt[5])\n"
                "                ReleaseItem = ctypes.WINFUNCTYPE(wintypes.ULONG, ctypes.c_void_p)(item_vt[2])\n"
                "                psz = wintypes.LPWSTR()\n"
                "                if GetDisplayName(pItem, 0x80058000, ctypes.byref(psz)) == 0 and psz.value:\n"
                "                    print(psz.value)\n"
                "                    ole32.CoTaskMemFree(psz)\n"
                "                ReleaseItem(pItem)\n"
                "        Release(pDialog)\n"
                "    finally:\n"
                "        ole32.OleUninitialize()\n"
            )
            try:
                res = subprocess.run(
                    [sys.executable, "-c", win_code],
                    capture_output=True,
                    text=True,
                    timeout=PICKER_TIMEOUT,
                )
                if res.returncode == 0 and res.stdout.strip():
                    return res.stdout.strip()
                # Dialog was shown but dismissed (Cancel): don't fall through
                # to Tk — that would pop a SECOND dialog after the first one
                # was dismissed.
                if res.returncode == 0:
                    return None
                # Native failure -> fall through to Tk fallback below.
            except subprocess.TimeoutExpired:
                # Interactive timeout -> degrade gracefully to Tk fallback.
                pass

        # macOS: native Cocoa dialog via osascript
        elif sys.platform == "darwin":
            try:
                res = subprocess.run(
                    [
                        "osascript",
                        "-e",
                        'POSIX path of (choose folder with prompt "Select Workspace Folder")',
                    ],
                    capture_output=True,
                    text=True,
                    timeout=PICKER_TIMEOUT,
                )
                if res.returncode == 0 and res.stdout.strip():
                    return res.stdout.strip()
                # The osascript dialog ran and was dismissed (Cancel sends a
                # non-zero exit, e.g. "User canceled"). Never fall through to
                # Tk here — that opens a SECOND dialog after the user just
                # closed the first one.
                return None
            except subprocess.TimeoutExpired:
                # Timed out while the native dialog was up; it has been
                # killed, so don't stack a Tk dialog on top — just bail out.
                return None
            except FileNotFoundError:
                # osascript missing -> fall through to Tk fallback below.
                pass

        # Linux / BSD: native desktop dialogs if installed
        elif sys.platform.startswith("linux") or sys.platform.startswith("freebsd"):
            if shutil.which("zenity"):
                try:
                    res = subprocess.run(
                        ["zenity", "--file-selection", "--directory", "--title=Select Workspace Folder"],
                        capture_output=True,
                        text=True,
                        timeout=PICKER_TIMEOUT,
                    )
                    if res.returncode == 0 and res.stdout.strip():
                        return res.stdout.strip()
                except subprocess.TimeoutExpired:
                    # Interactive timeout -> try next picker, ultimately Tk.
                    pass
            if shutil.which("kdialog"):
                try:
                    res = subprocess.run(
                        ["kdialog", "--getexistingdirectory", ".", "--title", "Select Workspace Folder"],
                        capture_output=True,
                        text=True,
                        timeout=PICKER_TIMEOUT,
                    )
                    if res.returncode == 0 and res.stdout.strip():
                        return res.stdout.strip()
                except subprocess.TimeoutExpired:
                    # Interactive timeout -> try next picker, ultimately Tk.
                    pass
            if shutil.which("yad"):
                try:
                    res = subprocess.run(
                        ["yad", "--file", "--directory", "--title=Select Workspace Folder"],
                        capture_output=True,
                        text=True,
                        timeout=PICKER_TIMEOUT,
                    )
                    if res.returncode == 0 and res.stdout.strip():
                        return res.stdout.strip()
                except subprocess.TimeoutExpired:
                    # Interactive timeout -> try next picker, ultimately Tk.
                    pass
            # All native options failed/missing -> fall through to Tk fallback below.

        # Universal fallback: isolated Python Tkinter subprocess
        py_code = (
            "import tkinter as tk\n"
            "from tkinter import filedialog\n"
            "root = tk.Tk()\n"
            "root.withdraw()\n"
            "root.attributes('-topmost', True)\n"
            "root.focus_force()\n"
            "p = filedialog.askdirectory(parent=root, title='Select Workspace Folder')\n"
            "root.destroy()\n"
            "if p: print(p)\n"
        )
        try:
            res = subprocess.run(
                [sys.executable, "-c", py_code],
                capture_output=True,
                text=True,
                timeout=PICKER_TIMEOUT,
            )
            if res.returncode == 0 and res.stdout.strip():
                return res.stdout.strip()
        except subprocess.TimeoutExpired:
            return None

    except Exception:
        return None

    return None


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@router.get("/files")
def get_input_files():
    try:
        return storage.list_input_files()
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="File not found.")
    except PermissionError:
        raise HTTPException(status_code=403, detail="Access denied.")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception:
        raise HTTPException(status_code=500, detail="An internal error occurred.")


@router.get("/search")
def search_workspace_files(q: str = ""):
    try:
        return storage.search_workspace(q)
    except PermissionError:
        raise HTTPException(status_code=403, detail="Access denied.")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception:
        raise HTTPException(status_code=500, detail="An internal error occurred.")


@router.get("/files/{path:path}")
def read_input_file(path: str):
    try:
        decoded_path = urllib.parse.unquote(path)
        content = storage.read_input_file(decoded_path)
        return {"content": content}
    except Exception as e:
        raise HTTPException(status_code=404, detail=str(e))


@router.get("/commit-candidates")
def commit_candidates():
    """What the commit dialog offers beyond staged files: image assets and the
    image-group JSON (with the documents that reference each), and new or
    modified files that are not staged yet."""
    try:
        return {
            "assets": storage.list_asset_commit_candidates(),
            "changes": storage.list_unstaged_commit_candidates(),
        }
    except RuntimeError:
        raise HTTPException(status_code=500, detail="Could not read git status for assets.")
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail="Git status timed out.")


_SNAPSHOT_MEDIA_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}


@router.get("/commit-candidates/snapshot")
def commit_candidate_snapshot(path: str, rev: str = "head"):
    """An image asset as committed (rev=head) or staged (rev=index), for commit-dialog previews."""
    try:
        workspace_root = storage.workspace_dir.resolve()
        rel = git_service._to_workspace_rel(workspace_root, urllib.parse.unquote(path), storage._safe_resolve)
        data = git_service.read_git_image_snapshot(workspace_root, rel, rev)
    except ValueError as e:
        if str(e) == "Access denied":
            raise HTTPException(status_code=403, detail="Access denied")
        raise HTTPException(status_code=400, detail=str(e))
    except OverflowError as e:
        raise HTTPException(status_code=413, detail=str(e))
    if data is None:
        raise HTTPException(status_code=404, detail="No snapshot of this image in that revision.")
    media_type = _SNAPSHOT_MEDIA_TYPES.get(Path(rel).suffix.lower(), "application/octet-stream")
    # Content changes as files are staged/committed; never serve a stale preview.
    return Response(content=data, media_type=media_type, headers={"Cache-Control": "no-store"})


@router.post("/commit-selected")
def commit_selected(req: CommitSelectedRequest):
    try:
        decoded_path = urllib.parse.unquote(req.path) if req.path else None
        decoded_paths = [urllib.parse.unquote(p) for p in req.paths] if req.paths else None
        decoded_auto = [urllib.parse.unquote(p) for p in req.auto_stage_paths] if req.auto_stage_paths else None
        return storage.commit_changes(
            decoded_path, req.title, req.comment, paths=decoded_paths, auto_stage_paths=decoded_auto
        )
    except ValueError as e:
        if str(e) == "Access denied":
            raise HTTPException(status_code=403, detail="Access denied")
        raise HTTPException(status_code=400, detail=str(e))
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail="Git commit operation timed out.")
    except Exception:
        raise HTTPException(status_code=500, detail="An internal error occurred during commit.")


def _parse_commit_message_output(raw_output: str, fallback_path: str = "chapter.md") -> tuple[str, str]:
    if not raw_output or not raw_output.strip():
        fallback_file = fallback_path.split('/')[-1] if fallback_path else 'chapter.md'
        return f"edit({fallback_file}): update content", ""

    text = raw_output.strip()

    # Strip reasoning tags like <think>...</think>
    text = re.sub(r'<think>[\s\S]*?</think>', '', text).strip()

    # Strip code block fences (```json ... ``` or ``` ...)
    text = re.sub(r'^```(?:json)?\s*', '', text, flags=re.IGNORECASE)
    text = re.sub(r'\s*```$', '', text).strip()

    title = ""
    comment = ""

    # 1. Try direct json.loads
    try:
        data = json.loads(text)
        if isinstance(data, dict):
            title = str(data.get("title") or data.get("commit_title") or data.get("subject") or data.get("header") or data.get("summary") or "").strip()
            comment = str(data.get("comment") or data.get("description") or data.get("commit_comment") or data.get("body") or data.get("details") or data.get("notes") or data.get("message") or "").strip()
    except Exception:
        pass

    # 2. Try extracting outermost { ... }
    if not title:
        m = re.search(r'\{[\s\S]*\}', text)
        if m:
            try:
                data = json.loads(m.group(0))
                if isinstance(data, dict):
                    title = str(data.get("title") or data.get("commit_title") or data.get("subject") or data.get("header") or data.get("summary") or "").strip()
                    comment = str(data.get("comment") or data.get("description") or data.get("commit_comment") or data.get("body") or data.get("details") or data.get("notes") or data.get("message") or "").strip()
            except Exception:
                pass

    # 3. Regex field extraction (handles unescaped newlines in JSON strings, trailing commas, single quotes)
    if not title:
        t_match = re.search(
            r'["\'](?:title|commit_title|subject|header|summary)["\']\s*:\s*["\']([\s\S]*?)(?:["\']\s*(?:,|\})|["\']\s*$)',
            text,
            re.IGNORECASE,
        )
        if t_match:
            title = t_match.group(1).strip()

        c_match = re.search(
            r'["\'](?:comment|description|commit_comment|body|details|notes|message)["\']\s*:\s*["\']([\s\S]*?)(?:["\']\s*(?:,|\})|["\']\s*$)',
            text,
            re.IGNORECASE,
        )
        if c_match:
            comment = c_match.group(1).strip()

    # 4. Labeled text fallback (Title: ... / Comment: ...)
    if not title:
        t_label = re.search(r'^(?:Title|Commit Title|Subject):\s*(.+)$', text, re.MULTILINE | re.IGNORECASE)
        if t_label:
            title = t_label.group(1).strip()
            c_label = re.search(r'^(?:Comment|Description|Body|Details|Notes):\s*([\s\S]+)$', text, re.MULTILINE | re.IGNORECASE)
            if c_label:
                comment = c_label.group(1).strip()

    # 5. Raw lines fallback
    if not title:
        lines = [l.strip() for l in text.splitlines() if l.strip() and not l.strip().startswith('```')]
        if lines:
            first = lines[0]
            # Strip JSON braces/quotes if line looks like raw JSON
            first = re.sub(r'^[{\["\']+|[}\]\,"\']+$', '', first).strip()
            first = re.sub(r'^["\']?title["\']?\s*:\s*["\']?', '', first, flags=re.IGNORECASE).strip()
            first = re.sub(r'["\']\s*,\s*["\']?(?:comment|description)[\"\']?\s*:.*$', '', first, flags=re.IGNORECASE).strip()
            title = first.strip(' "\'{}')
            if len(lines) > 1:
                comment = "\n".join(lines[1:]).strip(' "\'{}')

    # Post-clean title if it still has residual json markup
    if title:
        title = re.sub(r'^[{\["\']+|[}\]\,"\']+$', '', title).strip()
        title = re.sub(r'^["\']?title["\']?\s*:\s*["\']?', '', title, flags=re.IGNORECASE).strip()
        title = re.sub(r'["\']\s*,\s*["\']?(?:comment|description)[\"\']?\s*:.*$', '', title, flags=re.IGNORECASE).strip()
        title = title.strip(' "\'{}')

    if not title:
        fallback_file = fallback_path.split('/')[-1] if fallback_path else 'chapter.md'
        title = f"edit({fallback_file}): update chapter content"

    # Unescape escaped newlines/quotes in comment
    if comment:
        comment = comment.replace('\\n', '\n').replace('\\"', '"').replace("\\'", "'")
        comment = re.sub(r'["\']?\s*\}\s*$', '', comment).strip()

    return title, comment


def _compute_unified_diff(file_path: str, old_content: str, new_content: str) -> str:
    old_lines = (old_content or "").splitlines(keepends=True)
    new_lines = (new_content or "").splitlines(keepends=True)
    diff = list(
        difflib.unified_diff(
            old_lines,
            new_lines,
            fromfile=f"a/{file_path}",
            tofile=f"b/{file_path}",
        )
    )
    return "".join(diff)


def _truncate_diff_cleanly(text: str, max_chars: int) -> str:
    """Truncate diff or document content cleanly at a line boundary to fit model context."""
    if not text or len(text) <= max_chars:
        return text
    truncated = text[:max_chars]
    last_nl = truncated.rfind("\n")
    if last_nl > max_chars // 2:
        truncated = truncated[:last_nl]
    return truncated + "\n\n... [diff truncated to fit model context window] ..."


def _git_text(workspace_root: Path, args: List[str]) -> str:
    """Run a read-only git command; return stripped stdout, or "" on any failure."""
    try:
        res = subprocess.run(
            ["git", "--literal-pathspecs", *args],
            cwd=str(workspace_root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
    except (subprocess.SubprocessError, OSError):
        return ""
    return res.stdout.strip() if res.returncode == 0 else ""


def _manifest_for(path: str) -> Optional[str]:
    if "/" not in path:
        return None
    folder = path.split("/")[0]
    return f"{folder}/{folder.upper()}.md"


def _staged_paths(workspace_root: Path) -> set:
    names = _git_text(workspace_root, ["diff", "--cached", "--relative", "--name-only", "-z"])
    return {n for n in names.split("\0") if n}


def _resolve_wanted(workspace_root: Path, active_path: str, manifest_rel: Optional[str], selected: Optional[List[str]]) -> set:
    """Selected files as workspace-relative paths; None (legacy) means all staged + active + manifest."""
    if selected is not None:
        return {git_service._to_workspace_rel(workspace_root, p, storage._safe_resolve) for p in selected}
    wanted = _staged_paths(workspace_root) if storage.is_git_repo() else set()
    wanted.add(active_path)
    if manifest_rel:
        wanted.add(manifest_rel)
    return wanted


def _selected_git_diffs(
    workspace_root: Path, active_path: str, manifest_rel: Optional[str], wanted: set
) -> Dict[str, str]:
    """Text diffs for selected prose files plus a plain summary of selected images/image groups."""
    assets = sorted(p for p in wanted if git_service.is_auto_stage_asset_path(p))
    prose = sorted(wanted.difference(assets))
    staged = _git_text(workspace_root, ["diff", "--cached", "--relative", "--", *prose]) if prose else ""

    manifest = ""
    if manifest_rel and manifest_rel in wanted and f"b/{manifest_rel}" not in staged:
        manifest = _git_text(workspace_root, ["diff", "--relative", "--", manifest_rel])

    skip = set(_staged_paths(workspace_root)) | {active_path} | ({manifest_rel} if manifest_rel else set())
    unstaged = _unstaged_file_diffs(workspace_root, [p for p in prose if p not in skip])

    asset_lines = commit_message_context.describe_selected_assets(workspace_root, assets)
    return {"staged": staged, "manifest": manifest, "unstaged": unstaged,
            "assets": "\n".join(f"- {line}" for line in asset_lines)}


#: Most of a new file's text that goes into the commit-message prompt.
NEW_FILE_PROMPT_CHARS = 4000


def _unstaged_file_diffs(workspace_root: Path, paths: List[str]) -> str:
    """Diffs for selected files that will be staged on commit: the worktree
    diff of a modified file, the (capped) text of a new one."""
    if not paths:
        return ""
    changes = git_service.list_git_unstaged_changes(workspace_root)
    parts: List[str] = []
    modified = [p for p in paths if changes.get(p) == "modified"]
    if modified:
        parts.append(_git_text(workspace_root, ["diff", "--relative", "--", *modified]))
    for p in (p for p in paths if changes.get(p) == "new"):
        try:
            with open(storage._safe_resolve(p), "r", encoding="utf-8", errors="replace") as fh:
                text = fh.read(NEW_FILE_PROMPT_CHARS + 1)
        except (OSError, ValueError):
            continue
        if len(text) > NEW_FILE_PROMPT_CHARS:
            text = text[:NEW_FILE_PROMPT_CHARS] + "\n[... truncated]"
        parts.append(f"New file {p}:\n{text}")
    return "\n\n".join(part for part in parts if part.strip())


def _collect_commit_diff_sections(
    active_path: str, base_content: str, current_content: str, selected: Optional[List[str]]
) -> List[Dict[str, str]]:
    """Prompt sections, prose first: active file, manifest, staged files, new
    and modified files staged on commit, then images.

    Images go last so a large image regrouping can never crowd the prose
    diffs out of the context budget.
    """
    workspace_root = storage.workspace_dir.resolve()
    manifest_rel = _manifest_for(active_path)
    wanted = _resolve_wanted(workspace_root, active_path, manifest_rel, selected)

    diffs = {"staged": "", "manifest": "", "unstaged": "", "assets": ""}
    if storage.is_git_repo():
        diffs = _selected_git_diffs(workspace_root, active_path, manifest_rel, wanted)

    sections: List[Dict[str, str]] = []
    if active_path in wanted:
        active_diff = _compute_unified_diff(active_path, base_content, current_content).strip()
        if active_diff:
            in_staged = f"b/{active_path}" in diffs["staged"]
            tag = "UNSTAGED EDITS IN ACTIVE FILE" if in_staged else "AUTO-STAGE CHANGES FOR ACTIVE FILE"
            sections.append({"header": f"{tag} ({active_path}):", "content": active_diff})
    if diffs["manifest"]:
        sections.append({"header": f"AUTO-STAGE CHANGES FOR MANIFEST ({manifest_rel}):", "content": diffs["manifest"]})
    if diffs["staged"]:
        header = "STAGED CHANGES IN SELECTED FILES:" if selected is not None else "STAGED CHANGES IN REPOSITORY:"
        sections.append({"header": header, "content": diffs["staged"]})
    if diffs["unstaged"]:
        sections.append({"header": "NEW AND MODIFIED FILES (STAGED ON COMMIT):", "content": diffs["unstaged"]})
    if diffs["assets"]:
        sections.append({"header": "IMAGES AND IMAGE GROUPS:", "content": diffs["assets"]})
    return sections


# A commit message needs no thinking. A thinking model asked anyway can spend the whole budget
# thinking and return no text, so thinking is turned off and an empty reply is retried once
# with more room.
COMMIT_MESSAGE_MAX_TOKENS = 1500
COMMIT_MESSAGE_RETRY_MAX_TOKENS = 4000


def _text_attr(client: Any, name: str) -> Optional[str]:
    value = getattr(client, name, None)
    return value if isinstance(value, str) else None


def _generate_commit_text(client: Any, system_prompt: str, user_prompt: str) -> Tuple[str, List[Dict[str, Any]]]:
    """The model's reply and one record per attempt (budget, why it stopped, whether it was empty)."""
    attempts: List[Dict[str, Any]] = []
    raw = ""
    for max_tokens in (COMMIT_MESSAGE_MAX_TOKENS, COMMIT_MESSAGE_RETRY_MAX_TOKENS):
        raw = client.generate(system_prompt, user_prompt, stream=False, temperature=0.3,
                              max_tokens=max_tokens, reasoning="off") or ""
        thinking = _text_attr(client, "last_thinking_output")
        attempts.append({
            "max_tokens": max_tokens,
            "finish_reason": _text_attr(client, "last_finish_reason"),
            "empty": not raw.strip(),
            **({"thinking_chars": len(thinking)} if thinking else {}),
        })
        if raw.strip():
            break
    return raw, attempts


def _empty_reply_message(attempts: List[Dict[str, Any]]) -> str:
    reason = attempts[-1].get("finish_reason") or "unknown"
    hint = " It used its whole output budget, probably on thinking." if reason == "length" else ""
    return (f"The model returned no text after {len(attempts)} tries (stopped: {reason}).{hint} "
            "Try again, or choose an endpoint whose model does not think.")


@router.post("/generate-commit-message")
async def generate_commit_message(req: GenerateCommitMessageRequest):
    try:
        t0 = time.perf_counter()
        decoded_path = urllib.parse.unquote(req.path)
        base_content = req.base_content
        if base_content is None:
            base_info = storage.get_diff_base(decoded_path)
            base_content = base_info.get("base_content") or ""

        current_content = req.current_content
        if current_content is None:
            current_content = storage.read_input_file(decoded_path)

        from api.routers.assist import resolve_simple_assist_client, get_active_context_window
        from api.services.assist_helpers import load_simple_prompt
        client = resolve_simple_assist_client()

        loaded_prompt = load_simple_prompt("commit-message.md")
        system_prompt = loaded_prompt or (
            "You are a helpful assistant for a writer creating Git commit messages for chapter drafts and notes.\n"
            "Generate a concise Git commit title and an optional brief commit comment describing the changes.\n"
            "Rules:\n"
            "- Title: Conventional commit format (e.g., feat(ch01): ..., edit(lore): ..., fix(dialogue): ...), under 72 chars.\n"
            "- Comment: 1-3 sentences or bullet points summarizing key narrative, structural, character, or word changes.\n"
            "- Prose changes come first. An \"IMAGES AND IMAGE GROUPS\" section lists illustration files and image "
            "variant groups (alternate versions of one illustration). Mention them briefly as illustrations, using "
            "image prompts to say what they depict; never name internal bookkeeping files.\n"
            "- Return JSON ONLY in this exact schema with no extra text: {\"title\": \"...\", \"comment\": \"...\"}"
        )

        selected = [urllib.parse.unquote(p) for p in req.paths] if req.paths is not None else None
        diff_sections = _collect_commit_diff_sections(decoded_path, base_content, current_content, selected)
        if selected is not None and not diff_sections and decoded_path not in selected:
            raise HTTPException(status_code=400, detail="No changes found in the selected files.")

        # Dynamic context budget based on active endpoint configuration
        settings = storage.get_settings()
        context_window = get_active_context_window(settings)
        # Reserve ~2500 tokens for system prompt, format instructions, and max output tokens (1500)
        usable_tokens = max(2000, context_window - 2500)
        # Conservative ~3.5 chars per token, with a safe lower floor of 32,000 characters
        max_diff_chars = max(32000, int(usable_tokens * 3.5))

        if diff_sections:
            assembled_parts = []
            remaining_budget = max_diff_chars

            for section in diff_sections:
                header = section["header"]
                content = section["content"]
                cost_overhead = len(header) + 4
                available_for_content = max(500, remaining_budget - cost_overhead)

                if len(content) > available_for_content:
                    content = _truncate_diff_cleanly(content, available_for_content)

                assembled_parts.append(f"{header}\n{content}")
                total_used = sum(len(p) + 2 for p in assembled_parts)
                remaining_budget = max(0, max_diff_chars - total_used)
                if remaining_budget <= 500:
                    break

            combined_diff = "\n\n".join(assembled_parts)
            user_prompt = (
                f"CHANGES TO COMMIT:\n\n{combined_diff}\n\n"
                "Generate commit title and comment in JSON format:"
            )
        else:
            max_half = max_diff_chars // 2
            trunc_base = _truncate_diff_cleanly(base_content, max_half)
            trunc_curr = _truncate_diff_cleanly(current_content, max_half)
            user_prompt = (
                f"FILE: {decoded_path}\n\n"
                f"ORIGINAL / STAGED CONTENT:\n{trunc_base}\n\n"
                f"CURRENT UPDATED CONTENT:\n{trunc_curr}\n\n"
                "Generate commit title and comment in JSON format:"
            )

        loop = asyncio.get_running_loop()
        raw_output, attempts = await loop.run_in_executor(
            None, lambda: _generate_commit_text(client, system_prompt, user_prompt)
        )
        if not raw_output.strip():
            raise HTTPException(status_code=502, detail=_empty_reply_message(attempts))

        title, comment = _parse_commit_message_output(raw_output, decoded_path)
        duration_s = round(time.perf_counter() - t0, 2)
        model_used = getattr(client, "last_model_used", getattr(client, "model", "default"))
        telemetry = {
            "model": model_used,
            "usage": getattr(client, "last_usage", {}),
            "duration_s": duration_s,
            "system_prompt": system_prompt,
            "user_prompt": user_prompt,
            "raw_output": raw_output,
            "finish_reason": attempts[-1]["finish_reason"],
            "attempts": attempts,
        }
        return {"title": title, "comment": comment, "telemetry": telemetry}
    except HTTPException:
        raise
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except Exception as e:
        print(f"[generate-commit-message] Error: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to generate commit message: {e}")


@router.get("/pick-folder")
def pick_folder():
    """Open a native folder-picker dialog."""
    path = _open_folder_picker()
    return {"path": path}


@router.post("/create")
def create_workspace_endpoint(req: CreateWorkspaceRequest):
    try:
        res = storage.create_workspace(
            parent_path=req.parent_path,
            name=req.name,
            init_git=req.init_git,
        )
        # Link the workspace AFTER scaffold succeeds — a git failure won't leave
        # the app pointing at a half-built directory. Profile upsert rides in
        # the same write so rapid Creates can never clobber each other.
        if req.set_as_active:
            profile_name = req.name.strip()
            profiles = [p for p in storage.get_settings().get("workspace_profiles", []) or []]
            profiles, profile = _upsert_profile_entry(profiles, res["path"], profile_name)
            storage.update_settings({"linked_workspace_dir": res["path"], "workspace_profiles": profiles})
            res["set_as_active"] = True
            res["profiles"] = profiles
            res["profile"] = profile
        return res
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="File not found.")
    except PermissionError:
        raise HTTPException(status_code=403, detail="Access denied.")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception:
        raise HTTPException(status_code=400, detail="Failed to create workspace.")







@router.get("/stats")
def workspace_stats():
    """Aggregate stats for the active workspace (counts + chat token totals)."""
    return {"success": True, "stats": storage.get_workspace_stats()}



def _resolve_profile_path(raw: str) -> Path:
    raw_path = Path(raw).expanduser()
    if not raw_path.is_absolute():
        raise HTTPException(status_code=400, detail="Workspace path must be absolute.")
    try:
        resolved = raw_path.resolve()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid workspace path.")
    if any(part.startswith(".") for part in resolved.parts):
        raise HTTPException(status_code=400, detail="The selected path is not allowed.")
    for blocked in _SENSITIVE_PATH_PREFIXES:
        try:
            blocked_resolved = blocked.expanduser().resolve()
        except Exception:
            continue
        if _is_subpath(resolved, blocked_resolved):
            raise HTTPException(status_code=400, detail="The selected path is not allowed.")
    if resolved == resolved.parent or resolved == Path.home().resolve():
        raise HTTPException(status_code=400, detail="Root directories and home directory root cannot be used as a workspace.")
    if not resolved.exists() or not resolved.is_dir():
        raise HTTPException(status_code=400, detail="The selected directory does not exist.")
    return resolved


def _upsert_profile_entry(profiles: List[Dict[str, Any]], key: str, name: str):
    """Dedupe by resolved path: re-link updates the name and moves to front."""
    existing = next((p for p in profiles if isinstance(p, dict) and str(p.get("path", "")) == key), None)
    if existing:
        existing["name"] = name
        return [existing] + [p for p in profiles if p is not existing], existing
    profile = {"id": uuid.uuid4().hex, "name": name, "path": key}
    return [profile] + profiles, profile


@router.post("/profiles")
def upsert_profile(req: ProfileUpsertRequest):
    """Remember a workspace location as a named profile.

    Re-linking a known folder updates its name and moves it to the front —
    never creates a duplicate. Prefer the atomic /link and /create endpoints
    for Link/Create flows; this endpoint exists for standalone use.
    """
    raw = (req.path or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="Workspace path is required.")
    resolved = _resolve_profile_path(raw)

    name = (req.name or "").strip() or resolved.name
    key = str(resolved)
    profiles = [p for p in storage.get_settings().get("workspace_profiles", []) or []]
    profiles, profile = _upsert_profile_entry(profiles, key, name)
    storage.update_settings({"workspace_profiles": profiles})
    return {"success": True, "profiles": profiles, "profile": profile}


@router.post("/link")
def link_workspace(req: LinkWorkspaceRequest):
    """Link an existing directory AND record its profile atomically.

    A single read-modify-write: link, profile upsert, and optional git-init
    result all persist in one update_settings call, so rapid Link actions
    can never clobber each other's profiles.
    """
    raw = (req.path or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="Workspace path is required.")
    resolved = _resolve_profile_path(raw)

    git_info: Dict[str, Any] = {
        "initialized": False, "staged": False, "committed": False, "already_tracked": False,
        "git_parent": None, "git_unavailable": False, "init_failed": False,
        "error": None,
    }
    if req.init_git:
        git_info = _init_git_repo(resolved, auto_commit=False)


    name = (req.name or "").strip() or resolved.name
    key = str(resolved)
    profiles = [p for p in storage.get_settings().get("workspace_profiles", []) or []]
    profiles, profile = _upsert_profile_entry(profiles, key, name)
    merged = storage.update_settings({"linked_workspace_dir": key, "workspace_profiles": profiles})
    if not is_git_repo(resolved):
        storage._scaffold_shadow_baselines(resolved)
    return {
        "success": True,
        "linked_workspace_dir": merged.get("linked_workspace_dir"),
        "profiles": profiles,
        "profile": profile,
        "git": git_info,
        "git_requested": bool(req.init_git),
    }


@router.patch("/profiles/{profile_id}")
def rename_profile(profile_id: str, req: ProfileRenameRequest):
    """Rename a saved profile. The folder on disk is untouched."""
    name = (req.name or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="Profile name is required.")
    profiles = [p for p in storage.get_settings().get("workspace_profiles", []) or []]
    target = next((p for p in profiles if isinstance(p, dict) and p.get("id") == profile_id), None)
    if target is None:
        raise HTTPException(status_code=404, detail="Profile not found.")
    target["name"] = name
    storage.update_settings({"workspace_profiles": profiles})
    return {"success": True, "profiles": profiles, "profile": target}


@router.delete("/profiles/{profile_id}")
def delete_profile(profile_id: str, mode: str = "forget"):
    """Remove a profile. `mode=forget` drops the entry only (folder untouched).

    `mode=delete` additionally deletes the workspace folder from disk after
    strict safety checks (must exist, no dot-parts, outside sensitive
    prefixes). Deleting the active profile falls back to default either way.
    """
    if mode not in ("forget", "delete"):
        raise HTTPException(status_code=400, detail="mode must be 'forget' or 'delete'.")
    profiles = [p for p in storage.get_settings().get("workspace_profiles", []) or []]
    removed = next((p for p in profiles if isinstance(p, dict) and p.get("id") == profile_id), None)
    if removed is None:
        raise HTTPException(status_code=404, detail="Profile not found.")
    profiles = [p for p in profiles if not (isinstance(p, dict) and p.get("id") == profile_id)]

    dir_removed = False
    if mode == "delete":
        try:
            target = Path(str(removed.get("path", ""))).expanduser().resolve()
        except Exception:
            raise HTTPException(status_code=400, detail="Invalid workspace path.")
        if not target.exists() or not target.is_dir():
            raise HTTPException(status_code=400, detail="The workspace directory does not exist.")
        if any(part.startswith(".") for part in target.parts):
            raise HTTPException(status_code=400, detail="The selected path is not allowed.")
        for blocked in _SENSITIVE_PATH_PREFIXES:
            try:
                if _is_subpath(target, blocked.expanduser().resolve()):
                    raise HTTPException(status_code=400, detail="The selected path is not allowed.")
            except HTTPException:
                raise
            except Exception:
                pass
        try:
            shutil.rmtree(target)
            dir_removed = True
        except Exception:
            raise HTTPException(status_code=500, detail="Failed to delete the workspace directory.")

    updates: Dict[str, Any] = {"workspace_profiles": profiles}
    current = storage.get_settings().get("linked_workspace_dir")
    try:
        current_resolved = str(Path(current).expanduser().resolve()) if current else None
    except Exception:
        current_resolved = str(current) if current else None
    if current and current_resolved == str(removed.get("path", "")):
        updates["linked_workspace_dir"] = None
    merged = storage.update_settings(updates)
    return {"success": True, "profiles": profiles, "linked_workspace_dir": merged.get("linked_workspace_dir"), "dir_removed": dir_removed}



@router.post("/files")
def create_input_file(req: CreateFileRequest):
    try:
        return storage.create_input_file(req.folder, req.name, req.content)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.delete("/files/{path:path}")
def delete_input_file(path: str):
    try:
        decoded_path = urllib.parse.unquote(path)
        storage.delete_input_file(decoded_path)
        return {"success": True}
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="File not found.")
    except PermissionError:
        raise HTTPException(status_code=403, detail="Access denied.")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception:
        raise HTTPException(status_code=500, detail="An internal error occurred.")


@router.post("/finalize-deletions")
def finalize_deletions():
    try:
        return storage.finalize_deletions()
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="File not found.")
    except PermissionError:
        raise HTTPException(status_code=403, detail="Access denied.")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception:
        raise HTTPException(status_code=500, detail="An internal error occurred.")


@router.put("/files/{path:path}")
def update_input_file(path: str, req: UpdateFileRequest):
    try:
        decoded_path = urllib.parse.unquote(path)
        storage.update_input_file(decoded_path, req.content, allow_empty=req.allow_empty)
        return {"success": True}
    except BlankOverwriteRejected as e:
        raise HTTPException(status_code=409, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.patch("/files/{path:path}")
def rename_input_file(path: str, req: RenameFileRequest):
    try:
        decoded_path = urllib.parse.unquote(path)
        from api.services.plan_rename import follow_rename, refuse_while_undecided
        refuse_while_undecided(storage, decoded_path.replace("\\", "/"), req.name)
        res = storage.rename_input_file(decoded_path, req.name)
        new_path = res.get("path") if isinstance(res, dict) else None
        if new_path and new_path != decoded_path:
            from api.services.review_changesets import record_rename_in_changesets
            record_rename_in_changesets(decoded_path, new_path)
            from api.services.plan_threads import record_rename
            record_rename(decoded_path, new_path)
            from api.services import review_runs
            review_runs.record_rename(decoded_path, new_path)
            followed = follow_rename(storage, decoded_path.replace("\\", "/"), new_path)
            res["updated_plans"] = list(dict.fromkeys([*res["updated_plans"], *followed.pop("updated_plans")]))
            res["follow_up"] = followed
        return res
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.patch("/folders/{path:path}")
def rename_folder(path: str, req: RenameFileRequest):
    try:
        decoded_path = urllib.parse.unquote(path)
        return storage.rename_folder(decoded_path, req.name)
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.delete("/folders/{path:path}")
def delete_folder(path: str):
    try:
        decoded_path = urllib.parse.unquote(path)
        storage.delete_folder(decoded_path)
        return {"success": True}
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/styles")
def get_styles():
    try:
        manifest = storage._load_manifest("styles/STYLES.md")
        styles = []
        for name, desc in manifest.items():
            if not name.lower().endswith(".md"):
                styles.append({
                    "name": name.lower(),
                    "description": desc or ""
                })
        return styles
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="File not found.")
    except PermissionError:
        raise HTTPException(status_code=403, detail="Access denied.")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception:
        raise HTTPException(status_code=500, detail="An internal error occurred.")


# ---------------------------------------------------------------------------
# Image assets (workspace/assets/) — first-class resources, not LLM payloads
# ---------------------------------------------------------------------------

def _media_error(e: Exception) -> HTTPException:
    msg = str(e)
    if isinstance(e, FileNotFoundError) or "not found" in msg.lower():
        return HTTPException(status_code=404, detail=msg)
    if "Access denied" in msg:
        return HTTPException(status_code=403, detail=msg)
    return HTTPException(status_code=400, detail=msg)


@router.post("/media")
async def upload_media(file: UploadFile = File(...)):
    """Persist an uploaded image to workspace/assets/. Streams to a temp
    file (bounded memory, no app-level size cap — local-first)."""
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".margin-upload")
    try:
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            tmp.write(chunk)
        tmp.close()
        return storage.save_media_file(
            tmp.name, file.filename or "", file.content_type or "")
    except Exception as e:
        raise _media_error(e)
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


@router.post("/media/from-url")
def upload_media_from_url(req: MediaFromUrlRequest):
    """Fetch a remote image and store it locally so documents never depend
    on external hosts. Streams to a temp file; on failure: 400, and the
    editor inserts nothing."""
    url = (req.url or "").strip()
    if not url.lower().startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="URL must be http(s)")
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".margin-upload")
    try:
        request = urllib.request.Request(
            url, headers={"User-Agent": "margin-writing-app/1.0"})
        with urllib.request.urlopen(request, timeout=20) as resp:  # noqa: S310
            content_type = resp.headers.get("Content-Type", "")
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                tmp.write(chunk)
        tmp.close()
        # Derive a display name from the URL path for slug purposes only.
        path_part = urllib.parse.urlparse(url).path.rsplit("/", 1)[-1]
        return storage.save_media_file(tmp.name, req.name or path_part, content_type)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Could not fetch image: {e}")
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


@router.get("/media/{path:path}")
def read_media(path: str):
    try:
        decoded_path = urllib.parse.unquote(path)
        full, media_type = storage.read_media(decoded_path)
        return FileResponse(str(full), media_type=media_type)
    except Exception as e:
        raise _media_error(e)


# ---------------------------------------------------------------------------
# Manifest summary (CHAPTERS.md, etc.)
# ---------------------------------------------------------------------------

@router.get("/manifest-summary")
async def get_manifest_summary(path: str):
    try:
        decoded_path = urllib.parse.unquote(path)
        info = storage.get_manifest_info_for_file(decoded_path)
        return info
    except (ValueError, FileNotFoundError) as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to get manifest summary: {e}")


def _truncate_content_cleanly(text: str, max_chars: int) -> str:
    """Truncate document content cleanly at a line boundary to fit model context."""
    if not text or len(text) <= max_chars:
        return text
    truncated = text[:max_chars]
    last_nl = truncated.rfind("\n")
    if last_nl > max_chars // 2:
        truncated = truncated[:last_nl]
    return truncated + "\n\n... [document content truncated to fit model context window] ..."


@router.post("/generate-manifest-summary")
async def generate_manifest_summary(req: GenerateManifestSummaryRequest):
    try:
        t0 = time.perf_counter()
        decoded_path = urllib.parse.unquote(req.path)
        content = req.content
        if content is None:
            content = storage.read_input_file(decoded_path)

        max_words = req.max_words if req.max_words in (50, 100, 250, 500) else 50

        from api.routers.assist import resolve_simple_assist_client, get_active_context_window
        from api.services.assist_helpers import load_simple_prompt
        client = resolve_simple_assist_client()

        # Dynamic context budget based on active endpoint configuration
        settings = storage.get_settings()
        context_window = get_active_context_window(settings)
        # Scaled max output tokens based on requested word count:
        # Accounts for thinking block tokens (typically 1000-2000) + target words (~4 chars/word)
        max_gen_tokens = max(2500, max_words * 4 + 2000)
        # Allocate tokens for system prompt (~1000), output tokens, and safety margin
        usable_tokens = max(2000, context_window - max_gen_tokens - 1000)
        max_content_chars = max(32000, int(usable_tokens * 3.5))

        truncated_content = _truncate_content_cleanly(content or "", max_content_chars)

        loaded_prompt = load_simple_prompt("manifest-summary.md")
        system_prompt = loaded_prompt or (
            "You are an expert editorial assistant for writers and narrative planners.\n"
            "Analyze the provided document and generate a concise title and single-paragraph summary.\n"
            "Rules:\n"
            "1. Document Title: Detect the title if given at top of document, otherwise infer from filename.\n"
            "2. Summary Paragraph: Exactly ONE cohesive paragraph (maximum {max_words} words).\n"
            "3. Response Format: Return valid JSON with 'title' and 'summary' keys only."
        )
        system_prompt = system_prompt.replace("{max_words}", str(max_words))

        filename = Path(decoded_path).name
        existing_info = storage.get_manifest_info_for_file(decoded_path) if storage.workspace_dir.exists() else {}
        existing_title = (req.current_title or existing_info.get("current_title") or "").strip()
        existing_summary = (req.current_summary or existing_info.get("current_summary_text") or existing_info.get("current_summary") or "").strip()

        prompt_lines = [
            f"FILENAME: {filename}",
            f"FILE PATH: {decoded_path}",
        ]
        if existing_title:
            prompt_lines.append(f"CURRENT CHAPTER NAME / TITLE: {existing_title}")
        if existing_summary:
            prompt_lines.append(f"CURRENT SUMMARY: {existing_summary}")
        prompt_lines.extend([
            f"MAX WORDS: {max_words}",
            "",
            f"DOCUMENT CONTENT:\n{truncated_content}",
            "",
            f"Respond ONLY with a JSON object containing 'title' and 'summary' (maximum {max_words} words):"
        ])
        user_prompt = "\n".join(prompt_lines)

        loop = asyncio.get_running_loop()
        raw_output = await loop.run_in_executor(
            None,
            # No thinking: a thinking model can spend the whole budget on it and return no text
            lambda: client.generate(system_prompt, user_prompt, stream=False, temperature=0.3,
                                    max_tokens=max_gen_tokens, reasoning="off")
        )

        text = raw_output.strip()
        text = re.sub(r'<think>[\s\S]*?</think>', '', text).strip()
        text = re.sub(r'^```(?:json)?\s*', '', text, flags=re.IGNORECASE)
        text = re.sub(r'\s*```$', '', text).strip()

        title = ""
        summary = ""

        # 1. Try parsing direct JSON
        try:
            data = json.loads(text)
            if isinstance(data, dict):
                title = str(data.get("title") or "").strip()
                summary = str(data.get("summary") or "").strip()
        except Exception:
            pass

        # 2. Try extracting outermost { ... }
        if not summary:
            m = re.search(r'\{[\s\S]*\}', text)
            if m:
                try:
                    data = json.loads(m.group(0))
                    if isinstance(data, dict):
                        title = str(data.get("title") or "").strip()
                        summary = str(data.get("summary") or "").strip()
                except Exception:
                    pass

        # 3. Regex field extraction
        if not summary:
            t_match = re.search(r'["\']title["\']\s*:\s*["\']([\s\S]*?)(?:["\']\s*(?:,|\})|["\']\s*$)', text, re.IGNORECASE)
            if t_match:
                title = t_match.group(1).strip()
            s_match = re.search(r'["\']summary["\']\s*:\s*["\']([\s\S]*?)(?:["\']\s*(?:,|\})|["\']\s*$)', text, re.IGNORECASE)
            if s_match:
                summary = s_match.group(1).strip()

        # Fallback for summary if JSON parsing failed completely
        if not summary:
            summary = text.strip(' "“\'”{}')

        # Fallback for title if empty: prioritize existing title, then heading in document content, then filename
        if not title and existing_title:
            title = existing_title

        if not title:
            for line in (content or "").splitlines():
                line_clean = line.strip()
                if line_clean.startswith("#"):
                    title = re.sub(r"^#+\s*", "", line_clean).strip()
                    break

        if not title:
            base_stem = Path(decoded_path).stem
            # Clean numeric prefix e.g. 0010-
            base_stem = re.sub(r"^\d+[-_]", "", base_stem)
            title = base_stem.replace("_", " ").replace("-", " ").title()

        title = title.strip(' "“\'”').rstrip(". :—–-")
        summary = summary.strip(' "“\'”')

        # Clean title duplication if summary already begins with title
        if title and summary.lower().startswith(title.lower()):
            summary = summary[len(title):].lstrip(". :—–- ").strip()

        # Application builds the combined formatted summary string: "<Title>. <Summary>"
        formatted_summary = f"{title}. {summary}" if title else summary

        duration_s = round(time.perf_counter() - t0, 2)
        model_used = getattr(client, "last_model_used", getattr(client, "model", "default"))

        telemetry = {
            "model": model_used,
            "usage": getattr(client, "last_usage", {}),
            "duration_s": duration_s,
            "system_prompt": system_prompt,
            "user_prompt": user_prompt,
            "raw_output": raw_output,
        }
        return {
            "title": title,
            "summary": formatted_summary,
            "summary_text": summary,
            "formatted_summary": formatted_summary,
            "filename": filename,
            "max_words": max_words,
            "telemetry": telemetry,
        }
    except HTTPException:
        raise
    except (ValueError, FileNotFoundError) as e:
        raise HTTPException(status_code=400, detail=str(e))
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except Exception as e:
        print(f"[generate-manifest-summary] Error: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to generate manifest summary: {e}")


@router.post("/update-manifest-summary")
async def update_manifest_summary(req: UpdateManifestSummaryRequest):
    try:
        decoded_path = urllib.parse.unquote(req.path)
        result = storage.update_manifest_summary(decoded_path, req.summary, max_chars=req.max_chars)
        if req.stage and storage.is_git_repo():
            manifest_rel_path = result.get("manifest_path")
            if manifest_rel_path:
                storage.stage_file(manifest_rel_path)
        return result
    except (ValueError, FileNotFoundError) as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to update manifest summary: {e}")

