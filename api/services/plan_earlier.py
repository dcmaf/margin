"""The version of a chapter that already exists, for conversations that prepare a new one."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Sequence

from api.services import draft_versions, plan_draft, plan_threads, plans_ahead
from api.services.agent_turn import PromptContext
from api.services.assist_helpers import load_simple_prompt
from api.services.harness_privacy import IsPrivate, fail_closed
from api.services.review_pipeline import harness_private_text

MAX_VERSIONS = 3
OPENING_CHARS = 90


@dataclass(frozen=True)
class Earlier:
    chapter: str
    text: str
    kept_at: str


def _of_plan(plan: Any, unsaved: Callable[[str], Optional[str]]) -> List[Earlier]:
    """The plan's written chapters as they are now. One without text yet, such as the second half of a
    split, has the version its plan names."""
    _, written = plan_draft.chapters_to_draft(plan)
    if written:
        texts = [(chapter, plan_draft.current_text(chapter, unsaved(chapter))) for chapter in written]
        return [Earlier(chapter, text, draft_versions.save_version(chapter, text)) for chapter, text in texts]
    named = draft_versions.named_versions(plan_draft.read_file(plan.path) or "")
    return [Earlier(", ".join(plan.chapters), draft_versions.read_version(rel), rel) for rel in named[:1]]


def earlier_versions(docs: List[str], unsaved: Callable[[str], Optional[str]]) -> List[Earlier]:
    """What has been drafted already for a conversation's plans. A copy of each is kept."""
    found: Dict[str, Earlier] = {}
    for plan in plan_threads.workspace_plans():
        if plan.path not in docs or plan.status.lower() == "dropped":
            continue
        try:
            for version in _of_plan(plan, unsaved):
                found.setdefault(version.kept_at, version)
        except plan_draft.DraftError:
            continue                    # a chapter that can't be read or was just emptied
    return list(found.values())[:MAX_VERSIONS]


def _scene_line(n: int, words: int, first: str, is_private: IsPrivate) -> str:
    opening = " ".join(first.split())
    opening = opening if len(opening) <= OPENING_CHARS else opening[:OPENING_CHARS].rstrip() + "…"
    hidden = is_private is not None and is_private(first)
    return f"  {n}. {words:,} words" + ("" if hidden else f', from "{opening}"')


def describe(version: Earlier, is_private: IsPrivate) -> str:
    scenes = draft_versions.scenes(version.text)
    total = sum(words for words, _ in scenes)
    return "\n".join([
        f"THE EARLIER DRAFT: {version.chapter} ({total:,} words, counted by Margin). A copy of this version is kept "
        f"at `{version.kept_at}`, so the plan can name it. Its scenes:",
        *(_scene_line(n, words, first, is_private) for n, (words, first) in enumerate(scenes, 1))])


def block(versions: List[Earlier], is_private: IsPrivate) -> str:
    """What a conversation is told about them (prompts/plan-earlier-draft.md)."""
    if not versions:
        return ""
    return "\n\n".join([load_simple_prompt("plan-earlier-draft.md").strip(), *(describe(v, is_private) for v in versions)])


def interview_instructions(mode: str, keep_updated: bool, versions: List[Earlier],
                           chapters: Sequence[str] = ()) -> Callable[[PromptContext], str]:
    """An interview turn's instructions, with questions about the earlier draft when there is one, and what
    the reviews of the chapters before the plan's `chapters` left open."""
    def instruct(ctx: PromptContext) -> str:
        is_private = fail_closed(harness_private_text(ctx.endpoint))
        about = block(versions, is_private)
        left_open = plans_ahead.left_open_note(chapters, is_private) if mode == "interview" else ""
        return "\n\n".join(p for p in (plan_threads.interview_instructions(mode, keep_updated), about, left_open) if p)
    return instruct
