"""Review templates, capabilities, prompt preview and persisted review runs.

Prefix `/api/assist/review`. Run state lives in `<workspace>/outputs/reviews/` (review_runs);
templates come from the app's and the workspace's `prompts/reviews/` (review_templates).
Errors are HTTPExceptions with 400/403/404 and never carry absolute paths.
"""
from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, Tuple

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from api.routers.assist import get_active_context_window
from api.services import plan_rulings, plans_ahead, review_history, review_recount, review_runs
from api.services.assist_helpers import load_simple_prompt
from api.services.writing_preferences import with_preferences
from api.services.file_storage import storage
from api.services.prose_metrics import compute_metrics, metrics_facts
from api.services.review_capabilities import review_capabilities, template_availability, values_budget
from api.services.harness_mcp import is_endpoint_configured
from api.services.harness_privacy import fail_closed, public_facts, public_values, redact_private_paragraphs
from api.services.review_pipeline import endpoint_history_chars, harness_private_text, scope_note
from api.services.review_service import (
    build_triage_user_prompt,
    estimate_tokens,
    number_sentences,
    plan_chunks,
    render_numbered,
)
from api.services.review_templates import (
    ReviewTemplate,
    active_out_of_scope,
    load_known_tics,
    app_reviews_dir,
    build_template_values,
    classify_workspace_folders,
    folder_roles_summary,
    get_template,
    load_templates,
    render_template,
    template_hash,
    triage_criteria,
    validate_template,
)
from api.services.review_scenes import pick_scenes, review_scenes
from api.services.suggestion_endpoint import AUTO_SUGGESTIONS
from api.services.suggestion_writer import relabel, with_current_risks

router = APIRouter(prefix="/api/assist/review", tags=["review-runs"])

FIND_FACTOR = 2               # Margin finds about twice the Show count (design 9.2)
LETTER_TOP_N = 8              # top-ranked findings the letter call receives (design 9.2)
MAX_SELECTION_CHARS = 60_000


class RenderScope(BaseModel):
    kind: Literal["chapter", "selection", "scenes"] = "chapter"
    selection_text: Optional[str] = None
    scene_indexes: List[int] = Field(default_factory=list)


class RenderRequest(BaseModel):
    template_id: str
    target_file: str
    author_focus: str = ""
    scope: RenderScope = Field(default_factory=RenderScope)
    focus_sections: List[str] = Field(default_factory=list)
    harness: Optional[str] = None           # defaults to settings.default_harness
    show: Optional[int] = None
    min_severity: Optional[str] = None


class IssuePatch(BaseModel):
    status: Optional[str] = None
    placement: Optional[str] = None
    resolution: Optional[Dict[str, Any]] = None
    suggested_replacement: Optional[str] = None
    anchors: Optional[List[Dict[str, Any]]] = None
    history: Optional[List[Any]] = None
    history_index: Optional[int] = None
    suggestion_action: Optional[str] = None
    suggestion_reason: Optional[str] = None
    suggestion_error: Optional[str] = None
    cut_context: Optional[Dict[str, Any]] = None
    risk_override: Optional[str] = None     # the author's own level; null goes back to Margin's


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------

def _harness_choice(settings: Dict[str, Any], requested: Optional[str]) -> Optional[str]:
    return requested if requested is not None else settings.get("default_harness")


def _clean_rel(file: str) -> str:
    return (file or "").strip().replace("\\", "/").lstrip("/")


def resolve_target(file: Optional[str]) -> Tuple[str, str]:
    """(workspace-relative path, LF text) of a markdown file, or an HTTPException."""
    rel = _clean_rel(file or "")
    if not rel:
        raise HTTPException(status_code=400, detail="A target file is required.")
    if not rel.lower().endswith(".md"):
        raise HTTPException(status_code=400, detail="Only markdown files can be reviewed.")
    try:
        path = storage._safe_resolve(rel)
    except ValueError:
        raise HTTPException(status_code=403, detail="Access denied.")
    if not path.is_file():
        raise HTTPException(status_code=404, detail="File not found.")
    try:
        with open(path, encoding="utf-8", newline="") as fh:
            text = fh.read().replace("\r\n", "\n").replace("\r", "\n")
    except (OSError, UnicodeDecodeError):
        raise HTTPException(status_code=400, detail="The file could not be read as UTF-8 text.")
    return path.relative_to(storage.workspace_dir.resolve()).as_posix(), text


def _profile(settings: Dict[str, Any], file: Optional[str], harness: Optional[str], text: Optional[str] = None) -> Dict[str, Any]:
    rel, file_text = resolve_target(file) if file else (None, None)
    return review_capabilities(settings, rel, _harness_choice(settings, harness),
                               target_text=text if text is not None else file_text)


def _applies(tpl: ReviewTemplate, rel: Optional[str], roles_target: str = "chapters") -> bool:
    return tpl.applies_to == "any" or not rel or rel.startswith(f"{roles_target}/")


def template_item(tpl: ReviewTemplate, profile: Dict[str, Any], rel: Optional[str]) -> Dict[str, Any]:
    availability = template_availability(tpl, profile)
    if not _applies(tpl, rel):
        availability = {"status": "unavailable", "reason": "This review type works on chapters (files in chapters/).", "notes": []}
    return {
        "id": tpl.id, "name": tpl.name, "description": tpl.description, "source": tpl.source,
        "applies_to": tpl.applies_to, "output": tpl.output, "defaults": tpl.defaults,
        "sections": tpl.sections, "availability": availability, "hash": template_hash(tpl),
        "warnings": tpl.warnings + validate_template(tpl, tpl.source == "app"),
    }


def _load_template(template_id: str) -> ReviewTemplate:
    tpl = get_template(template_id, app_reviews_dir(), storage.workspace_dir)
    if tpl is None:
        raise HTTPException(status_code=404, detail="Review template not found.")
    return tpl


def scoped_text(text: str, scope: RenderScope) -> Tuple[str, str]:
    """(text under review, scope label) for chapter, selection or scenes scope."""
    if scope.kind == "selection":
        selection = (scope.selection_text or "").replace("\r\n", "\n").strip()
        if not selection:
            raise HTTPException(status_code=400, detail="Selection scope needs selected text.")
        return selection[:MAX_SELECTION_CHARS], "the selection"
    if scope.kind == "scenes":
        picked = pick_scenes(text, scope.scene_indexes)
        if not picked:
            raise HTTPException(status_code=400, detail="No matching scenes for this file.")
        label = ("scene " if len(picked) == 1 else "scenes ") + ", ".join(str(s["index"] + 1) for s in picked)
        return "\n\n".join(s["text"] for s in picked), label
    return text, "whole chapter"


# ---------------------------------------------------------------------------
# Stage prompts (Preview prompt; representative of what each stage receives)
# ---------------------------------------------------------------------------

def _context_text(values: Dict[str, str]) -> str:
    parts = []
    if values.get("characters"):
        parts.append(f"CHARACTERS:\n{values['characters']}")
    if values.get("reference"):
        parts.append(f"REFERENCE:\n{values['reference']}")
    return "\n\n".join(parts)


def _stage(stage: str, system_prompt: str, user_prompt: str) -> Dict[str, Any]:
    return {"stage": stage, "system_prompt": system_prompt, "user_prompt": user_prompt,
            "est_tokens": estimate_tokens(len(system_prompt) + len(user_prompt))}


def _focus_line(tpl: ReviewTemplate, focus_sections: List[str]) -> str:
    if not focus_sections:
        return ""
    labels = [s["label"] for s in tpl.sections if s["key"] in focus_sections]
    return f"FOCUS SECTIONS: {', '.join(labels)}. Leave the other sections out." if labels else ""


def harness_directive(ctx: Dict[str, Any]) -> str:
    """The run header a harness receives with the rendered template."""
    tpl, values = ctx["tpl"], ctx["values"]
    blocked = sorted(ctx["settings"].get("ignored_ref_files") or [])
    lines = [
        "--- MARGIN REVIEW RUN ---",
        f"TEMPLATE: {tpl.name} ({tpl.id}, {tpl.source})",
        f"TARGET: {values['target']} ({ctx['scope_label']})",
        _focus_line(tpl, ctx["focus_sections"]) or None,
        f"SHOW: {ctx['show']} issues. Record up to {ctx['show'] * FIND_FACTOR} findings as you find them; "
        "Margin ranks them and holds the rest.",
        f"MINIMUM SEVERITY: {ctx['min_severity']}",
        ctx["roles_summary"],
        ("BLOCKED PATHS (do not open; Margin cannot enforce this for a harness): " + ", ".join(blocked)) if blocked else None,
        "",
        "COMPUTED FACTS (from Margin; do not recount, re-rank or measure length):",
        ctx["facts"],
    ]
    for block in (ctx.get("scope_note"), ctx.get("rulings"), ctx.get("ahead"), ctx.get("settled")):
        if block:
            lines += ["", block]
    if ctx["scope_label"] != "whole chapter":
        lines += ["", f"TEXT UNDER REVIEW ({ctx['scope_label']}):", ctx["text"]]
    if values.get("author_focus"):
        lines += ["", f"AUTHOR FOCUS:\n{values['author_focus']}"]
    return "\n".join(line for line in lines if line is not None).strip() + "\n"


def _triage_stage(ctx: Dict[str, Any]) -> Dict[str, Any]:
    tpl, values = ctx["tpl"], ctx["values"]
    criteria = triage_criteria(tpl, ctx["focus_sections"], values.get("craft") or "")
    goal = values.get("author_focus") or "Review the text against the criteria."
    if criteria:
        goal += "\n\nREVIEW CRITERIA:\n" + "\n".join(f"- {c}" for c in criteria)
    chapter = number_sentences(values["target"], ctx["text"])
    quota = ctx["show"] * FIND_FACTOR
    chunks = plan_chunks(chapter, quota, whole_chapter=ctx["tier"] in ("whole", "windowed"))
    first = chunks[0] if chunks else None
    numbered = render_numbered(chapter, first.sentences) if first else ""
    label = f"chunk 1 of {len(chunks)}" if len(chunks) > 1 else ""
    user = build_triage_user_prompt(goal, first.quota if first else quota, _context_text(values), "",
                                    values["target"], numbered, chunk_label=label, limits="\n\n".join(
                                        b for b in (ctx.get("scope_note"), ctx.get("rulings"), ctx.get("ahead"),
                                                  ctx.get("settled")) if b))
    return _stage("triage", load_simple_prompt("review-triage.md"), user)


def _suggest_stage(ctx: Dict[str, Any]) -> Dict[str, Any]:
    values = ctx["values"]
    story = ("[The whole chapter goes here.]" if ctx["tier"] == "whole"
             else "[The part of the chapter around the finding goes here.]")
    user = "\n".join([
        f"AUTHOR_GOAL:\n{values.get('author_focus') or 'Review the text against the criteria.'}\n",
        f"CONTEXT_FILES:\n{_context_text(values) or 'None.'}\n",
        f"CHAPTER ({values['target']}):\n{story}\n",
        f"ISSUE:\n[One ranked finding goes here, with its paragraph. The first {AUTO_SUGGESTIONS} get a call each; "
        "Write suggestion makes one for any other.]\n",
        "Answer with the JSON object now.",
    ])
    system = with_preferences(load_simple_prompt("review-suggest-endpoint.md"), storage.workspace_dir,
                              storage.get_settings())
    return _stage("suggest", system, user)


def _letter_stage(ctx: Dict[str, Any]) -> Dict[str, Any]:
    tpl, values = ctx["tpl"], ctx["values"]
    letter_values = dict(values, characters="", reference="")
    user = "\n".join([
        f"CHAPTER: {values.get('target_title') or values['target']} ({values['target']})",
        f"SUMMARY: {values.get('target_summary') or 'None.'}\n",
        f"COMPUTED FACTS (from Margin; do not recount):\n{ctx['facts']}\n",
        "FINDINGS (ranked by Margin):\n[The presented findings go here, one line each.]\n",
        f"TOP REVISIONS (from Margin's ranking; order them once, one-line reason each):\n"
        f"[The top {LETTER_TOP_N} ranked findings go here.]\n",
        "Write the letter now, under its fixed headings.",
    ])
    return _stage("letter", render_template(tpl, letter_values), user)


def build_render_stages(ctx: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Stage prompts for the tier: one harness prompt, or triage/suggest(/letter) on endpoints."""
    if ctx["tier"] == "agent":
        return [_stage("harness", render_template(ctx["tpl"], ctx["values"]), harness_directive(ctx))]
    if ctx["tier"] == "minimal" and ctx["scope_label"] == "whole chapter":
        return []
    stages = [_triage_stage(ctx)]
    if ctx["tpl"].output != "letter":
        stages.append(_suggest_stage(ctx))
    if "letter" in ctx["tpl"].output:
        stages.append(_letter_stage(ctx))
    return stages


def _known_tics(values: Dict[str, str]) -> List[str]:
    return [line[2:] for line in (values.get("known_tics") or "").split("\n") if line.startswith("- ")]


def _rulings_preview(rel: str, profile: Dict[str, Any], decisions: bool) -> str:
    """The author's rulings as this tier's first prompt lists them."""
    agent = profile["tier"] == "agent"
    limit = plan_rulings.BLOCK_MAX_CHARS
    if not agent:
        limit = min(limit, endpoint_history_chars(get_active_context_window(storage.get_settings())))
    return plan_rulings.rulings_note(rel, limit, harness_private_text(agent and is_endpoint_configured()), decisions)


def _ahead_preview(rel: str, profile: Dict[str, Any]) -> str:
    """The plans for later chapters as this tier's first prompt lists them."""
    agent = profile["tier"] == "agent"
    limit = plans_ahead.BLOCK_MAX_CHARS
    if not agent:
        limit = min(limit, endpoint_history_chars(get_active_context_window(storage.get_settings())))
    return plans_ahead.ahead_note(rel, limit, harness_private_text(agent and is_endpoint_configured()))


def _settled_preview(rel: str, text: str, under_review: str, scope_label: str, profile: Dict[str, Any]) -> str:
    """The settled findings as this tier's first prompt lists them."""
    agent = profile["tier"] == "agent"
    limit = review_history.SETTLED_MAX_CHARS if agent else endpoint_history_chars(get_active_context_window(storage.get_settings()))
    return review_history.settled_block(
        review_history.load_settled(rel), text, limit,
        under_review=None if scope_label == "whole chapter" else under_review,
        is_private=harness_private_text(agent and is_endpoint_configured()),
    )


def _render_context(payload: RenderRequest) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    settings = storage.get_settings()
    tpl = _load_template(payload.template_id)
    rel, text = resolve_target(payload.target_file)
    under_review, scope_label = scoped_text(text, payload.scope)
    profile = review_capabilities(settings, rel, _harness_choice(settings, payload.harness), target_text=under_review)
    values = build_template_values(tpl, rel, payload.author_focus, storage.workspace_dir, values_budget(profile),
                                   settings=settings, target_text=under_review, tier=profile["tier"])
    metrics = compute_metrics(under_review, target_words=values["target_words"] if scope_label == "whole chapter" else "",
                              hedge_words=tpl.hedge_words, known_tics=_known_tics(values))
    roles = classify_workspace_folders(storage.workspace_dir, set(settings.get("ignored_ref_files") or []))
    defaults = tpl.defaults
    is_private = fail_closed(harness_private_text(profile["tier"] == "agent" and is_endpoint_configured()))
    ctx = {
        "tpl": tpl, "values": public_values(values, is_private), "settings": settings, "tier": profile["tier"],
        "text": redact_private_paragraphs(under_review, is_private, text),
        "scope_label": scope_label, "focus_sections": payload.focus_sections,
        "show": payload.show or defaults["show"], "min_severity": payload.min_severity or defaults["min_severity"],
        "facts": public_facts(metrics_facts(metrics, repetition=tpl.counts_repetition), is_private, under_review),
        "roles_summary": folder_roles_summary(roles),
        "scope_note": scope_note(tpl, payload.focus_sections, active_out_of_scope(tpl, payload.author_focus)),
        "rulings": _rulings_preview(rel, profile, tpl.reads_decisions),
        "ahead": _ahead_preview(rel, profile) if tpl.reads_ahead else "",
        "settled": _settled_preview(rel, text, under_review, scope_label, profile),
    }
    return ctx, profile


# ---------------------------------------------------------------------------
# Templates and capabilities
# ---------------------------------------------------------------------------

@router.get("/templates")
def list_review_templates(file: Optional[str] = None, harness: Optional[str] = None):
    settings = storage.get_settings()
    profile = _profile(settings, file, harness)
    rel = _clean_rel(file) if file else None
    templates = load_templates(app_reviews_dir(), storage.workspace_dir)
    return {"templates": [template_item(t, profile, rel) for t in templates], "tier": profile["tier"]}


@router.post("/templates/render")
def render_review_template(payload: RenderRequest):
    ctx, profile = _render_context(payload)
    availability = template_availability(ctx["tpl"], profile)
    notes = list(profile["notes"])
    if availability.get("reason"):
        notes.append(availability["reason"])
    notes += [n for n in availability.get("notes", []) if n not in notes]
    stages = build_render_stages(ctx)
    if not stages:
        notes.append("No chapter prompt on this tier; choose a selection or scene scope to preview.")
    return {"tier": profile["tier"], "notes": notes, "stages": stages}


@router.get("/scenes")
def get_review_scenes(file: Optional[str] = None):
    """The scenes `scope.scene_indexes` refers to (0-based), for the scope row's scene picker."""
    _rel, text = resolve_target(file)
    return {"scenes": review_scenes(text)}


@router.get("/capabilities")
def get_review_capabilities(file: Optional[str] = None, harness: Optional[str] = None):
    return _profile(storage.get_settings(), file, harness)


# ---------------------------------------------------------------------------
# Runs
# ---------------------------------------------------------------------------

def _run_call(fn, *args):
    """Call a review_runs function, mapping its errors to HTTP status codes."""
    try:
        return fn(*args)
    except review_runs.RunNotFound:
        raise HTTPException(status_code=404, detail="Review run or issue not found.")
    except review_runs.RunBusy:
        raise HTTPException(status_code=409, detail="This review is still running. Stop it before deleting.")
    except ValueError as exc:
        if "Access denied" in str(exc):
            raise HTTPException(status_code=403, detail="Access denied.")
        raise HTTPException(status_code=400, detail=str(exc) or "Invalid request.")
    except OSError:
        raise HTTPException(status_code=500, detail="Review run storage could not be updated.")


@router.get("/runs")
def list_review_runs():
    return {"runs": _run_call(review_runs.list_runs)}


@router.get("/runs/{run_id}")
def get_review_run(run_id: str):
    run = _run_call(review_runs.get_run, run_id)
    return {**run, "issues": _run_call(with_current_risks, run_id, run["issues"])}


@router.patch("/runs/{run_id}/issues/{issue_id}")
def patch_review_issue(run_id: str, issue_id: str, payload: IssuePatch):
    patch = payload.model_dump(exclude_unset=True)
    if not patch:
        raise HTTPException(status_code=400, detail="Nothing to update.")
    return _run_call(review_runs.update_issue, run_id, issue_id, patch,
                     lambda before, after: relabel(run_id, before, after, "risk_override" in patch))


def _find_run_issue(run_id: str, issue_id: str) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    detail = _run_call(review_runs.get_run, run_id)
    issue = next((i for i in detail["issues"] + detail["held"] if i.get("id") == issue_id), None)
    if issue is None:
        raise HTTPException(status_code=404, detail="Review run or issue not found.")
    return detail["run"], issue


@router.post("/runs/{run_id}/issues/{issue_id}/recount")
def recount_review_issue(run_id: str, issue_id: str):
    """Recount one finding Margin counted, in its chapter's saved text, and store the result.

    Still flagged: the issue gets the fresh count and occurrences (kept ones stay kept). Not
    flagged: `flagged: false` with the new count; the client resolves the issue.
    """
    meta, issue = _find_run_issue(run_id, issue_id)
    if not review_recount.is_recountable(issue):
        raise HTTPException(status_code=400, detail="Only findings Margin counted can be recounted.")
    _rel, text = resolve_target(issue.get("chapter"))
    workspace = storage.workspace_dir.resolve()
    tpl = get_template(meta.get("template_id"), app_reviews_dir(), workspace) if meta.get("template_id") else None
    result = review_recount.recount_issue(
        issue, text, hedge_words=tpl.hedge_words if tpl else (), known_tics=load_known_tics(workspace),
    )
    stored = _run_call(review_runs.update_issue, run_id, issue_id, result.fields) if result.fields else issue
    return {
        "issue": stored, "flagged": result.flagged, "count": result.count,
        "previous_count": result.previous_count, "threshold": result.threshold, "note": result.note,
    }


@router.delete("/runs/{run_id}")
def delete_review_run(run_id: str):
    _run_call(review_runs.delete_run, run_id)
    return {"deleted": True}


@router.get("/runs/{run_id}/telemetry")
def get_review_run_telemetry(run_id: str):
    return _run_call(review_runs.get_telemetry, run_id)


# POST /runs/{run_id}/held/{issue_id}/promote and /runs/{run_id}/continue stream model calls,
# so they live with the review pipeline in api/routers/review.py.
