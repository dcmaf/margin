"""Capability profile and review tiers for the current configuration and chapter (design 8.2).

The tier depends on whether *this chapter* fits the measured budget, not on the window alone:
budget = window (less a 5% margin) − system prompt estimate − reserved output − thinking
reservation (thinking endpoints only).
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

from api.routers.assist import get_active_context_window
from api.services.assist_helpers import load_simple_prompt
from api.services.file_storage import storage
from api.services.harness_registry import HARNESS_DESCRIPTORS
from api.services.review_service import (
    CHARS_PER_TOKEN,
    MIN_REVIEW_CONTEXT_TOKENS,
    estimate_tokens,
)

TIERS = ("agent", "whole", "windowed", "chunked", "minimal")
# Template text and context headings on top of the triage system prompt
TEMPLATE_ALLOWANCE_TOKENS = 700
# Room a Whole-tier call keeps for references beside the chapter
REFERENCE_RESERVE_TOKENS = 1500
# Smallest budget a chunked triage call can work in (a ~250-word chunk plus its output)
MIN_CHUNK_BUDGET_TOKENS = 1200
WINDOW_MARGIN = 0.95
# Kept free in a review call for the findings it returns and, on a thinking endpoint, for its thinking
RESERVED_OUTPUT_TOKENS = 1600
THINKING_RESERVE_TOKENS = 2800
SUGGESTED_WINDOWS = (16384, 32768, 65536, 131072, 262144)

FEATURES: Dict[str, Dict[str, Any]] = {
    "agent": {"templates": {"review": "full", "strategy": "harness"}, "mechanical": "full",
              "continuity": "full", "threads": "full", "propose_apply": "full", "multi_paragraph": "full",
              "cross_file": "one_turn", "mid_thread_issues": "tools", "recheck": "harness_turn", "fork": "where_supported"},
    "whole": {"templates": {"review": "adapted", "strategy": "staged"}, "mechanical": "full",
              "continuity": "audits", "threads": "full", "propose_apply": "full", "multi_paragraph": "large_regions",
              "cross_file": "author_applied", "mid_thread_issues": "parsed_blocks", "recheck": "batched", "fork": "unavailable"},
    "windowed": {"templates": {"review": "adapted", "strategy": "windows"}, "mechanical": "full",
                 "continuity": "audits", "threads": "adapted", "propose_apply": "full", "multi_paragraph": "medium_regions",
                 "cross_file": "author_applied", "mid_thread_issues": "parsed_blocks", "recheck": "batched", "fork": "unavailable"},
    "chunked": {"templates": {"review": "adapted", "strategy": "chunks"}, "mechanical": "full",
                "continuity": "cached_audits", "threads": "adapted", "propose_apply": "small_regions",
                "multi_paragraph": "split_steps", "cross_file": "author_applied", "mid_thread_issues": "ui_only",
                "recheck": "batched_small", "fork": "unavailable"},
    "minimal": {"templates": {"review": "selection_only", "strategy": "selection"}, "mechanical": "full",
                "continuity": "unavailable", "threads": "selection_only", "propose_apply": "selection_only",
                "multi_paragraph": "unavailable", "cross_file": "unavailable", "mid_thread_issues": "ui_only",
                "recheck": "mechanical_only", "fork": "unavailable"},
}


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

def active_endpoint(settings: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    ep_id = settings.get("active_endpoint")
    ep = (settings.get("endpoints") or {}).get(ep_id) if ep_id else None
    return ep if isinstance(ep, dict) else None


def endpoint_ready(settings: Dict[str, Any]) -> bool:
    """Same rule as harness_mcp.is_endpoint_configured, on the given settings."""
    ep = active_endpoint(settings)
    return bool(ep and ep.get("url")) and bool(settings.get("nsfw_mcp_enabled", True))


def endpoint_label(settings: Dict[str, Any]) -> Optional[str]:
    ep = active_endpoint(settings)
    if not ep:
        return None
    name = str(ep.get("name") or settings.get("active_endpoint") or "Endpoint")
    model = str(ep.get("model") or "")
    return f"{name} ({model})" if model and model not in name else name


def _harness_id(harness: Optional[str]) -> Optional[str]:
    return harness if harness and harness != "none" and harness in HARNESS_DESCRIPTORS else None


def system_prompt_tokens() -> int:
    """The triage system prompt plus an allowance for the template's criteria."""
    return estimate_tokens(len(load_simple_prompt("review-triage.md"))) + TEMPLATE_ALLOWANCE_TOKENS


def thinking_reserve(thinking: bool) -> int:
    return THINKING_RESERVE_TOKENS if thinking else 0


def review_budget(context_window: int, thinking: bool, system_tokens: Optional[int] = None) -> int:
    system = system_prompt_tokens() if system_tokens is None else system_tokens
    return max(0, int(context_window * WINDOW_MARGIN) - system - RESERVED_OUTPUT_TOKENS - thinking_reserve(thinking))


def tier_for(budget_tokens: int, chapter_tokens: int, harness: bool, context_window: Optional[int] = None) -> str:
    """agent | whole | windowed | chunked | minimal (design 8.2)."""
    if harness:
        return "agent"
    if context_window is not None and context_window < MIN_REVIEW_CONTEXT_TOKENS:
        return "minimal"
    if budget_tokens < MIN_CHUNK_BUDGET_TOKENS:
        return "minimal"
    if chapter_tokens + REFERENCE_RESERVE_TOKENS <= budget_tokens:
        return "whole"
    if chapter_tokens <= budget_tokens:
        return "windowed"
    return "chunked"


def lower_tier(tier: str) -> str:
    """The next tier down, for retrying after a context-length error (agent stays agent)."""
    if tier in ("agent", "minimal"):
        return tier
    return TIERS[TIERS.index(tier) + 1]


def values_budget(profile: Dict[str, Any]) -> Optional[int]:
    """Characters available for template context values (characters + reference) on this tier.

    None on the Agent tier (full values); on endpoints the spare room beside the chapter,
    capped on Windowed (references summarized) and small below it (one-liners or nothing).
    """
    tier = profile["tier"]
    if tier == "agent":
        return None
    spare = max(0, profile["budget_tokens"] - profile["chapter_tokens"])
    if tier == "whole":
        return int(spare * CHARS_PER_TOKEN)
    if tier == "windowed":
        return int(min(spare, REFERENCE_RESERVE_TOKENS) * CHARS_PER_TOKEN)
    return int(profile["budget_tokens"] * 0.2 * CHARS_PER_TOKEN)


# ---------------------------------------------------------------------------
# Profile
# ---------------------------------------------------------------------------

def chapter_tokens_for(target_rel: Optional[str], text: Optional[str] = None) -> int:
    """Token estimate of the target. Raises ValueError for a path outside the workspace."""
    if text is not None:
        return estimate_tokens(len(text))
    if not target_rel:
        return 0
    path = storage._safe_resolve(target_rel)
    if not path.is_file():
        return 0
    with open(path, encoding="utf-8", newline="") as fh:
        return estimate_tokens(len(fh.read()))


def _k(tokens: int) -> str:
    return f"{max(1, round(tokens / 1024))}K"


def _tier_notes(tier: str, window: int, budget: int, chapter_tokens: int) -> List[str]:
    notes = {
        "agent": ["The harness reads the workspace itself; Margin supplies counts, word counts and ranking as facts."],
        "whole": ["The whole chapter fits: one triage pass, then suggestions in batches."],
        "windowed": ["Reference files are summarized, not quoted.",
                     "Suggestions see a window around each finding, not the whole chapter."],
        "chunked": [f"Reviewed in sections: the chapter (~{chapter_tokens:,} tokens) doesn't fit the ~{budget:,}-token budget.",
                    "Chapter-level notes come from a final pass over findings and computed statistics.",
                    "Cross-chapter checks use cached audit facts only."],
        "minimal": [f"Chapter review needs a context window of at least {MIN_REVIEW_CONTEXT_TOKENS:,} tokens and room "
                    f"for the chapter; this endpoint is set to {window:,}.",
                    "Review a selection or a scene instead; mechanical checks still cover the whole chapter.",
                    "A larger context window or a harness unlocks chapter review."],
    }[tier]
    return notes + ["Repetition, word counts and other statistics are computed exactly by Margin."]


def _config_notes(mode: str, settings: Dict[str, Any], thinking: bool, harness_name: str) -> List[str]:
    notes: List[str] = []
    if mode == "endpoint" and not active_endpoint(settings):
        notes.append("No endpoint is configured; add one in Settings → Endpoints, or choose a harness.")
    if mode == "endpoint" and thinking:
        notes.append(f"Thinking reserves ~{thinking_reserve(True):,} tokens; a non-thinking model would have more room.")
    if mode == "harness+bridge":
        notes.append(f"{harness_name} orchestrates; wording changes near intimate scenes go through the endpoint bridge.")
    return notes


def review_capabilities(
    settings: Dict[str, Any], target_rel: Optional[str], harness: Optional[str], *, target_text: Optional[str] = None
) -> Dict[str, Any]:
    """The design 8.2 profile: mode, endpoint, context_window, thinking, budget_tokens,
    chapter_tokens, tier, features, notes (plus `harness`, the harness name or None)."""
    harness_id = _harness_id(harness)
    bridge = endpoint_ready(settings)
    mode = ("harness+bridge" if bridge else "harness") if harness_id else "endpoint"
    ep = active_endpoint(settings)
    thinking = bool(ep.get("is_thinking", True)) if ep else False
    if harness_id:
        window = int(HARNESS_DESCRIPTORS[harness_id].get("context_window") or 200000)
        budget = review_budget(window, False)
    else:
        window = get_active_context_window(settings)
        budget = review_budget(window, thinking)
    chapter_tokens = chapter_tokens_for(target_rel, target_text)
    tier = tier_for(budget, chapter_tokens, bool(harness_id), window)
    harness_name = HARNESS_DESCRIPTORS[harness_id].get("name", harness_id) if harness_id else ""
    return {
        "mode": mode,
        "endpoint": endpoint_label(settings) if (bridge or not harness_id) else None,
        "harness": harness_name or None,
        "context_window": window,
        "thinking": thinking,
        "budget_tokens": budget,
        "chapter_tokens": chapter_tokens,
        "tier": tier,
        "features": FEATURES[tier],
        "notes": _config_notes(mode, settings, thinking, harness_name) + _tier_notes(tier, window, budget, chapter_tokens),
    }


# ---------------------------------------------------------------------------
# Per-template availability (picker badges, design 8.3)
# ---------------------------------------------------------------------------

def _suggest_window(profile: Dict[str, Any]) -> int:
    overhead = max(0, profile["context_window"] - profile["budget_tokens"])
    needed = profile["chapter_tokens"] + overhead + REFERENCE_RESERVE_TOKENS
    return next((w for w in SUGGESTED_WINDOWS if w >= needed), SUGGESTED_WINDOWS[-1])


def _availability(status: str, reason: str = "", notes: Optional[List[str]] = None) -> Dict[str, Any]:
    return {"status": status, "reason": reason, "notes": notes or []}


def template_availability(tpl: Any, profile: Dict[str, Any]) -> Dict[str, Any]:
    """`{"status": "full|adapted|unavailable", "reason", "notes"}` for one template on this profile."""
    tier = profile["tier"]
    if tier == "agent":
        return _availability("full")
    window_k = _k(profile["context_window"])
    needs_whole = "whole_chapter" in getattr(tpl, "requires", [])
    if needs_whole and tier in ("chunked", "minimal"):
        return _availability("unavailable", (
            f"{tpl.name} needs the whole chapter in one call (~{profile['chapter_tokens']:,} tokens); this endpoint "
            f"allows ~{profile['budget_tokens']:,}. Use a harness, or an endpoint with "
            f"{_k(_suggest_window(profile))}+ context."))
    staged = "Runs in stages on this endpoint: triage, then suggestions" + (", then the letter." if "letter" in tpl.output else ".")
    cross = ["Cross-chapter checks use cached audit facts only."] if getattr(tpl, "cross_chapter", False) else []
    if tier == "whole":
        return _availability("full", "", [staged])
    if tier == "windowed":
        return _availability("adapted", (
            f"Windowed on this {window_k} endpoint: references are summarized and suggestions see passages, "
            "not the whole chapter."), [staged])
    if tier == "chunked":
        return _availability("adapted", (
            f"Chunked on this {window_k} endpoint: craft notes judge sections, not the whole chapter. "
            "Repetition and word count are exact."), [staged] + cross)
    return _availability("adapted", (
        f"Chapter review doesn't fit this {window_k} endpoint; this template reviews a selection or scene. "
        "Mechanical checks still cover the whole chapter."))
