"""Writes review suggestions: one prompt per finding, a few at a time, with an agent harness or
(`suggestion_endpoint`) the author's endpoint (docs/design/review-automation.md, section 1).

`review_suggest` holds the prompt and the checks. The harness call is passed in, so this module
starts no process itself. A run on disk is the only shared state: a worker reads its issue there
before it starts and changes only that issue when it is done. `choose_side` says which of the two
may write a finding.
"""
from __future__ import annotations

import asyncio
import threading
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Callable, Deque, Dict, List, Optional, Sequence, Tuple

from api.services import plan_rulings, review_history, review_risk, review_runs, review_suggest
from api.services import review_threads as threads
from api.services.assist_helpers import load_simple_prompt
from api.services.error_text import safe_error
from api.services.file_storage import FileStorageService
from api.services.harness_privacy import IsPrivate, any_private, fail_closed, private_paragraphs, quotes_private
from api.services.harness_registry import HARNESS_DESCRIPTORS
from api.services.review_pipeline import has_suggestion, harness_private_text, is_composable
from api.services.review_service import CallResult, resolve_file_with_path

SUGGESTION_WORKERS = 3
#: This many failed calls and not one success: the harness itself is the problem (a plan limit, a lost login)
GIVE_UP_AFTER = 3
_POLL_S = 0.5

QUOTE_MISSING = "the quoted text is no longer in the chapter as the review saw it."
STOPPED = "stopped"

HARNESS, ENDPOINT = "harness", "endpoint"
#: What a retry says when naming the problem would quote words the harness must not see
PRIVATE_PROBLEM = "the new wording repeats words the chapter already uses close by."

# The harness threads' own wording (review_threads.DISCUSS_BRIDGE_DIRECTIVE), kept out of the
# template so that an older customised copy of it can't send the harness to the raw files.
FILTERED_BRIDGE_DIRECTIVE = (
    "--- MARGIN MCP BRIDGE ---\n"
    "The `margin-nsfw-bridge` MCP server is active. To read story files use `margin_get_manifests()`, "
    "`margin_get_sanitized_document(relative_path)` and `margin_search(query)`, and nothing else: never open or "
    "search chapter files with your own tools, whatever this message says about reading the chapter. Tags such as "
    "`[REDACTED: ...]` in what they return stand for finished prose that is kept out of this conversation. They are "
    "not placeholders, and never belong in your answer.\n"
    "These tools are connected now and can be called directly.\n"
    "-------------------------------"
)

#: (prompt, result, session to continue, whether to fork it). Raises RuntimeError or ValueError.
HarnessCall = Callable[[str, CallResult, Optional[str], bool], None]


class CutOff(RuntimeError):
    """The call was ended by Stop or its time limit, so asking again right away is no use."""


class PrivateText(Exception):
    """The prompt has text a harness must not see, so only the endpoint may write this suggestion."""


@dataclass
class Outcome:
    """What came of one finding: the stored issue, or why it has no suggestion."""
    issue_id: str
    issue: Optional[Dict[str, Any]] = None
    written: bool = False
    reason: str = ""
    call_failed: bool = False
    calls: List[Tuple[str, CallResult]] = field(default_factory=list)
    #: Who wrote it, for telemetry, and the system prompt of an endpoint call
    model: str = ""
    system_prompt: str = ""


def _public_issue(issue: Dict[str, Any], is_private: Callable[[str], bool]) -> Dict[str, Any]:
    """The finding as a harness may see it, its context cut to its own paragraphs. PrivateText when any
    place it cites is in an explicit paragraph or can't be found, or when its own record (title,
    diagnosis, the reviewer's idea) has explicit words or quotes such a paragraph."""
    anchors, private = [], []
    for anchor in [a for a in issue.get("anchors") or [] if isinstance(a, dict)] or [issue]:
        place = locate_suggestion({"anchors": [{**anchor, "file": anchor.get("file") or review_suggest.issue_file(issue)}]})
        if place is None or is_private(place.block):
            raise PrivateText("the passage has explicit text")
        private += private_paragraphs(place.text, is_private)
        anchors.append(place.anchor_within({k: anchor.get(k) for k in ("exact_quote", "prefix", "suffix", "role")}))
    rest = {k: v for k, v in issue.items() if k not in ("anchors", "prefix", "suffix")}
    if any_private([rest, anchors], is_private) or quotes_private(rest, private):
        raise PrivateText("the finding has explicit text")
    return {**rest, "anchors": anchors}


def _public_decision(issue: Dict[str, Any], line: str, is_private: Callable[[str], bool]) -> bool:
    """Whether a harness may read what was settled about another finding. Its words may be gone: then the
    new wording has to be in the chapter, or there is nothing to tell by."""
    file = review_suggest.issue_file(issue)
    new = {"anchors": [{"file": file, "exact_quote": issue.get("suggested_replacement") or ""}]}
    place = locate_suggestion(issue) or locate_suggestion(new)
    return bool(place) and not is_private(place.block) and not is_private(line) and not quotes_private(
        line, private_paragraphs(place.text, is_private))


def target_of(run: Dict[str, Any]) -> str:
    return str((run.get("run") or {}).get("target") or "")


def harness_prompt(run_id: str, run: Dict[str, Any], issue: Dict[str, Any], target: review_suggest.Target,
                   bridge: bool = False, is_private: IsPrivate = None) -> str:
    """What a harness is asked for one finding. With `is_private` (an endpoint is on for explicit text)
    PrivateText is raised instead of a prompt that has any."""
    keep = None
    if is_private is not None:
        issue = _public_issue(issue, is_private)
        run = {**run, "issues": [issue if i.get("id") == issue.get("id") else i for i in run["issues"]],
               "held": [issue if i.get("id") == issue.get("id") else i for i in run["held"]]}

        def keep(other: Dict[str, Any], line: str) -> bool:
            return _public_decision(other, line, is_private)

    others = review_suggest.others_in_paragraph(issue, run["issues"], target, is_private)
    prompt = review_suggest.build_prompt(
        load_simple_prompt("review-suggest.md"), threads.harness_briefing(
            run_id, run, issue["id"], is_private, keep, plan_rulings.ruling_lines(target_of(run), is_private=is_private)),
        issue, target, others, bridge and is_private is None)
    if is_private is None:
        return prompt
    prompt = f"{FILTERED_BRIDGE_DIRECTIVE}\n\n{prompt}"
    if is_private(prompt):
        raise PrivateText("the prompt has explicit text")
    return prompt


def choose_side(run_id: str, run: Dict[str, Any], issue: Dict[str, Any], harness_id: Optional[str],
                is_private: IsPrivate) -> str:
    """HARNESS or ENDPOINT: who may write this finding's suggestion. Every caller asks here.

    - no harness: the endpoint;
    - a harness and no endpoint for explicit text (`is_private` is None): the harness;
    - both: the harness, unless anything its prompt would say is explicit. A passage that can't be found,
      read or classified goes to the endpoint too."""
    if not harness_id:
        return ENDPOINT
    if is_private is None:
        return HARNESS
    try:
        target = locate_suggestion(issue)
        if target is None:
            return ENDPOINT
        harness_prompt(run_id, run, issue, target, is_private=is_private)
    except PrivateText:
        return ENDPOINT
    except Exception as e:  # not cleared, whatever the reason
        print(f"[Review] Could not classify a passage, so the endpoint writes its suggestion: {type(e).__name__}")
        return ENDPOINT
    return HARNESS


class WriterBase:
    """Takes a finding from the run on disk to a stored suggestion; subclasses do the asking."""
    run_id: str
    stop: threading.Event
    call_name = "the harness call"
    workers: Optional[int] = None  # None: SUGGESTION_WORKERS

    def write(self, issue_id: str) -> Outcome:
        """Ask for one suggestion, check it and store it on the issue."""
        out = Outcome(issue_id)
        issue, run = self._load(issue_id)
        if not is_composable(issue) or issue.get("status") not in review_runs.OPEN_STATUSES:
            return out  # answered or closed while it was waiting
        try:
            session, fields = self._ask(issue, run, out)
        except (RuntimeError, ValueError, OSError) as e:
            out.call_failed, out.reason = True, f"{self.call_name} failed ({safe_error(e)})."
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
        raise NotImplementedError

    def _continue_in_thread(self, issue_id: str, session: str) -> None:
        """Only a harness has a conversation to go on from."""

    def _check(self, result: CallResult, issue: Dict[str, Any],
               asked: review_suggest.Target, final: bool = False) -> Tuple[review_suggest.Checked, bool]:
        """The answer checked against the chapter as it is now, and whether the passage moved from under it."""
        now = locate_suggestion(issue)
        if now is None:
            return review_suggest.Checked(), True
        checked = review_suggest.check(review_suggest.parse_decision(result.content), now, _read, final)
        edited = now.text[slice(*now.paragraph)] != asked.text[slice(*asked.paragraph)]
        return checked, edited and not checked.fields

    def _store(self, out: Outcome, fields: Dict[str, Any]) -> None:
        target_file = target_of(review_runs.get_run(self.run_id)) if fields else ""
        author = Author.of(target_file)

        def change(issue: Dict[str, Any]) -> Optional[Dict[str, Any]]:
            if not is_composable(issue) or issue.get("status") not in review_runs.OPEN_STATUSES:
                return None  # the author dealt with it meanwhile
            if fields:
                suggested = review_suggest.with_suggestion(issue, fields)
                return {**suggested, **risk_of(suggested, target_file, author)}
            return review_suggest.without_suggestion(issue, out.reason)

        out.issue = review_runs.change_issue(self.run_id, out.issue_id, change)
        out.written = bool(fields and out.issue)

    def skip(self, issue_id: str, reason: str) -> Outcome:
        """Say on the issue why nothing was asked for it."""
        out = Outcome(issue_id, reason=reason)
        self._store(out, {})
        return out


@dataclass
class UnavailableWriter(WriterBase):
    """Stands in for a side that can't be asked at all: says why on each finding."""
    run_id: str
    stop: threading.Event
    reason: str

    def _ask(self, issue: Dict[str, Any], run: Dict[str, Any], out: Outcome) -> Tuple[Optional[str], Dict[str, Any]]:
        out.reason = self.reason
        return None, {}


@dataclass
class SuggestionWriter(WriterBase):
    """Asks a harness."""
    run_id: str
    harness_id: str
    call: HarnessCall
    stop: threading.Event
    storage: FileStorageService  # holds which harness conversation a thread goes on from
    bridge: bool = False
    #: The review's own conversation, when it ran on this harness
    review_session: Optional[str] = None
    model: str = ""
    #: With an endpoint on for explicit text: the check, and who writes what turns out not to pass it
    is_private: IsPrivate = None
    private_writer: Optional[WriterBase] = None

    def write(self, issue_id: str) -> Outcome:
        try:
            return super().write(issue_id)
        except PrivateText as e:  # the passage was edited since the sides were chosen
            return self.private_writer.write(issue_id) if self.private_writer else self.skip(issue_id, f"{e}.")

    def _ask(self, issue: Dict[str, Any], run: Dict[str, Any], out: Outcome) -> Tuple[Optional[str], Dict[str, Any]]:
        target = locate_suggestion(issue)
        if target is None:
            out.reason = QUOTE_MISSING
            return None, {}
        out.model = self.model
        prompt = harness_prompt(self.run_id, run, issue, target, self.bridge, self.is_private)
        first = self._first_call(prompt, out)
        checked, moved = self._check(first, issue, target)
        if checked.fields or moved or self.stop.is_set():
            out.reason = review_suggest.PASSAGE_CHANGED if moved else checked.problem
            return first.session_id, checked.fields
        private = self.is_private is not None and self.is_private(checked.problem)
        retry = review_suggest.retry_prompt(PRIVATE_PROBLEM if private else checked.problem)
        second = self._call(retry if first.session_id else f"{prompt}\n\n{retry}", out, first.session_id)
        checked, moved = self._check(second, issue, target, final=True)
        out.reason = review_suggest.PASSAGE_CHANGED if moved else checked.problem
        return second.session_id or first.session_id, checked.fields

    def _call(self, prompt: str, out: Outcome, session: Optional[str] = None, fork: bool = False) -> CallResult:
        if self.is_private is not None and self.is_private(prompt):
            raise PrivateText("the prompt has explicit text")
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

    def _continue_in_thread(self, issue_id: str, session: str) -> None:
        """The issue's thread goes on from the conversation that wrote its suggestion, unless it has started."""
        thread_id = threads.thread_session_id(self.run_id, issue_id)
        if threads.load_turns(self.run_id, issue_id) or self.storage.get_harness_session(thread_id, self.harness_id):
            return
        self.storage.set_harness_session(thread_id, self.harness_id, session)


def _lf(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def locate_suggestion(issue: Dict[str, Any]) -> Optional[review_suggest.Target]:
    resolved = resolve_file_with_path(review_suggest.issue_file(issue))
    return review_suggest.locate(issue, resolved[0], _lf(resolved[1])) if resolved else None


@dataclass(frozen=True)
class Author:
    """What the author decided about a chapter: earlier findings, and the rulings in its plan."""
    settled: Sequence[review_history.SettledIssue] = ()
    rulings: Sequence[str] = ()

    @classmethod
    def of(cls, target_file: str) -> "Author":
        if not target_file:
            return cls()
        return cls(review_history.load_settled(target_file), [text for _, text in plan_rulings.rulings_for(target_file)])


def risk_of(issue: Dict[str, Any], target_file: str, author: Author,
            place: Optional[review_suggest.Target] = None) -> Dict[str, Any]:
    """How risky the issue's suggestion is in its chapter as saved now, at `place` when that is known.
    A failure to check is High."""
    try:
        place = place or locate_suggestion(issue)
        if place is None:
            return review_risk.unchecked()
        fix = review_risk.Fix(issue, place.path, place.text, place.start, place.end, target_file)
        return review_risk.assess(fix, fail_closed(harness_private_text(True)), author.settled, author.rulings)
    except (OSError, ValueError) as e:
        print(f"[Review] Could not check a suggestion's risk: {type(e).__name__}")
        return review_risk.unchecked()


def relabel(run_id: str, before: Dict[str, Any], after: Dict[str, Any], keep_own: bool = False) -> Dict[str, Any]:
    """`after` with a fresh level when a patch changed the wording of a labelled suggestion.
    A level the author chose was for the old wording, so it goes too, unless it came with the new (`keep_own`)."""
    if not after.get("risk"):
        return after
    if review_risk.wording(before) == review_risk.wording(after):
        return with_current_risks(run_id, [after])[0]
    dropped = ("risk", "risk_reasons") if keep_own else ("risk", "risk_reasons", "risk_override")
    bare = {k: v for k, v in after.items() if k not in dropped}
    if not has_suggestion(after):
        return bare
    if after.get("status") not in review_runs.OPEN_STATUSES and locate_suggestion(after) is None:
        return bare  # edited and accepted in one go: the chapter no longer has the words it replaced
    target_file = target_of(review_runs.get_run(run_id))
    return {**bare, **risk_of(bare, target_file, Author.of(target_file))}


def with_current_risks(run_id: str, issues: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """The issues with each open suggestion's level worked out again: the text around it may have changed."""
    def is_labelled(issue: Dict[str, Any]) -> bool:
        return bool(issue.get("risk")) and issue.get("status") in review_runs.OPEN_STATUSES

    if not any(map(is_labelled, issues)):
        return list(issues)
    target_file = target_of(review_runs.get_run(run_id))
    author = Author.of(target_file)
    return [{**i, **risk_of(i, target_file, author)} if is_labelled(i) else i for i in issues]


def _read(path: str) -> Optional[str]:
    resolved = resolve_file_with_path(path)
    return _lf(resolved[1]) if resolved else None


# ---------------------------------------------------------------------------
# Several at a time
# ---------------------------------------------------------------------------

#: The queues of each run that is having suggestions written: one per side
_waiting: Dict[str, List[Deque[str]]] = {}
_waiting_lock = threading.Lock()


def prioritize(run_id: str, issue_id: str) -> bool:
    """Move an issue the author opened to the front of the queue it is in; False when it isn't waiting."""
    with _waiting_lock:
        queue = next((q for q in _waiting.get(run_id, []) if issue_id in q), None)
        if queue is None:
            return False
        queue.remove(issue_id)
        queue.appendleft(issue_id)
        return True


Publish = Callable[[Optional[Outcome]], None]


class SuggestionPool:
    """Runs a writer over a list of issues on a few threads (the writer's `workers`, else SUGGESTION_WORKERS).

    `on_finished` runs once, after the last worker has let go of its process, even when the
    stream that asked for the suggestions is gone by then.
    """

    #: Say on each issue left in the queue why the pool gave up, not only in the run's notes
    explains_skipped = False

    def __init__(self, writer: WriterBase, issue_ids: Sequence[str], on_finished: Callable[[], None]):
        self.writer = writer
        self.queue: Deque[str] = deque(issue_ids)
        self.on_finished = on_finished
        self.gave_up = ""
        self._active = min(getattr(writer, "workers", None) or SUGGESTION_WORKERS, len(self.queue))
        self._failed = 0
        self._succeeded = False

    def _next(self) -> Optional[str]:
        with _waiting_lock:
            return self.queue.popleft() if self.queue and not self.writer.stop.is_set() else None

    def _count(self, out: Outcome) -> List[str]:
        """Note how a call went; the issues given up on, when that was one failure too many."""
        with _waiting_lock:
            self._succeeded = self._succeeded or not out.call_failed
            self._failed += out.call_failed
            if self._failed < GIVE_UP_AFTER or self._succeeded or not self.queue:
                return []
            self.gave_up = out.reason
            left = list(self.queue)
            self.queue.clear()
            return left

    def _write(self, issue_id: str) -> Outcome:
        try:
            return self.writer.write(issue_id)
        except Exception as e:  # one finding's failure must not end the others
            return Outcome(issue_id, reason=f"it could not be saved ({safe_error(e)}).")

    def _skip(self, issue_ids: List[str], publish: Publish) -> None:
        for issue_id in issue_ids if self.explains_skipped else []:
            try:
                publish(self.writer.skip(issue_id, self.gave_up))
            except (OSError, ValueError) as e:
                print(f"[Review] Could not note a skipped suggestion: {type(e).__name__}")

    def _work(self, publish: Publish) -> None:
        try:
            while (issue_id := self._next()) is not None:
                out = self._write(issue_id)
                left = self._count(out)
                publish(out)
                self._skip(left, publish)
        finally:
            with _waiting_lock:
                self._active -= 1
                last = self._active == 0
                if last:
                    self._leave_line()
            if last:
                self.on_finished()
            publish(None)

    def _leave_line(self) -> None:
        run_id = self.writer.run_id
        rest = [q for q in _waiting.get(run_id, []) if q is not self.queue]
        if rest:
            _waiting[run_id] = rest
        else:
            _waiting.pop(run_id, None)

    def start(self, publish: Publish) -> int:
        """Start the workers and return how many there are; each publishes None as its last item."""
        running = self._active
        if not running:
            self.on_finished()
            return 0
        with _waiting_lock:
            _waiting.setdefault(self.writer.run_id, []).append(self.queue)
        executor = ThreadPoolExecutor(max_workers=running, thread_name_prefix="suggest")
        for _ in range(running):
            executor.submit(self._work, publish)
        executor.shutdown(wait=False)
        return running

    def run(self, disconnected: Callable[[], Any]) -> AsyncIterator[Outcome]:
        return run_pools([self], disconnected)


async def run_pools(pools: Sequence[SuggestionPool], disconnected: Callable[[], Any]) -> AsyncIterator[Outcome]:
    """Outcomes of all pools as they finish. Ends when every worker has; Stop ends them within a moment."""
    loop, results = asyncio.get_running_loop(), asyncio.Queue()

    def publish(item: Optional[Outcome]) -> None:
        try:
            loop.call_soon_threadsafe(results.put_nowait, item)
        except RuntimeError:
            pass  # the stream's loop has closed; the outcome is already on disk

    def stop_all() -> None:
        for pool in pools:
            pool.writer.stop.set()

    running = sum(pool.start(publish) for pool in pools)
    try:
        while running:
            try:
                item = await asyncio.wait_for(results.get(), timeout=_POLL_S)
            except asyncio.TimeoutError:
                if await disconnected():
                    stop_all()
                continue
            if item is None:
                running -= 1
            else:
                yield item
    finally:
        if running:  # the stream was closed: nobody is left to show the rest to
            stop_all()
