"""Writes review suggestions with an agent harness: one prompt per finding, a few at a time
(docs/design/review-automation.md, section 1).

`review_suggest` holds the prompt and the checks. The harness call is passed in, so this module
starts no process itself. A run on disk is the only shared state: a worker reads its issue there
before it starts and changes only that issue when it is done.
"""
from __future__ import annotations

import asyncio
import threading
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Callable, Deque, Dict, List, Optional, Sequence, Tuple

from api.services import review_runs, review_suggest
from api.services import review_threads as threads
from api.services.assist_helpers import load_simple_prompt
from api.services.error_text import safe_error
from api.services.file_storage import FileStorageService
from api.services.harness_registry import HARNESS_DESCRIPTORS
from api.services.review_pipeline import is_composable
from api.services.review_service import CallResult, resolve_file_with_path

SUGGESTION_WORKERS = 3
#: This many failed calls and not one success: the harness itself is the problem (a plan limit, a lost login)
GIVE_UP_AFTER = 3
_POLL_S = 0.5

QUOTE_MISSING = "the quoted text is no longer in the chapter as the review saw it."
STOPPED = "stopped"

#: (prompt, result, session to continue, whether to fork it). Raises RuntimeError or ValueError.
HarnessCall = Callable[[str, CallResult, Optional[str], bool], None]


class CutOff(RuntimeError):
    """The call was ended by Stop or its time limit, so asking again right away is no use."""


@dataclass
class Outcome:
    """What came of one finding: the stored issue, or why it has no suggestion."""
    issue_id: str
    issue: Optional[Dict[str, Any]] = None
    written: bool = False
    reason: str = ""
    call_failed: bool = False
    calls: List[Tuple[str, CallResult]] = field(default_factory=list)


@dataclass
class SuggestionWriter:
    run_id: str
    harness_id: str
    call: HarnessCall
    stop: threading.Event
    storage: FileStorageService  # holds which harness conversation a thread goes on from
    bridge: bool = False
    #: The review's own conversation, when it ran on this harness
    review_session: Optional[str] = None

    def write(self, issue_id: str) -> Outcome:
        """Ask for one suggestion, check it and store it on the issue."""
        out = Outcome(issue_id)
        issue, run = self._load(issue_id)
        if not is_composable(issue) or issue.get("status") not in review_runs.OPEN_STATUSES:
            return out  # answered or closed while it was waiting
        try:
            session, fields = self._ask(issue, run, out)
        except (RuntimeError, ValueError, OSError) as e:
            out.call_failed, out.reason = True, f"the harness call failed ({safe_error(e)})."
            session, fields = None, {}
        if self.stop.is_set() and not fields:
            out.reason = STOPPED
            return out
        self._store(out, fields)
        if out.written and session:
            self._continue_in_thread(issue_id, session)
        return out

    # -- one finding ---------------------------------------------------------

    def _load(self, issue_id: str) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        run = review_runs.get_run(self.run_id)
        return threads.find_issue(run, issue_id) or {}, run

    def _ask(self, issue: Dict[str, Any], run: Dict[str, Any], out: Outcome) -> Tuple[Optional[str], Dict[str, Any]]:
        """(harness conversation, checked fields); the fields are empty when there is a `reason`."""
        target = self._locate(issue)
        if target is None:
            out.reason = QUOTE_MISSING
            return None, {}
        others = review_suggest.others_in_paragraph(issue, run["issues"], target)
        prompt = review_suggest.build_prompt(
            load_simple_prompt("review-suggest.md"), threads.harness_briefing(self.run_id, run, issue["id"]),
            issue, target, others, self.bridge)
        first = self._first_call(prompt, out)
        checked, moved = self._check(first, issue, target)
        if checked.fields or moved or self.stop.is_set():
            out.reason = review_suggest.PASSAGE_CHANGED if moved else checked.problem
            return first.session_id, checked.fields
        retry = review_suggest.retry_prompt(checked.problem)
        second = self._call(retry if first.session_id else f"{prompt}\n\n{retry}", out, first.session_id)
        checked, moved = self._check(second, issue, target, final=True)
        out.reason = review_suggest.PASSAGE_CHANGED if moved else checked.problem
        return second.session_id or first.session_id, checked.fields

    def _call(self, prompt: str, out: Outcome, session: Optional[str] = None, fork: bool = False) -> CallResult:
        result = CallResult()
        out.calls.append((prompt, result))
        try:
            self.call(prompt, result, session, fork)
        except RuntimeError as e:
            result.tripped = result.tripped or f"call failed: {safe_error(e, log=False)}"
            raise
        if result.tripped:
            raise CutOff(result.tripped)
        return result

    def _first_call(self, prompt: str, out: Outcome) -> CallResult:
        """Fork the review's conversation when the harness can. A fork that fails says nothing about
        the review's own conversation, so it is left alone and this finding gets a fresh one."""
        if self.review_session and HARNESS_DESCRIPTORS.get(self.harness_id, {}).get("fork_flag"):
            try:
                return self._call(prompt, out, self.review_session, fork=True)
            except CutOff:
                raise
            except RuntimeError:
                if self.stop.is_set():
                    raise
        return self._call(prompt, out)

    def _locate(self, issue: Dict[str, Any]) -> Optional[review_suggest.Target]:
        resolved = resolve_file_with_path(review_suggest.issue_file(issue))
        return review_suggest.locate(issue, resolved[0], _lf(resolved[1])) if resolved else None

    def _check(self, result: CallResult, issue: Dict[str, Any],
               asked: review_suggest.Target, final: bool = False) -> Tuple[review_suggest.Checked, bool]:
        """The answer checked against the chapter as it is now, and whether the passage moved from under it."""
        now = self._locate(issue)
        if now is None:
            return review_suggest.Checked(), True
        checked = review_suggest.check(review_suggest.parse_decision(result.content), now, _read, final)
        edited = now.text[slice(*now.paragraph)] != asked.text[slice(*asked.paragraph)]
        return checked, edited and not checked.fields

    # -- storing it ----------------------------------------------------------

    def _store(self, out: Outcome, fields: Dict[str, Any]) -> None:
        def change(issue: Dict[str, Any]) -> Optional[Dict[str, Any]]:
            if not is_composable(issue) or issue.get("status") not in review_runs.OPEN_STATUSES:
                return None  # the author dealt with it meanwhile
            if fields:
                return review_suggest.with_suggestion(issue, fields)
            return review_suggest.without_suggestion(issue, out.reason)

        out.issue = review_runs.change_issue(self.run_id, out.issue_id, change)
        out.written = bool(fields and out.issue)

    def _continue_in_thread(self, issue_id: str, session: str) -> None:
        """The issue's thread goes on from the conversation that wrote its suggestion, unless it has started."""
        thread_id = threads.thread_session_id(self.run_id, issue_id)
        if threads.load_turns(self.run_id, issue_id) or self.storage.get_harness_session(thread_id, self.harness_id):
            return
        self.storage.set_harness_session(thread_id, self.harness_id, session)


def _lf(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _read(path: str) -> Optional[str]:
    resolved = resolve_file_with_path(path)
    return _lf(resolved[1]) if resolved else None


# ---------------------------------------------------------------------------
# Several at a time
# ---------------------------------------------------------------------------

_waiting: Dict[str, Deque[str]] = {}
_waiting_lock = threading.Lock()


def prioritize(run_id: str, issue_id: str) -> bool:
    """Move an issue the author opened to the front of its run's queue; False when it isn't waiting."""
    with _waiting_lock:
        queue = _waiting.get(run_id)
        if not queue or issue_id not in queue:
            return False
        queue.remove(issue_id)
        queue.appendleft(issue_id)
        return True


class SuggestionPool:
    """Runs a writer over a list of issues on SUGGESTION_WORKERS threads.

    `on_finished` runs once, after the last worker has let go of its process, even when the
    stream that asked for the suggestions is gone by then.
    """

    def __init__(self, writer: SuggestionWriter, issue_ids: Sequence[str], on_finished: Callable[[], None]):
        self.writer = writer
        self.queue: Deque[str] = deque(issue_ids)
        self.on_finished = on_finished
        self.gave_up = ""
        self._active = min(SUGGESTION_WORKERS, len(self.queue))
        self._failed = 0
        self._succeeded = False

    def _next(self) -> Optional[str]:
        with _waiting_lock:
            return self.queue.popleft() if self.queue and not self.writer.stop.is_set() else None

    def _count(self, out: Outcome) -> None:
        with _waiting_lock:
            self._succeeded = self._succeeded or not out.call_failed
            self._failed += out.call_failed
            if self._failed >= GIVE_UP_AFTER and not self._succeeded and self.queue:
                self.gave_up = out.reason
                self.queue.clear()

    def _work(self, publish: Callable[[Optional[Outcome]], None]) -> None:
        try:
            while (issue_id := self._next()) is not None:
                try:
                    out = self.writer.write(issue_id)
                except Exception as e:  # one finding's failure must not end the others
                    out = Outcome(issue_id, reason=f"it could not be saved ({safe_error(e)}).")
                self._count(out)
                publish(out)
        finally:
            with _waiting_lock:
                self._active -= 1
                last = self._active == 0
                if last and _waiting.get(self.writer.run_id) is self.queue:
                    del _waiting[self.writer.run_id]
            if last:
                self.on_finished()
            publish(None)

    async def run(self, disconnected: Callable[[], Any]) -> AsyncIterator[Outcome]:
        """Outcomes as they finish. Ends when every worker has; Stop ends them within a moment."""
        loop, results = asyncio.get_running_loop(), asyncio.Queue()

        def publish(item: Optional[Outcome]) -> None:
            try:
                loop.call_soon_threadsafe(results.put_nowait, item)
            except RuntimeError:
                pass  # the stream's loop has closed; the outcome is already on disk

        with _waiting_lock:
            _waiting[self.writer.run_id] = self.queue
        running = self._active
        executor = ThreadPoolExecutor(max_workers=running, thread_name_prefix="suggest")
        for _ in range(running):
            executor.submit(self._work, publish)
        executor.shutdown(wait=False)
        try:
            while running:
                try:
                    item = await asyncio.wait_for(results.get(), timeout=_POLL_S)
                except asyncio.TimeoutError:
                    if await disconnected():
                        self.writer.stop.set()
                    continue
                if item is None:
                    running -= 1
                else:
                    yield item
        finally:
            if running:  # the stream was closed: nobody is left to show the rest to
                self.writer.stop.set()
