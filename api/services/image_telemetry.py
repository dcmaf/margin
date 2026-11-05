"""Telemetry payloads for Imagine: prompt drafting and image generation.

Shapes match the UI's TelemetryData. An Imagine run is a list of `stages`
in pipeline order — building the context, building the prompt, creating
the image — each with its own model / usage / duration_s, prompt fields
(for LLM calls), `details` (label → value chips) and `sections` (extra
tabs: {id, label, content}). Top-level fields hold the run's totals and a
summary; the UI shows a Summary tab plus one tab per stage.
"""
from __future__ import annotations

import json
import re
from typing import Any, Dict, Iterable, List, Optional, Tuple

from api.services.invocation_trace import InvocationTrace, REDACTED, redact_text, summarize_payload

#: Largest telemetry kept in an image-history entry (all stage/section text).
LOG_MAX_CHARS = 100000
#: Per-field cap on stage text the client sends back with a generation.
CLIENT_FIELD_MAX = 60000

_SECRET_KEY_RE = re.compile(r"(api[_-]?key|secret|password|token|authorization)", re.IGNORECASE)
_USAGE_KEYS = ("prompt_tokens", "completion_tokens", "total_tokens")
_PROMPT_FIELDS = ("system_prompt", "user_prompt", "raw_output")
#: Stages a draft may hand to a generation, in pipeline order.
DRAFT_STAGE_IDS = ("context", "prompt")


def llm_call(client: Any, label: str, system_prompt: str, user_prompt: str,
             raw_output: Optional[str], duration_s: float, error: Optional[str] = None) -> Dict[str, Any]:
    """One text-model call as captured right after it returns (or fails)."""
    usage = getattr(client, "last_usage", None)
    return {
        "label": label,
        "model": getattr(client, "last_model_used", None) or getattr(client, "model", None),
        "usage": usage if isinstance(usage, dict) and error is None else None,
        "duration_s": round(duration_s, 3),
        "system_prompt": system_prompt,
        "user_prompt": user_prompt,
        "raw_output": raw_output if error is None else f"<call failed: {error}>",
        "error": error,
    }


#: Longest text-model error kept (message plus response excerpt).
CALL_ERROR_CHARS = 1500


def call_error(client: Any, error: BaseException) -> str:
    """A failed text-model call in the endpoint's own words: exception type and
    message, plus the response body when there was one — credentials redacted."""
    text = f"{type(error).__name__}: {error}"
    resp = getattr(error, "response", None)
    body = getattr(resp, "text", None) if resp is not None else None
    if isinstance(body, str) and body.strip():
        text += f" — response: {' '.join(body.split())}"
    key = getattr(client, "api_key", None)
    if isinstance(key, str) and len(key) >= 6:
        text = text.replace(key, REDACTED)
    text = redact_text(text)
    return text if len(text) <= CALL_ERROR_CHARS else text[:CALL_ERROR_CHARS] + "…"


def _int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def sum_usage(usages: Iterable[Any]) -> Optional[Dict[str, int]]:
    found = [u for u in usages if isinstance(u, dict)]
    if not found:
        return None
    total = {k: sum(_int(u.get(k)) for u in found) for k in _USAGE_KEYS}
    if not total["total_tokens"]:
        total["total_tokens"] = total["prompt_tokens"] + total["completion_tokens"]
    return total


def _stage(stage_id: str, label: str, *, status: str, duration_s: float, call: Optional[Dict[str, Any]] = None,
           model: Optional[str] = None, details: Optional[Dict[str, Any]] = None,
           sections: Optional[List[Dict[str, str]]] = None, error: Optional[str] = None) -> Dict[str, Any]:
    stage: Dict[str, Any] = {
        "id": stage_id,
        "label": label,
        "status": status,
        "model": (call or {}).get("model") or model,
        "usage": (call or {}).get("usage"),
        "duration_s": round(duration_s, 3),
        "details": details or {},
        "sections": sections or [],
    }
    if call:
        stage.update({k: call.get(k) or "" for k in _PROMPT_FIELDS})
    if error:
        stage["error"] = error
    return stage


def _file_list(title: str, paths: List[str]) -> str:
    return f"{title}:\n" + ("\n".join(f"  {p}" for p in paths) if paths else "  (none)")


def context_stage(*, selection: Optional[Dict[str, Any]], matched: List[str], picked: List[str],
                  pinned: List[str], used: List[str], budget: int, duration_s: float) -> Dict[str, Any]:
    """Which reference files were gathered for the draft, and how."""
    considered = matched + picked + pinned
    left_out = [p for p in considered if p not in used]
    if selection is None:
        selection_state = "skipped"
    else:
        selection_state = "failed" if selection.get("error") else "ran"
    files = "\n\n".join([
        _file_list("Named in the scene or focus", matched),
        _file_list("Picked by the model", picked),
        _file_list("Pinned", pinned),
        _file_list("Sent with the draft", used),
        _file_list("Left out (over the context budget)", left_out),
    ])
    return _stage(
        "context", "Building the context", status="ok", duration_s=duration_s, call=selection,
        details={"Files used": len(used), "Named": len(matched), "Model-picked": len(picked),
                 "Pinned": len(pinned), "Left out": len(left_out), "Selection call": selection_state,
                 "Context budget": f"{budget} chars"},
        sections=[{"id": "files", "label": "Files", "content": files}],
    )


def prompt_stage(*, call: Optional[Dict[str, Any]], look: Optional[str], budget: Optional[int],
                 prompt: str = "", trimmed: bool = False, duration_s: float = 0.0,
                 error: Optional[str] = None) -> Dict[str, Any]:
    """The draft call that turns the scene and context into an image prompt."""
    details: Dict[str, Any] = {"Look": look or "None", "Prompt budget": f"{budget} chars" if budget else "none"}
    if prompt:
        details.update({"Prompt length": f"{len(prompt)} chars", "Trimmed to fit": "yes" if trimmed else "no"})
    sections = [{"id": "drafted", "label": "Drafted prompt", "content": prompt}] if prompt else []
    status = "error" if error else ("ok" if call else "skipped")
    return _stage("prompt", "Building the prompt", status=status, duration_s=duration_s, call=call,
                  details=details, sections=sections, error=error)


def _totals(stages: List[Dict[str, Any]]) -> Dict[str, Any]:
    models = [s.get("model") for s in stages if s.get("model")]
    return {
        "model": models[-1] if models else None,
        "usage": sum_usage(s.get("usage") for s in stages),
        "duration_s": round(sum(float(s.get("duration_s") or 0) for s in stages), 3),
    }


def draft_telemetry(stages: List[Dict[str, Any]], *, context_files: List[str]) -> Dict[str, Any]:
    """Prompt drafting: the context and prompt stages, plus totals."""
    failed = any(s.get("status") == "error" for s in stages)
    return {
        "kind": "image_prompt_draft",
        **_totals(stages),
        "details": {
            "Status": "error" if failed else "ok",
            "LLM calls": sum(1 for s in stages if "system_prompt" in s),
            "Context files": ", ".join(context_files) or "none",
        },
        "stages": stages,
    }


def safe_entry(entry: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Provider entry settings without credentials; large values summarized."""
    if not isinstance(entry, dict):
        return {}
    return {
        str(k): (REDACTED if _SECRET_KEY_RE.search(str(k)) else summarize_payload(v))
        for k, v in entry.items()
    }


def entry_secrets(entry: Optional[Dict[str, Any]]) -> List[str]:
    """Credential values in a provider entry, so a trace can redact them anywhere."""
    if not isinstance(entry, dict):
        return []
    return [v for k, v in entry.items() if isinstance(v, str) and _SECRET_KEY_RE.search(str(k))]


def _pretty(value: Any) -> str:
    return json.dumps(value, indent=2, ensure_ascii=False, default=str)


def image_stage(*, invocation: Dict[str, Any], final_prompt: str, trace: InvocationTrace, duration_s: float,
                model: Optional[str], result: Optional[Dict[str, Any]] = None,
                error: Optional[str] = None) -> Dict[str, Any]:
    """How the image provider was invoked: settings, prompt, HTTP calls and outcome."""
    outcome = {"status": "error", "error": error} if error else {"status": "ok", **(result or {})}
    calls = trace.as_dict()
    details = {
        "Provider": invocation.get("provider_id") or "default",
        "Type": invocation.get("provider_type") or "unknown",
        "Mode": invocation.get("mode"),
        "Look": invocation.get("look") or "None",
        "HTTP calls": len(calls["calls"]) + calls["omitted_calls"],
        "Status": outcome["status"],
        **({"Seed": outcome["seed"]} if outcome.get("seed") is not None else {}),
    }
    sections = [
        {"id": "final_prompt", "label": "Final prompt", "content": final_prompt},
        {"id": "invocation", "label": "Invocation", "content": _pretty(invocation)},
        {"id": "requests", "label": "HTTP requests", "content": _pretty(calls)},
        {"id": "result", "label": "Result", "content": _pretty(outcome)},
    ]
    return _stage("image", "Creating the image", status=outcome["status"], duration_s=duration_s,
                  model=model, details=details, sections=sections, error=error)


def _prompt_origin(draft_stages: List[Dict[str, Any]], prompt: str) -> str:
    drafted = next((s for s in draft_stages if s.get("id") == "prompt"), None)
    text = next((sec.get("content") for sec in (drafted or {}).get("sections", [])
                 if sec.get("id") == "drafted"), None)
    if not text:
        return "written by hand"
    return "drafted" if text.strip() == prompt.strip() else "drafted, then edited"


def generation_telemetry(*, image: Dict[str, Any], prompt: str,
                         draft_stages: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    """A whole Imagine run: any draft stages the client carried over, then the image stage."""
    draft_stages = draft_stages or []
    stages = [*draft_stages, image]
    image_details = image.get("details") or {}
    summary = {
        "Status": image.get("status"),
        "Prompt": _prompt_origin(draft_stages, prompt),
        "Provider": image_details.get("Provider"),
        "Mode": image_details.get("Mode"),
        "Look": image_details.get("Look"),
    }
    if "Seed" in image_details:
        summary["Seed"] = image_details["Seed"]
    return {
        "kind": "image_generation",
        **_totals(stages),
        # The headline model is the image model, not the drafting LLM.
        "model": image.get("model"),
        "details": summary,
        "stages": stages,
    }


# ── Draft stages carried back by the client ───────────────────────────

def _clip(value: Any, limit: int = CLIENT_FIELD_MAX) -> str:
    text = value if isinstance(value, str) else ""
    return text if len(text) <= limit else text[:limit] + f"\n… <{len(text) - limit} chars omitted>"


def _clean_usage(usage: Any) -> Optional[Dict[str, int]]:
    if not isinstance(usage, dict):
        return None
    return {k: _int(usage.get(k)) for k in _USAGE_KEYS}


def _clean_details(details: Any) -> Dict[str, Any]:
    if not isinstance(details, dict):
        return {}
    return {_clip(k, 80): v for k, v in list(details.items())[:20]
            if isinstance(v, (str, int, float, bool)) or v is None}


def _clean_sections(sections: Any) -> List[Dict[str, str]]:
    if not isinstance(sections, list):
        return []
    return [{"id": _clip(s.get("id"), 40), "label": _clip(s.get("label"), 80), "content": _clip(s.get("content"))}
            for s in sections[:10] if isinstance(s, dict)]


def _clean_stage(raw: Dict[str, Any]) -> Dict[str, Any]:
    duration = raw.get("duration_s")
    stage: Dict[str, Any] = {
        "id": raw["id"],
        "label": _clip(raw.get("label"), 80) or raw["id"],
        "status": _clip(raw.get("status"), 20) or "ok",
        "model": _clip(raw.get("model"), 200) or None,
        "usage": _clean_usage(raw.get("usage")),
        "duration_s": float(duration) if isinstance(duration, (int, float)) and not isinstance(duration, bool) else 0.0,
        "details": _clean_details(raw.get("details")),
        "sections": _clean_sections(raw.get("sections")),
    }
    for key in _PROMPT_FIELDS:
        if isinstance(raw.get(key), str):
            stage[key] = _clip(raw[key])
    if isinstance(raw.get("error"), str):
        stage["error"] = _clip(raw["error"], 500)
    return stage


def client_draft_stages(draft: Any) -> List[Dict[str, Any]]:
    """The context/prompt stages of a draft telemetry the client sends with a
    generation, reduced to the expected shape and size (display-only data)."""
    stages = draft.get("stages") if isinstance(draft, dict) else None
    if not isinstance(stages, list):
        return []
    by_id = {s["id"]: s for s in stages if isinstance(s, dict) and s.get("id") in DRAFT_STAGE_IDS}
    return [_clean_stage(by_id[i]) for i in DRAFT_STAGE_IDS if i in by_id]


# ── History size cap ──────────────────────────────────────────────────

def _text_fields(telemetry: Dict[str, Any]) -> List[Tuple[int, Dict[str, Any], str]]:
    """(priority, container, key) for every long text field; lower priority is cut first."""
    fields: List[Tuple[int, Dict[str, Any], str]] = []
    for container in [telemetry, *(telemetry.get("stages") or [])]:
        for section in container.get("sections") or []:
            fields.append((0 if section.get("id") == "requests" else 2, section, "content"))
        for key in _PROMPT_FIELDS:
            if isinstance(container.get(key), str):
                fields.append((1 if key == "system_prompt" else 2, container, key))
    return fields


def cap_for_log(telemetry: Dict[str, Any], max_chars: int = LOG_MAX_CHARS) -> Dict[str, Any]:
    """Shorten text so one history entry stays small: HTTP requests first,
    then system prompts (which carry the reference files), then the rest."""
    capped = json.loads(json.dumps(telemetry, default=str))
    fields = sorted(_text_fields(capped), key=lambda f: f[0])
    total = sum(len(c.get(k) or "") for _, c, k in fields)
    for _, container, key in fields:
        if total <= max_chars:
            break
        content = container.get(key) or ""
        keep = max(0, len(content) - (total - max_chars))
        container[key] = content[:keep] + f"\n… <{len(content) - keep} chars omitted from history>"
        total -= len(content) - keep
    return capped
