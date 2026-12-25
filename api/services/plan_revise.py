"""Taking a review's letter into a chapter's plan, so that a new version can be drafted from it."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict

from api.services import plan_draft, plan_earlier, review_runs, review_threads
from api.services.assist_helpers import load_simple_prompt
from api.services.harness_privacy import IsPrivate, drop_private_lines

MAX_LETTER_CHARS = 24_000
MAX_FINDINGS = 40
FINDING_CHARS = 600
QUOTE_CHARS = 160
SETTLED_CHARS = 6000


class ReviseError(ValueError):
    """The letter can't be taken into the plan; the message says why."""


@dataclass(frozen=True)
class Letter:
    run_id: str
    name: str
    chapter: str
    text: str
    run: Dict[str, Any]


def _clip(text: Any, limit: int) -> str:
    clean = " ".join(str(text or "").split())
    return clean if len(clean) <= limit else clean[:limit].rstrip() + "…"


def load_letter(run_id: str) -> Letter:
    """A saved review's letter (ReviseError when there is none)."""
    try:
        run = review_runs.get_run(run_id)
    except (review_runs.RunNotFound, ValueError):
        raise ReviseError("That review is no longer in this workspace.")
    text = (run["summary_markdown"] or "").strip()
    chapter = str(run["run"].get("target") or "").replace("\\", "/").strip("/")
    if not text or not chapter:
        raise ReviseError("That review has no letter to take into the plan.")
    return Letter(run_id, str(run["run"].get("template_name") or "Review"), chapter, text, run)


def request_text(letter: Letter, note: str) -> str:
    """What the conversation shows as the author's message."""
    asked = f"Revise the plan from the {letter.name} letter on {letter.chapter}."
    return f"{asked}\n\n{note}" if note else asked


def _finding(issue: Dict[str, Any]) -> str:
    quote = next((a.get("exact_quote") for a in issue.get("anchors") or [] if a.get("exact_quote")), "")
    where = f' (at "{_clip(quote, QUOTE_CHARS)}")' if quote else ""
    return f"- {_clip(issue.get('title') or issue.get('category'), 120)}: {_clip(issue.get('diagnosis'), FINDING_CHARS)}{where}"


def _findings(letter: Letter) -> str:
    still_open = [i for i in letter.run["issues"] if i.get("status") in review_runs.OPEN_STATUSES]
    return "\n".join(_finding(i) for i in still_open[:MAX_FINDINGS])


def instructions(letter: Letter, chapter_text: str, version: str, is_private: IsPrivate) -> str:
    """What a Revise turn adds to the conversation's prompt (prompts/plan-revise.md). Lines that
    `is_private` recognizes are left out."""
    settled = review_threads.decisions_from_other_threads(letter.run_id, letter.run, "", limit=SETTLED_CHARS)
    blocks = [
        ("THE LETTER", letter.text[:MAX_LETTER_CHARS]),
        ("ITS OPEN FINDINGS", _findings(letter)),
        ("WHAT THE AUTHOR HAS SETTLED ABOUT ITS FINDINGS (don't act on one they dismissed)", settled),
    ]
    shown = [f"{title}:\n{body}" for title, raw in blocks if (body := drop_private_lines(raw, is_private).strip())]
    return "\n\n".join([
        "MODE: Revise the plan from a review letter. Edit this thread's plans, writing only inside plans/. Don't "
        "change the chapter.",
        load_simple_prompt("plan-revise.md").strip(),
        plan_earlier.block([plan_earlier.Earlier(letter.chapter, chapter_text, version)], is_private),
        *shown,
    ])


def chapter_text(letter: Letter, unsaved: str | None) -> str:
    """The reviewed chapter as it is now, with the author's unsaved edits."""
    try:
        text = unsaved if unsaved is not None else plan_draft.read_file(letter.chapter)
    except plan_draft.DraftError as e:
        raise ReviseError(str(e))
    if not plan_draft.has_story_text(text or ""):
        raise ReviseError(f"{letter.chapter} has no text any more.")
    return (text or "").replace("\r\n", "\n")
