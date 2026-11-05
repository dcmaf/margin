import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

import requests
from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from api.services import image_telemetry
from api.services.file_storage import storage
from api.services.invocation_trace import InvocationTrace, tracing
from api.services.image_variants import normalize_path
from api.services.image_providers import (
    compose_final_prompt,
    entry_model,
    extract_comfy_image_candidates,
    extract_comfy_seed_candidates,
    extract_comfy_text_candidates,
    get_image_provider,
    list_styles,
    resolve_style_prompt,
    validate_comfy_workflow,
)

router = APIRouter(prefix="/api/images", tags=["images"])


class GenerateImageRequest(BaseModel):
    prompt: str = ""
    style_name: Optional[str] = None
    reference_path: Optional[str] = None
    # Per-request provider override (the Imagine dialog's picker); the
    # saved default `active_image_endpoint` is never changed.
    endpoint_id: Optional[str] = None
    # Path of the image this generation swaps out (Imagine again,
    # Re-imagine). The new image joins that image's variant group.
    replaces: Optional[str] = None
    # Telemetry of the prompt draft this generation used (Imagine dialog),
    # so the history entry shows the whole run: context → prompt → image.
    # Display-only; reduced to the expected shape before it is stored.
    draft_telemetry: Optional[Dict[str, Any]] = None


class RemoveVariantsRequest(BaseModel):
    paths: List[str]
    # The image currently shown in the document — never removable.
    current: Optional[str] = None
    # Also delete the files, when no chapter references them.
    delete_files: bool = False
    # The chapter open in the editor and the images its *live* document
    # uses: saves lag behind edits, so its saved copy is not consulted.
    open_file: Optional[str] = None
    open_file_images: List[str] = []


class DraftPromptRequest(BaseModel):
    # Manuscript text from the start of the chapter up to the insertion point.
    text_before: str = ""
    # Whatever the author already typed — treated as guidance, not replaced blindly.
    guidance: str = ""
    style_name: Optional[str] = None
    endpoint_id: Optional[str] = None


def _settings_for(endpoint_id: Optional[str]) -> Dict[str, Any]:
    """Settings with the request's provider swapped in as the active one,
    in memory only. Unknown ids are a client error, never a silent
    fallback to a different provider."""
    settings = storage.get_settings()
    wanted = (endpoint_id or "").strip()
    if wanted:
        entries = settings.get("image_endpoints")
        if not isinstance(entries, dict) or not isinstance(entries.get(wanted), dict):
            raise HTTPException(status_code=400,
                                detail=f"Image provider {wanted!r} no longer exists — pick another in the Imagine dialog.")
        settings = {**settings, "active_image_endpoint": wanted}
    return settings


class ComfyAnalyzeRequest(BaseModel):
    workflow: Dict[str, Any]


@router.get("/styles")
def get_image_styles():
    return {"styles": list_styles(storage.get_settings())}


@router.get("/provider-defaults")
def get_provider_defaults():
    """Known provider/model prompt limits and generation timeouts, for the
    settings placeholders. These backend tables are the only copy; the UI
    matches against them."""
    from api.services import image_prompt as ipr
    from api.services import image_providers as ipv

    return {
        "limits": ipr.known_limits_table(),
        # Built-in look prompts, so the Imagine dialogs can count the look's
        # share of the limit (overrides and custom looks are in settings).
        "builtin_styles": {k: v for k, v in ipv.BUILTIN_STYLES.items() if v},
        "look_separator": ipr.LOOK_SEPARATOR,
        "aliases": ipr.provider_aliases(),
        "timeouts": {
            "defaults": dict(ipv.DEFAULT_GENERATION_TIMEOUT_S),
            "min": ipv.MIN_GENERATION_TIMEOUT_S,
            "max": ipv.MAX_GENERATION_TIMEOUT_S,
        },
    }


@router.get("/logs")
def get_image_logs():
    return {"logs": storage.get_image_logs()}


@router.get("/origin")
def get_image_origin(path: str):
    """The original text-to-image prompt and look behind an image.

    Images re-made with "Imagine again" are logged with the *edit*
    instruction and the image they edited as reference, so the chain is
    followed back to the first text-only generation. `found` is false when
    the image has no log (uploaded, or pruned from the 100-entry history)."""
    logs = storage.get_image_logs()
    by_path: Dict[str, Dict[str, Any]] = {}
    for entry in logs:  # sorted oldest first — later runs win
        p = normalize_path(entry.get("path"))
        if p:
            by_path[p] = entry

    current = by_path.get(normalize_path(path))
    if current is None:
        return {"found": False, "prompt": "", "style": None, "edited": False}
    edited = False
    seen = set()
    while current.get("reference_path") and current.get("path") not in seen:
        seen.add(current.get("path"))
        ref = normalize_path(current.get("reference_path"))
        parent = by_path.get(ref) if ref else None
        if parent is None:
            break
        current = parent
        edited = True
    # If the chain ends at an edit whose source is gone, its instruction is
    # the best prompt there is — still useful as a starting point.
    return {
        "found": True,
        "prompt": current.get("prompt") or "",
        "style": current.get("style"),
        "edited": edited or bool(current.get("reference_path")),
    }


@router.get("/telemetry")
def get_image_telemetry(path: str):
    """The recorded telemetry of the run that created the image at `path`
    (latest run wins). `found` is false for images with no history entry
    (uploaded, pruned) or entries logged before telemetry was recorded."""
    wanted = normalize_path(path)
    entry = None
    for candidate in storage.get_image_logs():  # oldest first
        if wanted and normalize_path(candidate.get("path")) == wanted:
            entry = candidate
    telemetry = entry.get("telemetry") if entry else None
    if not isinstance(telemetry, dict):
        return {"found": False, "telemetry": None, "timestamp": None}
    return {"found": True, "telemetry": telemetry, "timestamp": entry.get("timestamp")}


def _variant_store():
    from api.services.image_variants import FILE_NAME, VariantStore

    return VariantStore(storage.generated_dir() / FILE_NAME)


def _asset_exists(path: str) -> bool:
    """True when `path` is a file inside assets/. A path that fails safe
    resolution (traversal, hidden parts) counts as missing."""
    try:
        return storage.media_resolve(path).is_file()
    except (ValueError, OSError):
        return False


def _with_exists(view: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    if view:
        for v in view["variants"]:
            v["exists"] = _asset_exists(v.get("path") or "")
    return view


@router.get("/variants")
def get_image_variants(path: str):
    """The variant group of an image (every image that replaced, or was
    replaced by, another in the same spot). `group` is null when the image
    has none. The first lookup of an ungrouped image may save a group
    rebuilt from the generation history, and every lookup drops variants
    whose file is gone (never `path` itself, so a document pointing at a
    missing file can still switch to a surviving variant)."""
    try:
        view = _variant_store().group_for(path, storage.get_image_logs(), exists=_asset_exists)
    except (OSError, RuntimeError, ValueError) as e:
        print(f"Could not read image variants: {e}")
        raise HTTPException(status_code=500, detail="Could not read image variants")
    return {"group": _with_exists(view)}


def _referenced_paths(paths: List[str], open_file: Optional[str] = None,
                      open_file_images: Optional[List[str]] = None) -> set:
    """Which of `paths` any workspace Markdown file still references. The
    open chapter counts by its live images, not its (possibly stale) save.
    A path counts wherever it appears, so `./assets/…` and `/assets/…` do too.

    Fails closed: if the file list or any file can't be read, every path
    counts as in use, so nothing is deleted on a guess."""
    found: set = {p for p in paths if any(p in src for src in open_file_images or [])}
    try:
        files = storage.list_input_files()
    except (OSError, ValueError) as e:
        print(f"Could not list workspace files; keeping all variant files: {e}")
        return set(paths)
    for f in files:
        if len(found) == len(paths):
            break
        if open_file and f.get("path") == open_file:
            continue
        try:
            text = storage.read_input_file(f["path"])
        except (OSError, ValueError) as e:
            print(f"Could not read {f.get('path')!r}; keeping all variant files: {e}")
            return set(paths)
        found.update(p for p in paths if p in text)
    return found


def _delete_unreferenced(paths: List[str], referenced: set) -> Dict[str, List[str]]:
    """Delete the generated image files among `paths` that nothing
    references. Returns {"deleted", "in_use", "failed"}; uploads and
    non-image files are left alone and reported in none of them."""
    from api.services.image_variants import GENERATED_PREFIX, is_image_path

    out: Dict[str, List[str]] = {"deleted": [], "in_use": [], "failed": []}
    for p in paths:
        if not p.startswith(GENERATED_PREFIX) or not is_image_path(p):
            continue
        if p in referenced:
            out["in_use"].append(p)
            continue
        try:
            full = storage.media_resolve(p)
            if full.is_file():
                full.unlink()
                out["deleted"].append(p)
        except (OSError, ValueError) as e:
            print(f"Could not delete variant file {p!r}: {e}")
            out["failed"].append(p)
    return out


@router.post("/variants/remove")
def remove_image_variants(req: RemoveVariantsRequest):
    """Take variants out of their group, optionally deleting their files.
    Files are deleted only when they are images under assets/generated/
    that no chapter references; uploads are never deleted."""
    current = normalize_path(req.current)
    paths = [normalize_path(p) for p in req.paths if normalize_path(p)]
    if not paths:
        raise HTTPException(status_code=400, detail="No variants to remove")
    if current and current in paths:
        raise HTTPException(status_code=400, detail="The image shown in the document can't be removed — step to another variant first.")
    store = _variant_store()
    try:
        removed = store.remove(paths)
    except (OSError, RuntimeError) as e:
        print(f"Could not update image variants: {e}")
        raise HTTPException(status_code=500, detail="Could not update image variants")
    result: Dict[str, List[str]] = {"deleted": [], "in_use": [], "failed": []}
    if req.delete_files and removed:
        referenced = _referenced_paths(
            removed, normalize_path(req.open_file) or None,
            [normalize_path(p) for p in req.open_file_images])
        result = _delete_unreferenced(removed, referenced)
    try:
        view = store.group_for(current, exists=_asset_exists) if current else None
    except (OSError, RuntimeError, ValueError) as e:
        print(f"Could not read image variants: {e}")
        view = None
    return {"removed": removed, **result, "group": _with_exists(view)}


@router.delete("/logs/{log_id}")
def delete_image_log(log_id: str):
    if not storage.delete_image_log(log_id):
        raise HTTPException(status_code=404, detail="Image log entry not found")
    return {"success": True}


@router.post("/reveal")
def reveal_generated_folder():
    """Open the workspace assets/generated/ folder in the OS file manager.
    Fixed directory only — no user input, nothing to traverse."""
    import subprocess
    import sys
    import shutil

    target = storage.generated_dir()
    try:
        if sys.platform == "darwin":
            cmd = shutil.which("open") or "open"
            subprocess.Popen([cmd, str(target)])
        elif sys.platform == "win32":
            cmd = shutil.which("explorer") or "explorer"
            subprocess.Popen([cmd, str(target)])
        else:
            cmd = shutil.which("xdg-open") or "xdg-open"
            subprocess.Popen([cmd, str(target)])
    except FileNotFoundError:
        raise HTTPException(status_code=400, detail="Could not open folder: file manager not found")
    except OSError as e:
        print(f"Could not open folder: {e}")
        raise HTTPException(status_code=400, detail="Could not open folder")
    return {"success": True, "path": "assets/generated"}


@router.post("/comfy/analyze")
def analyze_comfy_workflow(req: ComfyAnalyzeRequest):
    """Validate an imported ComfyUI API-format workflow and rank its text
    and image inputs as prompt/reference-mapping candidates. No generation,
    no persistence — the frontend saves workflow + mappings via settings
    when the user picks."""
    try:
        workflow = validate_comfy_workflow(req.workflow)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {
        "node_count": len(workflow),
        "candidates": extract_comfy_text_candidates(workflow),
        "image_candidates": extract_comfy_image_candidates(workflow),
        "seed_candidates": extract_comfy_seed_candidates(workflow),
    }


#: Share of the text endpoint's context window spent on the manuscript
#: excerpt and on reference files (the rest is prompt + output headroom).
_EXCERPT_SHARE = 0.35
_CONTEXT_SHARE = 0.30
_CHARS_PER_TOKEN = 3

#: One deadline (seconds) for both model calls of a draft. It stays under
#: the browser's 300 s timeout, so the server gives up first and the
#: dialog gets a real error instead of an abort while work continues.
_DRAFT_DEADLINE_S = 270
#: The selection step is best-effort, so it gets at most this much.
_SELECTION_TIMEOUT_S = 90
#: Below this, there is no point starting the final call.
_MIN_CALL_S = 10
#: Clock for the draft deadline (a module hook so tests can move it
#: without touching the process-wide time.monotonic).
_clock = time.monotonic

#: What a text-endpoint call can raise: network/HTTP errors (requests),
#: a non-JSON body (ValueError) or an unexpected response shape.
_LLM_ERRORS = (requests.RequestException, ValueError, KeyError, IndexError, TypeError)


def _active_image_entry(settings: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    entries = settings.get("image_endpoints")
    entry = entries.get(settings.get("active_image_endpoint")) if isinstance(entries, dict) else None
    return entry if isinstance(entry, dict) else None


def _file_summary(f: Dict[str, Any]) -> str:
    """Manifest description, or the file's opening when it has none."""
    from api.services import image_prompt as ipr

    summary = str(f.get("description") or "").strip()
    if summary:
        return summary[:ipr.SUMMARY_CHARS]
    try:
        return ipr.summarize_file(storage.read_input_file(f["path"]))[:ipr.SUMMARY_CHARS]
    except (OSError, ValueError):
        return ""


def _pick_more_files(client, files: List[Dict[str, Any]], ignored: set, matched: List[str],
                     scene_text: str, guidance: str, timeout: float,
                     calls: Optional[List[Dict[str, Any]]] = None) -> List[str]:
    """Selection step. Folders vary by project (lore, locations, items…
    with or without manifests), and scenes often describe a place or person
    without naming them, so the model picks from a one-line index of every
    remaining candidate. On any failure the name matches stand alone.
    When `calls` is given, the call is appended to it for telemetry."""
    from api.routers import assist
    from api.services import image_prompt as ipr

    candidates = [f for f in ipr.candidate_files(files, ignored) if f.get("path") not in matched]
    if not candidates or timeout < _MIN_CALL_S:
        return []
    index = [(f["path"], _file_summary(f)) for f in candidates[:ipr.MAX_CANDIDATES]]
    system_prompt = assist.load_simple_prompt(ipr.SELECTION_PROMPT_FILE)
    user_prompt = ipr.build_selection_prompt(
        scene_text=scene_text, guidance=guidance, candidates=index, preselected=matched)
    started = time.perf_counter()
    try:
        raw = client.generate_to_completion(
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            temperature=0.1,
            max_tokens=None,
            timeout=timeout,
        )
    except _LLM_ERRORS as e:
        error = image_telemetry.call_error(client, e)
        print(f"Image context selection failed, using name matches only: {error}")
        if calls is not None:
            calls.append(image_telemetry.llm_call(client, "Context selection", system_prompt, user_prompt,
                                                  None, time.perf_counter() - started, error=error))
        return []
    if calls is not None:
        calls.append(image_telemetry.llm_call(client, "Context selection", system_prompt, user_prompt,
                                              raw, time.perf_counter() - started))
    return ipr.cap_selection(ipr.parse_selection(raw, [p for p, _ in index]))


def _pinned_files(settings: Dict[str, Any], ignored: set, exclude: List[str]) -> List[str]:
    from api.routers import assist
    from api.services import image_prompt as ipr

    return [p for p in (settings.get("pinned_ref_files") or [])
            if p not in exclude and not assist.is_blocked(p, ignored)
            and p.split("/")[0].lower() not in ipr.EXCLUDED_FOLDERS]


def _context_blocks(paths: List[str], budget: int) -> Tuple[List[str], List[str]]:
    """Labelled reference blocks that fit the budget, character files first
    so the budget never drops a character's description in favour of
    setting detail. Returns (blocks, used_paths)."""
    from api.services import image_prompt as ipr

    ordered = sorted(paths, key=lambda p: 0 if "character" in p.split("/")[0].lower() else 1)
    blocks: List[str] = []
    used: List[str] = []
    remaining = budget
    for path in ordered:
        try:
            content = storage.read_input_file(path).strip()
        except (OSError, ValueError) as e:
            print(f"Skipping unreadable context file {path!r}: {e}")
            continue
        block = f"{ipr.context_label(path)}\n{content}"
        if len(block) > remaining:
            continue
        blocks.append(block)
        used.append(path)
        remaining -= len(block)
    return blocks, used


def _gather_context(client, settings: Dict[str, Any], scene_text: str, guidance: str, excerpt_budget: int,
                    context_budget: int, deadline: float) -> Tuple[List[str], List[str], Dict[str, Any]]:
    """Reference context: files named in the current scene (characters first
    by relevance), then model-picked ones, then pinned files — all subject
    to block rules. Returns (blocks, used_paths, telemetry stage)."""
    from api.services import image_prompt as ipr

    started = time.perf_counter()
    ignored = set(settings.get("ignored_ref_files") or [])
    try:
        files = storage.list_input_files()
    except (OSError, ValueError) as e:
        print(f"Could not list workspace files for image context: {e}")
        files = []
    matched = ipr.select_context_files(files, scene_text + "\n\n" + guidance, ignored)
    calls: List[Dict[str, Any]] = []
    picked = _pick_more_files(client, files, ignored, matched, scene_text[-excerpt_budget:], guidance,
                              timeout=min(_SELECTION_TIMEOUT_S, deadline - _clock()), calls=calls)
    pinned = _pinned_files(settings, ignored, matched + picked)
    blocks, used = _context_blocks(matched + picked + pinned, context_budget)
    stage = image_telemetry.context_stage(
        selection=calls[0] if calls else None, matched=matched, picked=picked, pinned=pinned,
        used=used, budget=context_budget, duration_s=time.perf_counter() - started)
    return blocks, used, stage


def _draft_failure(status: int, detail: str, context: Dict[str, Any], used: List[str],
                   prompt: Dict[str, Any]) -> JSONResponse:
    telemetry = image_telemetry.draft_telemetry([context, prompt], context_files=used)
    return JSONResponse(status_code=status, content={"detail": detail, "telemetry": telemetry})


@router.post("/prompt")
def draft_image_prompt(req: DraftPromptRequest):
    """Draft a text-to-image prompt from the scene before the insertion
    point, who/what it mentions, and the selected look"""
    # Local import: assist owns endpoint resolution and block rules.
    from api.routers import assist
    from api.services import image_prompt as ipr

    deadline = _clock() + _DRAFT_DEADLINE_S
    settings = _settings_for(req.endpoint_id)
    try:
        look = resolve_style_prompt(req.style_name, settings)
        limit = ipr.prompt_char_limit(_active_image_entry(settings))
        budget = ipr.prompt_budget(limit, look)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    client = assist.resolve_simple_assist_client()
    window_chars = assist.get_active_context_window(settings) * _CHARS_PER_TOKEN
    excerpt_budget = max(2000, int(window_chars * _EXCERPT_SHARE))
    context_budget = max(2000, int(window_chars * _CONTEXT_SHARE))
    guidance = req.guidance or ""
    immediate, earlier, scene = ipr.build_excerpt(req.text_before or "", excerpt_budget)
    blocks, used, context = _gather_context(client, settings, "\n\n".join(scene), guidance,
                                            excerpt_budget, context_budget, deadline)

    def prompt_stage(**kw: Any) -> Dict[str, Any]:
        return image_telemetry.prompt_stage(look=req.style_name, budget=budget, **kw)

    remaining = deadline - _clock()
    if remaining < _MIN_CALL_S:
        return _draft_failure(504, "Prompt drafting timed out — try again.", context, used,
                              prompt_stage(call=None, error="out of time before the draft call"))
    system_prompt = "\n\n".join([assist.load_simple_prompt(ipr.PROMPT_FILE), *blocks])
    user_prompt = ipr.build_user_prompt(
        guidance=guidance, immediate=immediate, earlier=earlier, look=look, budget=budget)
    call_started = time.perf_counter()
    try:
        raw = client.generate_to_completion(
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            temperature=0.4,
            max_tokens=None,
            timeout=remaining,
        )
    except _LLM_ERRORS as e:
        error = image_telemetry.call_error(client, e)
        print(f"Prompt drafting failed: {error}")
        call = image_telemetry.llm_call(client, "Draft", system_prompt, user_prompt, None,
                                        time.perf_counter() - call_started, error=error)
        timed_out = isinstance(e, requests.Timeout)
        return _draft_failure(504 if timed_out else 502,
                              "Prompt drafting timed out — try again." if timed_out else f"Prompt drafting failed: {error}",
                              context, used, prompt_stage(call=call, duration_s=call["duration_s"], error=error))
    call = image_telemetry.llm_call(client, "Draft", system_prompt, user_prompt, raw,
                                    time.perf_counter() - call_started)

    prompt = ipr.strip_look_echo(ipr.clean_model_output(raw), look)
    if not prompt:
        return _draft_failure(502, "The model returned an empty prompt — try again.", context, used,
                              prompt_stage(call=call, duration_s=call["duration_s"], error="empty prompt"))
    prompt, trimmed = ipr.fit_to_budget(prompt, budget)
    stage = prompt_stage(call=call, prompt=prompt, trimmed=trimmed, duration_s=call["duration_s"])
    telemetry = image_telemetry.draft_telemetry([context, stage], context_files=used)
    return {"prompt": prompt, "limit": limit, "budget": budget, "trimmed": trimmed,
            "context_files": used, "telemetry": telemetry}


def _check_prompt_limit(entry: Optional[Dict[str, Any]], final_prompt: str,
                        for_edit: bool, has_look: bool) -> None:
    """400 when prompt + look exceed the model's limit. An edit runs on
    the entry's edit model (when one is set) and is held to its limit."""
    from api.services import image_prompt as ipr

    limit = ipr.prompt_char_limit(entry, for_edit=for_edit)
    if limit is None or len(final_prompt) <= limit:
        return
    which = "edit" if ipr.uses_edit_model(entry, for_edit) else "generation"
    raise HTTPException(
        status_code=400,
        detail=(f"The prompt{' plus look' if has_look else ''} is {len(final_prompt)} "
                f"characters; the {which} model accepts {limit}. Shorten it or "
                "raise the limit in Settings → Imagine."))


def _log_run(run: Dict[str, Any], *, final_prompt: str, reference_path: Optional[str], path: str,
             telemetry: Optional[Dict[str, Any]] = None) -> None:
    """Persist the run (prompt, seed, asset, invocation telemetry) for the
    history view. Logging must never fail the generation itself."""
    try:
        storage.save_image_log({
            "timestamp": datetime.now(timezone.utc).isoformat(),
            **run,
            "provider": run.get("provider") or "openai-compatible",
            "final_prompt": final_prompt,
            "reference_path": reference_path,
            "path": path,
            **({"telemetry": image_telemetry.cap_for_log(telemetry)} if telemetry else {}),
        })
    except (OSError, ValueError, TypeError) as e:
        print(f"Could not save image log: {e}")


#: Provider error messages that mean bad configuration or input (400), not an upstream failure.
_CLIENT_ERROR_MARKERS = (
    "not configured", "Unknown image provider", "Unknown image style", "Prompt is required",
    "rejected the API key", "not found — is this", "not supported by the", "no longer matches",
    "API format", "not API format", "is not a text field", "is not an image field",
    "is not a seed field", "seed mapping is invalid", "needs a reference image input",
    "needs an edit workflow", "needs a text-to-image workflow", "Settings → Images",
    "ComfyUI workflow error", "ComfyUI rejected the workflow",
)


def _provider_error_status(msg: str) -> int:
    if any(s in msg for s in _CLIENT_ERROR_MARKERS):
        return 400
    # A slow local server is not a broken one: say so with 504.
    return 504 if "timed out after" in msg else 502


def _read_reference(ref_path: str) -> bytes:
    try:
        full, _mime = storage.read_media(ref_path)
        return full.read_bytes()
    except FileNotFoundError:
        raise HTTPException(status_code=400, detail=f"Reference image not found: {ref_path}")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except OSError as e:
        print(f"Could not read reference image: {e}")
        raise HTTPException(status_code=400, detail="Could not read reference image")


def _invocation(req: "GenerateImageRequest", settings: Dict[str, Any], entry: Optional[Dict[str, Any]], *,
                prompt: str, style_prompt: Optional[str], ref_path: Optional[str], replaces: Optional[str],
                for_edit: bool, model: Optional[str], reference_bytes: Optional[bytes]) -> Dict[str, Any]:
    """What was asked of the provider, without credentials."""
    return {
        "provider_id": str(settings.get("active_image_endpoint") or "") or None,
        "provider_type": (entry or {}).get("provider"),
        "model": model,
        "mode": "edit" if for_edit else "generate",
        "prompt": prompt,
        "look": req.style_name,
        "look_prompt": style_prompt,
        "reference_path": ref_path,
        "reference_bytes": len(reference_bytes) if reference_bytes is not None else None,
        "replaces": replaces,
        "endpoint_override": req.endpoint_id,
        "provider_settings": image_telemetry.safe_entry(entry),
    }


def _record_variant(replaces: str, new_path: str, reference_path: Optional[str],
                    run: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Variant lineage: the new image joins the group of the image it
    replaces. Only an existing image under assets/ can be replaced (a
    remote or missing src is skipped). Never fails the generation."""
    from api.services.image_variants import is_image_path

    if not is_image_path(replaces) or not _asset_exists(replaces):
        print(f"Not recording a variant: {replaces!r} is not an image in assets/")
        return None
    try:
        return _with_exists(_variant_store().record(
            replaces, new_path, reference_path=reference_path, meta=run,
            logs=storage.get_image_logs(), exists=_asset_exists))
    except (OSError, RuntimeError, ValueError) as e:
        print(f"Could not record image variant: {e}")
        return None


@router.post("/generate")
def generate_image(req: GenerateImageRequest):
    prompt = (req.prompt or "").strip()
    ref_path = (req.reference_path or "").strip() or None
    replaces = (req.replaces or "").strip() or None

    # Every entry point requires typed content — empty prompts are always
    # a client error, never silently expanded server-side.
    if not prompt:
        raise HTTPException(status_code=400, detail="Prompt is required")

    settings = _settings_for(req.endpoint_id)

    try:
        style_prompt = resolve_style_prompt(req.style_name, settings)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    reference_bytes = _read_reference(ref_path) if ref_path else None
    final_prompt = compose_final_prompt(prompt, style_prompt)

    # A reference image makes this an edit: it runs on the entry's edit
    # model (when one is set) and is held to that model's prompt limit.
    for_edit = reference_bytes is not None
    entry = _active_image_entry(settings)
    _check_prompt_limit(entry, final_prompt, for_edit, has_look=bool(style_prompt))

    try:
        provider = get_image_provider(settings, for_edit=for_edit)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    model = (entry_model(entry, for_edit) if entry else None) or None
    invocation = _invocation(req, settings, entry, prompt=prompt, style_prompt=style_prompt, ref_path=ref_path,
                             replaces=replaces, for_edit=for_edit, model=model, reference_bytes=reference_bytes)

    draft_stages = image_telemetry.client_draft_stages(req.draft_telemetry)

    def telemetry_for(trace: InvocationTrace, started: float, result: Optional[Dict[str, Any]] = None,
                      error: Optional[str] = None) -> Dict[str, Any]:
        image = image_telemetry.image_stage(
            invocation=invocation, final_prompt=final_prompt, trace=trace,
            duration_s=time.perf_counter() - started, model=model, result=result, error=error)
        return image_telemetry.generation_telemetry(image=image, prompt=prompt, draft_stages=draft_stages)

    started = time.perf_counter()
    with tracing() as trace:
        # The entry's own credentials are redacted wherever they turn up
        # (error messages, echoed request bodies), not just in known fields.
        trace.add_secrets(image_telemetry.entry_secrets(entry))
        try:
            result = provider.generate(final_prompt, reference_bytes)
        except ValueError as e:
            msg = trace.redact(str(e))
            # Config/auth errors are client errors; upstream failures are 502/504.
            return JSONResponse(status_code=_provider_error_status(msg),
                                content={"detail": msg, "telemetry": telemetry_for(trace, started, error=msg)})
        except Exception as e:
            msg = trace.redact(f"{type(e).__name__}: {e}")[:1000]
            print(f"Image provider failed: {msg}")
            return JSONResponse(status_code=502, content={
                "detail": f"Image provider failed ({type(e).__name__})",
                "telemetry": telemetry_for(trace, started, error=msg)})

    try:
        saved = storage.save_generated_bytes(result.data, result.mime_type)
    except ValueError as e:
        print(f"Provider returned an invalid image: {e}")
        # What arrived instead (often an HTML or JSON error page) helps
        # spot a wrong URL or an unexpected response format.
        head = trace.redact(result.data[:120].decode("utf-8", errors="replace"))
        return JSONResponse(status_code=502, content={
            "detail": "Provider returned an invalid image",
            "telemetry": telemetry_for(trace, started, error=(
                f"invalid image data: {e}; {len(result.data)} bytes "
                f"({result.mime_type or 'no type'}) starting {head!r}"))})

    telemetry = telemetry_for(trace, started, result={
        "path": saved["path"], "mime_type": result.mime_type, "bytes": len(result.data), "seed": result.seed})
    run = {
        "prompt": prompt,
        "style": req.style_name,
        "provider": str(settings.get("active_image_endpoint") or ""),
        "model": model,
        "seed": result.seed,
    }
    _log_run(run, final_prompt=final_prompt, reference_path=ref_path, path=saved["path"], telemetry=telemetry)
    group = _record_variant(replaces, saved["path"], ref_path, run) if replaces else None

    # Backend never touches Markdown — it returns the asset path and the
    # editor inserts/swaps the reference. Seed is informational only
    # (ComfyUI mapped runs; cloud providers report None).
    return {"path": saved["path"], "seed": result.seed, "variants": group, "telemetry": telemetry}
