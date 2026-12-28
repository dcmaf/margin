"""Phase 3a review runs: setup, findings and the harness session file (design 8.3, 9, 10).

Helpers shared by the review router's endpoint and harness pipelines. Everything here is
either pure or takes the workspace folder as an argument, so the router decides which
workspace a run touches.
"""
from __future__ import annotations

import json
import os
import re
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from api.services import plan_rulings, plans_ahead, review_history, review_runs
from api.services.atomic_replace import replace_file
from api.services.prose_metrics import ProseMetrics, anchor_context, compute_metrics, metrics_facts, metrics_to_findings
from api.services.review_scenes import pick_scenes
from api.services.review_capabilities import review_capabilities, template_availability, values_budget
from api.services.review_service import (
    CHARS_PER_TOKEN,
    NumberedChapter,
    ReviewRequest,
    TriageFinding,
    derive_prefix_suffix,
    harness_issue_alternatives,
)
from api.services.review_templates import (
    ReviewTemplate,
    active_out_of_scope,
    app_reviews_dir,
    build_template_values,
    craft_bullets,
    get_template,
    is_out_of_scope,
    parse_template,
    render_template,
    template_hash,
)

# Margin finds about twice the Show count and holds the rest (design 9.2)
FIND_FACTOR = 2
# Default word limit of a harness letter (margin_record_review_summary, design 10.3)
SUMMARY_WORD_LIMIT = 1500
DEFAULT_GOAL = "Review the text against the criteria."
# Share of an endpoint's window the settled findings may use in a triage call
ENDPOINT_HISTORY_SHARE = 0.06
# Why a finding is held without being ranked (`held_reason`, and its count in the funnel)
HELD_OUT_OF_SCOPE = "out_of_scope"
HELD_SETTLED = "settled"
HELD_AGAINST_RULING = "against_ruling"
SESSIONS_REL = ("outputs", "cache", "review_sessions")

_FREEFORM_FALLBACK = """---
id: freeform
name: Freeform
description: Your own request, exactly as you write it in the focus box.
applies_to: any
output: issues
sections:
  - { key: findings, label: Findings, to: issues, kind: span, weight: 1 }
---
{{author_focus}}
"""


class RunSetupError(ValueError):
    """A review request that can't start; `status` is the HTTP status to answer with."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


@dataclass
class RunContext:
    """Everything one review run decides before its first model call."""
    run_id: str
    tpl: ReviewTemplate
    target: str
    full_text: str
    text: str                       # the text under review (the whole chapter, a selection or scenes)
    scope: Dict[str, Any]
    scope_label: str
    focus_sections: List[str]
    show: int
    min_severity: str
    depth: str
    author_focus: str
    goal: str                       # what triage/compose see as AUTHOR_GOAL
    request_text: str               # the rendered template, or the author's prompt override
    profile: Dict[str, Any]
    tier: str
    notes: List[str]
    values: Dict[str, str]
    metrics: ProseMetrics
    facts: str
    harness: Optional[str] = None
    prompt_override: str = ""
    scope_offset: Optional[int] = None   # where a selection starts in the chapter, when known
    scene_bounds: List[Dict[str, Any]] = field(default_factory=list)
    out_of_scope: List[str] = field(default_factory=list)   # topics this run leaves to other review types
    settled: List[review_history.SettledIssue] = field(default_factory=list)   # from earlier runs on the target

    @property
    def found_cap(self) -> int:
        return self.show * FIND_FACTOR

    @property
    def template_ref(self) -> Dict[str, Any]:
        return {"id": self.tpl.id, "source": self.tpl.source, "hash": template_hash(self.tpl)}

    @property
    def is_letter(self) -> bool:
        return "letter" in self.tpl.output

    @property
    def writes_suggestions(self) -> bool:
        """Full depth on an issues template: presented findings get a written suggestion."""
        return self.depth == "full" and self.tpl.output != "letter" and self.tier != "minimal"


# ---------------------------------------------------------------------------
# Setup
# ---------------------------------------------------------------------------

def resolve_template(template_id: Optional[str], workspace_dir: Path) -> ReviewTemplate:
    """The requested template, or the built-in Freeform one (today's behaviour) when none is given."""
    tid = (template_id or "").strip() or "freeform"
    tpl = get_template(tid, app_reviews_dir(), workspace_dir)
    if tpl is not None:
        return tpl
    if template_id and tid != "freeform":
        raise RunSetupError("Review template not found.", status=404)
    return parse_template(_FREEFORM_FALLBACK, "freeform.md", "app")


def resolve_show(payload: ReviewRequest, tpl: ReviewTemplate) -> int:
    """`show`, else `max_issues` when the client set it (its old name), else the template default."""
    if payload.show:
        return min(max(int(payload.show), 1), 50)
    if "max_issues" in payload.model_fields_set:
        return min(max(int(payload.max_issues), 1), 50)
    return int(tpl.defaults["show"])


def choose_run_id(session_id: Optional[str]) -> str:
    """The client's session id when it can name a new run (so logs, stop and telemetry all use
    one id), else a fresh one."""
    sid = (session_id or "").strip()
    if sid and review_runs.RUN_ID_RE.match(sid):
        try:
            if not (review_runs.run_dir(sid) / "run.json").exists():
                return sid
        except ValueError:
            pass
    return f"rev_{uuid.uuid4().hex[:12]}"


def _known_tics(values: Dict[str, str]) -> List[str]:
    return [line[2:] for line in (values.get("known_tics") or "").split("\n") if line.startswith("- ")]


def _goal(payload: ReviewRequest, tpl: ReviewTemplate, author_focus: str) -> str:
    if payload.prompt_override and payload.prompt_override.strip():
        return payload.prompt_override.strip()
    if tpl.id == "freeform":
        return author_focus or payload.message
    return author_focus or DEFAULT_GOAL


def scope_offsets(full_text: str, scope: Any, under_review: str) -> Tuple[Optional[int], List[Dict[str, Any]]]:
    """(selection start in the chapter, scene bounds) so anchors stay valid against the chapter."""
    if getattr(scope, "kind", "chapter") == "selection":
        idx = full_text.find(under_review)
        return (idx if idx >= 0 else None), []
    if getattr(scope, "kind", "chapter") == "scenes":
        return None, pick_scenes(full_text, getattr(scope, "scene_indexes", []) or [])
    return 0, []


def build_run_context(
    payload: ReviewRequest, *, settings: Dict[str, Any], workspace_dir: Path, target: str, full_text: str,
    under_review: str, scope_label: str, harness: Optional[str], run_id: str,
) -> RunContext:
    """Template, capability profile, template values and mechanical metrics for one run."""
    tpl = resolve_template(payload.template_id, workspace_dir)
    profile = review_capabilities(settings, target, harness, target_text=under_review)
    tier = profile["tier"]
    author_focus = (payload.author_focus if payload.author_focus is not None else payload.message or "").strip()
    values = build_template_values(tpl, target, author_focus, workspace_dir, values_budget(profile),
                                   settings=settings, target_text=under_review, tier=tier)
    whole = payload.scope.kind == "chapter"
    metrics = compute_metrics(under_review, target_words=values.get("target_words", "") if whole else "",
                              hedge_words=tpl.hedge_words, known_tics=_known_tics(values))
    offset, scenes = scope_offsets(full_text, payload.scope, under_review)
    notes = _run_notes(tpl, profile, scope_label)
    request_text = (payload.prompt_override or "").strip() or render_template(tpl, values).strip()
    return RunContext(
        run_id=run_id, tpl=tpl, target=target, full_text=full_text, text=under_review,
        scope=payload.scope.model_dump(), scope_label=scope_label,
        focus_sections=list(payload.focus_sections or []), show=resolve_show(payload, tpl),
        min_severity=payload.min_severity or tpl.defaults["min_severity"],
        depth=payload.depth or tpl.defaults["depth"], author_focus=author_focus,
        goal=_goal(payload, tpl, author_focus), request_text=request_text or payload.message,
        profile=profile, tier=tier, notes=notes, values=values, metrics=metrics, facts=metrics_facts(metrics, repetition=tpl.counts_repetition),
        harness=harness, prompt_override=(payload.prompt_override or "").strip(),
        scope_offset=offset, scene_bounds=scenes,
        # "Edit for this run" replaces the request, so the template's limits no longer describe it
        out_of_scope=[] if (payload.prompt_override or "").strip() else active_out_of_scope(tpl, author_focus),
        settled=review_history.load_settled(target, exclude_run=run_id),
    )


def _run_notes(tpl: ReviewTemplate, profile: Dict[str, Any], scope_label: str) -> List[str]:
    notes = list(profile.get("notes") or [])
    availability = template_availability(tpl, profile)
    if availability.get("reason") and availability["reason"] not in notes:
        notes.append(availability["reason"])
    notes += [n for n in availability.get("notes", []) if n not in notes]
    if scope_label != "whole chapter":
        notes.append(f"Reviewed {scope_label} only.")
    return notes


def run_meta(ctx: RunContext) -> Dict[str, Any]:
    """RunMeta for create_run (contract)."""
    return {
        "run_id": ctx.run_id, "template_id": ctx.tpl.id, "template_name": ctx.tpl.name,
        "template_source": ctx.tpl.source, "template_hash": template_hash(ctx.tpl), "target": ctx.target,
        "scope": ctx.scope, "author_focus": ctx.author_focus, "show": ctx.show,
        "min_severity": ctx.min_severity, "depth": ctx.depth, "tier": ctx.tier, "notes": ctx.notes,
        "harness": ctx.harness, "harness_session_id": None, "status": "running",
        # The author's "Edit for this run" prompt (replaces the rendered template body) and the sections
        # they ticked: Promote and Continue rebuild the context from these.
        "prompt_override": ctx.prompt_override or "", "focus_sections": list(ctx.focus_sections or []),
    }


# ---------------------------------------------------------------------------
# Criteria and sections
# ---------------------------------------------------------------------------

def _issue_sections(tpl: ReviewTemplate, focus: Sequence[str]) -> List[Dict[str, Any]]:
    chosen = set(focus or ())
    return [s for s in tpl.sections if s["to"] == "issues" and (not chosen or s["key"] in chosen)]


def criteria_lines(tpl: ReviewTemplate, focus: Sequence[str], craft_text: str = "") -> List[str]:
    """Triage criteria for the checked sections, each tagged with its section key."""
    chosen = set(focus or ())
    lines = [f"[{c['section']}] {c['text']}" if c["section"] else c["text"]
             for c in tpl.criteria if not chosen or not c["section"] or c["section"] in chosen]
    keys = {s["key"] for s in tpl.sections}
    if craft_text and (not chosen or "craft" in chosen):
        tag = "[craft] " if "craft" in keys else ""
        lines += [f"{tag}{b}" for b in craft_bullets(craft_text)]
    return lines


def scope_note(tpl: ReviewTemplate, focus: Sequence[str], out_of_scope: Sequence[str]) -> str:
    """What this review type covers and leaves alone, for the prompt; "" when it sets no limits."""
    if not out_of_scope:
        return ""
    covers = ", ".join(s["label"] for s in _issue_sections(tpl, focus))
    return (
        f"REVIEW SCOPE: this is the {tpl.name} review. It covers only: {covers or tpl.name}.\n"
        f"OUT OF SCOPE: {', '.join(out_of_scope)}. Other review types cover these. Do not record findings about "
        "them, do not relabel them to fit, and leave them out of any letter."
    )


def settled_note(ctx: RunContext, max_chars: int = review_history.SETTLED_MAX_CHARS,
                 is_private: Optional[Callable[[str], bool]] = None) -> str:
    """The prompt list of what the author already settled in this text."""
    part = None if ctx.scope.get("kind", "chapter") == "chapter" else ctx.text
    return review_history.settled_block(ctx.settled, ctx.full_text, max_chars, under_review=part, is_private=is_private)


def rulings_note(ctx: RunContext, max_chars: int = plan_rulings.BLOCK_MAX_CHARS,
                 is_private: Optional[Callable[[str], bool]] = None) -> str:
    """The prompt list of what the author decided for this chapter in its plan."""
    return plan_rulings.rulings_note(ctx.target, max_chars, is_private, ctx.tpl.reads_decisions)


def ahead_note(ctx: RunContext, max_chars: int = plans_ahead.BLOCK_MAX_CHARS,
               is_private: Optional[Callable[[str], bool]] = None) -> str:
    """What later chapters are planned to do, for a review type that reads ahead."""
    return plans_ahead.ahead_note(ctx.target, max_chars, is_private) if ctx.tpl.reads_ahead else ""


def unfit_rulings(ctx: RunContext, max_chars: int = plan_rulings.BLOCK_MAX_CHARS,
                  is_private: Optional[Callable[[str], bool]] = None) -> List[str]:
    """The run note about rulings that `rulings_note` had no room for, if any."""
    return plan_rulings.unfit_note(ctx.target, min(max_chars, plan_rulings.BLOCK_MAX_CHARS), is_private,
                                   ctx.tpl.reads_decisions)


def harness_private_text(endpoint_active: bool) -> Optional[Callable[[str], bool]]:
    """The check for text a harness must not see. With an endpoint configured the harness works from
    sanitized documents, so quotes with explicit terms stay out of its prompt."""
    if not endpoint_active:
        return None
    import margin_mcp_server as mcp
    return mcp.has_explicit_terms


def endpoint_history_chars(window_tokens: int) -> int:
    """Room for settled findings in an endpoint call: a small share of its window."""
    return min(review_history.SETTLED_MAX_CHARS, int(window_tokens * CHARS_PER_TOKEN * ENDPOINT_HISTORY_SHARE))


def review_limits(ctx: RunContext, max_chars: int = review_history.SETTLED_MAX_CHARS) -> str:
    """Scope, rulings, later plans and settled findings as one block, for prompts that run on the author's endpoint."""
    parts = [scope_note(ctx.tpl, ctx.focus_sections, ctx.out_of_scope),
             rulings_note(ctx, min(max_chars, plan_rulings.BLOCK_MAX_CHARS)),
             ahead_note(ctx, min(max_chars, plans_ahead.BLOCK_MAX_CHARS)), settled_note(ctx, max_chars)]
    return "\n\n".join(p for p in parts if p)


def _set_aside_reason(issue: Dict[str, Any], ctx: RunContext) -> str:
    if plan_rulings.is_against_ruling(issue.get("category")):
        return HELD_AGAINST_RULING
    if issue.get("origin") != "mechanical" and is_out_of_scope(issue.get("category") or "", ctx.tpl, ctx.out_of_scope):
        return HELD_OUT_OF_SCOPE
    return HELD_SETTLED if review_history.is_repeat(issue, ctx.settled, ctx.tpl.id) else ""


def split_set_aside(findings: Sequence[Dict[str, Any]], ctx: RunContext) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """(findings to rank, findings to hold): prompts ask the model to leave these out, and this
    catches the ones it reports anyway. They are held, not dropped, so the author can still promote one."""
    keep, aside = [], []
    for issue in findings:
        reason = _set_aside_reason(issue, ctx)
        if reason:
            aside.append(dict(issue, held_reason=reason, placement="held"))
        else:
            keep.append(issue)
    return keep, aside


def set_aside_note(funnel: Dict[str, Any]) -> str:
    """A run note saying what was set aside, or ""."""
    parts = []
    if funnel.get(HELD_SETTLED):
        parts.append(f"{funnel[HELD_SETTLED]} already settled in an earlier review")
    if funnel.get(HELD_OUT_OF_SCOPE):
        parts.append(f"{funnel[HELD_OUT_OF_SCOPE]} outside this review type")
    if funnel.get(HELD_AGAINST_RULING):
        parts.append(f"{funnel[HELD_AGAINST_RULING]} against one of your rulings")
    listed = " and ".join([", ".join(parts[:-1]), parts[-1]] if len(parts) > 1 else parts)
    return f"Findings set aside in the held list: {listed}." if parts else ""


def section_for(category: str, tpl: ReviewTemplate, focus: Sequence[str] = ()) -> str:
    """The template section a triage or harness category belongs to (rank weights use it)."""
    model = [s for s in _issue_sections(tpl, focus) if not s["mechanical"]] or _issue_sections(tpl, ())
    keys = [s["key"] for s in model]
    cat = re.sub(r"[\s\-]+", "_", (category or "").strip().lower())
    for candidate in (cat, f"{cat}s", cat.rstrip("s")):
        if candidate in keys:
            return candidate
    return keys[0] if keys else (cat or "general")


def _section_kind(section: str, tpl: ReviewTemplate) -> str:
    kind = next((s["kind"] for s in tpl.sections if s["key"] == section), "span")
    return "passage" if kind in ("passage", "chapter") else "span"


def mechanical_findings(ctx: RunContext) -> List[Dict[str, Any]]:
    """Mechanical checks as findings, for the template's sections only (and the checked ones)."""
    keys = {s["key"] for s in ctx.tpl.sections}
    chosen = set(ctx.focus_sections or ())
    found = metrics_to_findings(ctx.metrics, ctx.target, ctx.text)
    return [f for f in found if f.get("section") in keys and (not chosen or f.get("section") in chosen)]


# ---------------------------------------------------------------------------
# Findings
# ---------------------------------------------------------------------------

def _anchor(file: str, prefix: str, quote: str, suffix: str, offset: Optional[int] = None) -> Dict[str, Any]:
    anchor = {"file": file, "prefix": prefix, "exact_quote": quote, "suffix": suffix, "role": "primary"}
    if offset is not None:
        anchor["offset"] = offset
    return anchor


def _title(note: str, fallback: str) -> str:
    text = re.sub(r"\s+", " ", note or "").strip().rstrip(".")
    if not text:
        return fallback.replace("_", " ").capitalize()
    text = text[0].upper() + text[1:]
    return text if len(text) <= 70 else text[:69].rstrip() + "…"


def _sentence_evidence(chapter: NumberedChapter, spans: Sequence[Tuple[int, int]]) -> List[Dict[str, Any]]:
    """Evidence anchors for the whole sentences a triage note points to ("(see S40)")."""
    out = []
    for start, end in spans:
        prefix, suffix = anchor_context(chapter.text, start, end)
        anchor = _anchor(chapter.path, prefix, chapter.text[start:end], suffix, start)
        anchor["role"] = "evidence"
        out.append(anchor)
    return out


def triage_issue(f: TriageFinding, chapter: NumberedChapter, tpl: ReviewTemplate, focus: Sequence[str]) -> Dict[str, Any]:
    """A triage line as an Issue (finding only: no replacement yet)."""
    section = section_for(f.category, tpl, focus)
    prefix, suffix = derive_prefix_suffix(chapter, f.start, f.end)
    anchor = _anchor(chapter.path, prefix, f.quote, suffix, f.start)
    return {
        "id": f"tri_{f.ref}", "kind": _section_kind(section, tpl), "title": _title(f.note, f.category),
        "category": f.category, "section": section, "severity": f.severity, "diagnosis": f.note,
        "anchors": [anchor] + _sentence_evidence(chapter, f.evidence), "status": "pending", "origin": "review",
        "new_from_thread": None,
        "chapter": chapter.path, "prefix": prefix, "exact_quote": f.quote, "suffix": suffix,
    }


def merge_composed(issue: Dict[str, Any], built: Dict[str, Any]) -> Dict[str, Any]:
    """A ranked issue with its written suggestion (the span the revision changed)."""
    out = dict(issue)
    # Keep the finding's original anchor quote: Continue dedupes on it after the span is rewritten
    if not out.get("source_quote"):
        first = (out.get("anchors") or [{}])[0]
        out["source_quote"] = first.get("exact_quote") or out.get("exact_quote") or ""
    # The rewrite replaces the primary span only; the other places the finding cites stay listed
    others = [a for a in (out.get("anchors") or [])[1:] if isinstance(a, dict) and a.get("role") == "evidence"]
    out["anchors"] = [_anchor(built["chapter"], built["prefix"], built["exact_quote"], built["suffix"])] + others
    for key in ("prefix", "exact_quote", "suffix", "suggested_replacement"):
        out[key] = built[key]
    if built.get("diagnosis"):
        out["diagnosis"] = built["diagnosis"]
    if built.get("alternatives"):
        out["alternatives"] = built["alternatives"]
    return out


def has_suggestion(issue: Dict[str, Any]) -> bool:
    """New wording, a cut, or what has to be discussed first."""
    return issue.get("suggestion_action") in ("cut", "discuss") or bool(str(issue.get("suggested_replacement") or "").strip())


def is_composable(issue: Dict[str, Any]) -> bool:
    return issue.get("kind") in ("span", "passage") and not has_suggestion(issue)


# ---------------------------------------------------------------------------
# Anchors against the whole chapter (selection / scene scope)
# ---------------------------------------------------------------------------

def _locate_in(full_text: str, anchor: Dict[str, Any]) -> Optional[int]:
    quote = anchor.get("exact_quote") or ""
    if not quote:
        return None
    for before, after in ((anchor.get("prefix") or "", anchor.get("suffix") or ""), (anchor.get("prefix") or "", ""), ("", "")):
        hit = full_text.find(before + quote + after)
        if hit >= 0 and (before or after or full_text.find(quote, hit + 1) < 0):
            return hit + len(before)
    return None


def _scene_for(line: int, scenes: Sequence[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    for s in scenes:
        if s["start_line"] <= line <= s["end_line"]:
            return {"index": s["index"], "heading": s["heading"], "start_line": s["start_line"], "end_line": s["end_line"]}
    return None


def chapter_anchors(issue: Dict[str, Any], ctx: RunContext) -> Dict[str, Any]:
    """Anchors whose `offset` is a position in the whole chapter (or absent), plus the scene
    each anchor sits in for scene-scoped runs. Prefix/quote/suffix never change."""
    if ctx.scope.get("kind", "chapter") == "chapter":
        return issue
    out = dict(issue)
    anchors = []
    for anchor in issue.get("anchors") or []:
        a = dict(anchor)
        if a.get("file") and a.get("file") != issue.get("chapter"):
            anchors.append(a)  # evidence in another file: its offset is already a position there
            continue
        a.pop("offset", None)
        pos = _locate_in(ctx.full_text, a)
        if pos is not None:
            a["offset"] = pos
            scene = _scene_for(ctx.full_text.count("\n", 0, pos) + 1, ctx.scene_bounds)
            if scene:
                a["scene"] = scene
        anchors.append(a)
    out["anchors"] = anchors
    return out


def finalize_issue(issue: Dict[str, Any], ctx: RunContext, placement: str) -> Dict[str, Any]:
    """Contract-shaped Issue for the stream and run storage."""
    return review_runs.normalize_issue(chapter_anchors(issue, ctx), ctx.run_id, placement)


# ---------------------------------------------------------------------------
# Harness findings
# ---------------------------------------------------------------------------

_REDACTION_MARKER = re.compile(
    r"(\[(?:INTIMATE SCENE|MCP_REDACTED|REDACTED|PRIVATE MOMENT|BODY COMPARISON|BODY INSECURITY|CONDESCENDING APPRAISAL)|"
    r"\[Persisted directly to local session issues file)",
    re.IGNORECASE,
)
_HARNESS_SEVERITY = {"nitpick": "minor", "minor": "minor", "major": "major", "critical": "critical"}


MAX_EVIDENCE = 3
MAX_EVIDENCE_QUOTE = 600


def _find_quote(text: str, quote: str) -> Optional[Tuple[int, int]]:
    """Where `quote` is in `text`: exactly, or with any run of whitespace matching any other."""
    pos = text.find(quote)
    if pos >= 0:
        return pos, pos + len(quote)
    pattern = r"\s+".join(re.escape(part) for part in quote.split())
    m = re.search(pattern, text) if pattern else None
    return (m.start(), m.end()) if m else None


def _evidence_items(raw: Any) -> List[Dict[str, str]]:
    """`evidence` as the bridge or a model gave it: one quote, a list of quotes, or {file, exact_quote}."""
    items = raw if isinstance(raw, list) else [raw] if raw else []
    out = []
    for item in items:
        if isinstance(item, str):
            item = {"exact_quote": item}
        if not isinstance(item, dict):
            continue
        quote = str(item.get("exact_quote") or item.get("quote") or "").strip()
        if quote and len(quote) <= MAX_EVIDENCE_QUOTE and not _REDACTION_MARKER.search(quote):
            out.append({"file": str(item.get("file") or item.get("chapter") or "").strip(), "exact_quote": quote})
    return out[:MAX_EVIDENCE]


def _cited_passages(raw: Dict[str, Any]) -> List[Any]:
    """A finding's `evidence`, then its `source_ref` (a line from a character sheet or note)."""
    cited = _evidence_items(raw.get("evidence"))
    ref = raw.get("source_ref")
    if isinstance(ref, dict) and ref.get("file") and ref.get("excerpt"):
        cited.append({"file": str(ref["file"]), "exact_quote": str(ref["excerpt"])})
    return cited


def evidence_anchors(
    raw: Any, chapter: str, resolve: Callable[[str], Optional[Tuple[str, str]]], primary_quote: str = "",
) -> List[Dict[str, Any]]:
    """Anchors (role `evidence`) for the other passages a finding cites, such as the line a
    continuity error contradicts. Each quote must be verbatim in its file (default: the chapter);
    ones that are not, or that repeat the primary quote, are dropped."""
    out: List[Dict[str, Any]] = []
    for item in _evidence_items(raw):
        resolved = resolve(item["file"] or chapter)
        if not resolved:
            continue
        rel, text = resolved[0], resolved[1].replace("\r\n", "\n").replace("\r", "\n")
        span = _find_quote(text, item["exact_quote"])
        if span is None or (rel == chapter and text[span[0]:span[1]] == primary_quote):
            continue
        prefix, suffix = anchor_context(text, span[0], span[1])
        anchor = _anchor(rel, prefix, text[span[0]:span[1]], suffix, span[0])
        anchor["role"] = "evidence"
        if all((a["file"], a["offset"]) != (rel, span[0]) for a in out):
            out.append(anchor)
    return out


def _anchor_context(iss: Dict[str, Any], raw: str, quote: str) -> None:
    if raw and (not iss.get("prefix") or not iss.get("suffix")):
        pos = raw.find(quote)
        if pos != -1:
            iss["prefix"] = raw[max(0, pos - 25): pos]
            iss["suffix"] = raw[pos + len(quote): pos + len(quote) + 25]


def harness_issues(
    raw_issues: Sequence[Any], default_file: str, resolve: Callable[[str], Optional[Tuple[str, str]]],
    tpl: ReviewTemplate, focus: Sequence[str] = (), limit: Optional[int] = None,
) -> List[Dict[str, Any]]:
    """Recorded/stdout harness issues, anchored and deduplicated, as Issue findings."""
    out: List[Dict[str, Any]] = []
    seen = set()
    for raw in raw_issues:
        if not isinstance(raw, dict):
            continue
        iss = dict(raw)
        quote = str(iss.get("exact_quote") or iss.get("target_quote") or "").strip()
        replacement = str(iss.get("suggested_replacement") or "").strip()
        if not quote or _REDACTION_MARKER.search(quote) or _REDACTION_MARKER.search(replacement):
            continue
        resolved = resolve(iss.get("chapter") or default_file)
        chapter = resolved[0] if resolved else default_file
        if (chapter, quote) in seen:
            continue
        seen.add((chapter, quote))
        iss.update({"chapter": chapter, "exact_quote": quote})
        _anchor_context(iss, resolved[1] if resolved else "", quote)
        issue = _harness_issue(iss, len(out) + 1, tpl, focus)
        issue["anchors"] += evidence_anchors(_cited_passages(raw), chapter, resolve, quote)
        issue.pop("evidence", None)
        out.append(issue)
        if limit is not None and len(out) >= limit:
            break
    return out


def _harness_issue(iss: Dict[str, Any], n: int, tpl: ReviewTemplate, focus: Sequence[str]) -> Dict[str, Any]:
    alternatives = harness_issue_alternatives(iss)
    if alternatives:
        iss["alternatives"] = alternatives
    else:
        iss.pop("alternatives", None)
    category = str(iss.get("category") or "general").lower()
    section = section_for(category, tpl, focus)
    iss.update({
        "id": f"issue_{n}", "category": category, "section": section,
        "severity": _HARNESS_SEVERITY.get(str(iss.get("severity") or "minor").lower(), "minor"),
        "kind": _section_kind(section, tpl), "origin": "review", "status": "pending",
        "title": iss.get("title") or _title(str(iss.get("diagnosis") or ""), category),
        "anchors": [_anchor(iss["chapter"], str(iss.get("prefix") or ""), iss["exact_quote"], str(iss.get("suffix") or ""))],
    })
    if not str(iss.get("suggested_replacement") or "").strip():
        iss.pop("suggested_replacement", None)
    return iss


# ---------------------------------------------------------------------------
# The harness session file (MCP bridge ↔ Margin)
# ---------------------------------------------------------------------------

def safe_session_id(session_id: str) -> str:
    return re.sub(r"[^\w\-.]", "_", str(session_id).strip()) or "latest"


def sessions_dir(workspace_dir: Path) -> Path:
    return Path(workspace_dir).joinpath(*SESSIONS_REL)


def session_issues_path(workspace_dir: Path, session_id: str) -> Path:
    return sessions_dir(workspace_dir) / f"{safe_session_id(session_id)}_issues.json"


def session_summary_path(workspace_dir: Path, session_id: str) -> Path:
    return sessions_dir(workspace_dir) / f"{safe_session_id(session_id)}_summary.md"


def init_review_session(workspace_dir: Path, session_id: str, *, cap: int, show: int,
                        summary_words: int = SUMMARY_WORD_LIMIT, keep_issues: bool = False,
                        review_limits: str = "") -> None:
    """Write the run's caps into its session file before the harness starts (design 9.5).

    The MCP tools read `cap` (found cap, about twice Show) and `summary_word_limit` from here
    and refuse beyond them. `review_limits` (scope and settled findings) goes into the bridge's own
    audit prompt, which runs on the author's endpoint and never sees the harness's. `keep_issues` keeps what a stopped run recorded (Continue).
    """
    folder = sessions_dir(workspace_dir)
    folder.mkdir(parents=True, exist_ok=True)
    path = session_issues_path(workspace_dir, session_id)
    issues: List[Any] = []
    if keep_issues:
        issues = read_session_file(workspace_dir, session_id).get("issues") or []
    else:
        session_summary_path(workspace_dir, session_id).unlink(missing_ok=True)
    (folder / "latest_issues.json").unlink(missing_ok=True)
    payload = {
        "session_id": session_id, "timestamp": time.time(), "issues": issues, "cap": int(cap),
        "show": int(show), "replacement_optional": True, "summary_word_limit": int(summary_words),
        "review_limits": review_limits,
    }
    _write_atomic_text(path, json.dumps(payload, indent=2))


def _write_atomic_text(path: Path, text: str) -> None:
    """Temp file, then replace: the MCP bridge may read the session file at any moment."""
    tmp = path.with_name(f"{path.name}.{uuid.uuid4().hex[:6]}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
        replace_file(tmp, path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


def read_session_file(workspace_dir: Path, session_id: str) -> Dict[str, Any]:
    path = session_issues_path(workspace_dir, session_id)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def session_issue_count(workspace_dir: Path, session_id: str) -> int:
    issues = read_session_file(workspace_dir, session_id).get("issues")
    return len(issues) if isinstance(issues, list) else 0


def read_session_issues(workspace_dir: Path, session_id: str, started: float) -> List[Dict[str, Any]]:
    """Issues the harness recorded for this session (or, failing that, in the latest file since it started)."""
    candidates = [session_issues_path(workspace_dir, session_id), sessions_dir(workspace_dir) / "latest_issues.json"]
    for path in candidates:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        fresh = data.get("session_id") == session_id or float(data.get("timestamp") or 0) >= started - 2.0
        items = data.get("issues")
        if fresh and isinstance(items, list) and items:
            return [i for i in items if isinstance(i, dict)]
    return []


def read_session_summary(workspace_dir: Path, session_id: str) -> Optional[str]:
    try:
        text = session_summary_path(workspace_dir, session_id).read_text(encoding="utf-8")
    except OSError:
        return None
    return text.strip() or None
