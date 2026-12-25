"""Writes review suggestions with the author's endpoint: one call per finding, one at a time
(docs/design/review-automation.md, section 1).

The endpoint has no tools and no conversation, so each call brings the story it needs and the one
retry repeats the whole message. Calls take their turn in the endpoint queue one by one, so a thread
or Simple Assist can go in between.
"""
from __future__ import annotations

import queue
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Dict, Iterator, List, Optional, Tuple

from api.services import plan_rulings, review_suggest
from api.services import review_threads as threads
from api.services.endpoint_queue import POLL_SECONDS, endpoint_queue
from api.services.error_text import safe_error
from api.services.review_pipeline import endpoint_history_chars
from api.services.review_service import (
    ANSWER_GRACE_SECONDS,
    CHARS_PER_TOKEN,
    COMPOSE_ECHO_RATIO_LIMIT,
    COMPOSE_MIN_THINK_TOKENS,
    COMPOSE_OPTION_STEPS,
    CallResult,
    RepetitionDetector,
    ThinkingGuard,
    completion_headroom,
    compose_allowance,
    compose_think_tokens,
    estimate_tokens,
    is_context_length_error,
    stream_model_call,
)
from api.services.suggestion_writer import QUOTE_MISSING, CutOff, Outcome, WriterBase, locate_suggestion

#: Findings an endpoint writes suggestions for by itself, in queue order; the author asks for the rest
AUTO_SUGGESTIONS = 5
TEMPERATURE = 0.4
MIN_THINK_SECONDS = 150.0
ANSWER_SECONDS = 150.0
#: Longest wait for the endpoint's other callers before a finding is given up
MAX_WAIT_S = 600.0
#: Story kept beside the passage before the model gets more room to think
STORY_FLOOR_CHARS = 6000
MIN_STORY_CHARS = 1500
MAX_REWRITE_CHARS = 1500
CONTEXT_RETRY_FACTOR = 0.6
#: Of the window, for the thinking of a cut-off attempt
NOTES_SHARE = 0.1
RAN_OUT = "the model ran out of room before it answered."


@dataclass
class _Budget:
    max_tokens: int
    think_tokens: int
    story_chars: int

    @property
    def think_seconds(self) -> float:
        return max(MIN_THINK_SECONDS, self.think_tokens / 40)


@dataclass
class _Finding:
    """One finding and what every attempt at it says besides the story."""
    issue: Dict[str, Any]
    target: review_suggest.Target
    issue_text: str
    others: List[str]
    decisions: str

    def prompt(self, context: review_suggest.StoryContext, story: str = "", extra: str = "") -> str:
        text = review_suggest.build_endpoint_prompt(self.issue_text, self.issue, self.target, context, story,
                                                    self.others, self.decisions)
        return f"{text}\n\n{extra}" if extra else text


@dataclass
class EndpointSuggestionWriter(WriterBase):
    run_id: str
    client: Any
    system_prompt: str
    context: review_suggest.StoryContext
    window: int
    queue_key: str
    stop: threading.Event
    #: For the run: what the author should know about the endpoint itself
    notes: List[str] = field(default_factory=list)

    call_name = "the model call"
    workers = 1

    # -- one finding ---------------------------------------------------------

    def _ask(self, issue: Dict[str, Any], run: Dict[str, Any], out: Outcome) -> Tuple[Optional[str], Dict[str, Any]]:
        target = locate_suggestion(issue)
        if target is None:
            out.reason = QUOTE_MISSING
            return None, {}
        out.system_prompt = self.system_prompt
        finding = _Finding(issue, target, threads.issue_json(issue),
                           review_suggest.others_in_paragraph(issue, run["issues"], target),
                           plan_rulings.with_rulings(threads.decisions_from_other_threads(self.run_id, run, issue["id"]),
                                                     str((run.get("run") or {}).get("target") or ""),
                                                     endpoint_history_chars(self.window)))
        try:
            first = self._attempt(finding, out)
        except (RuntimeError, OSError) as e:
            if not self._shrink_window(e):
                raise
            return None, self._judge(self._attempt(finding, out), finding, out, final=True)
        fields = self._judge(first, finding, out)
        if fields or out.reason == review_suggest.PASSAGE_CHANGED or self.stop.is_set():
            return None, fields
        unanswered = first.ran_out or not first.content.strip()
        extra = (review_suggest.endpoint_notes(first.thinking, int(self.window * NOTES_SHARE * CHARS_PER_TOKEN)) if unanswered
                 else review_suggest.endpoint_retry(out.reason, first.content))
        second = self._attempt(finding, out, extra, thinking=not unanswered)
        return None, self._judge(second, finding, out, final=True)

    def _judge(self, result: CallResult, finding: _Finding, out: Outcome, final: bool = False) -> Dict[str, Any]:
        """The checked fields, or {} with why in `out.reason`."""
        if review_suggest.parse_decision(result.content) is None and result.thinking:
            # Some models leave the answer in their thinking
            spoken, result = result, CallResult()
            result.content, result.tripped, result.finish_reason = spoken.thinking, spoken.tripped, spoken.finish_reason
        checked, moved = self._check(result, finding.issue, finding.target, final)
        if moved:
            out.reason = review_suggest.PASSAGE_CHANGED
        else:
            out.reason = RAN_OUT if result.ran_out and not checked.fields else checked.problem
        return checked.fields

    def _shrink_window(self, e: BaseException) -> bool:
        """After "too long for the context": try once more, and write the rest, with a smaller window."""
        if self.notes or not is_context_length_error(e):
            return False
        self.window = int(self.window * CONTEXT_RETRY_FACTOR)
        self.notes.append(f"The endpoint rejected a suggestion call as too long for its context, so suggestions used a "
                          f"~{self.window:,}-token window. Check the endpoint's context window setting.")
        return True

    # -- what fits the window ------------------------------------------------

    def _budget(self, prompt_chars: int, target: review_suggest.Target, thinking: bool) -> _Budget:
        lo, hi = target.paragraph
        # The passage and its rewordings are as long as the author's sentences are
        rewrite = 2 * min(hi - lo, MAX_REWRITE_CHARS)
        options = review_suggest.MAX_ALTERNATIVES + 1
        least = min(len(target.text), MIN_STORY_CHARS)

        def allow(think: Optional[int]) -> Tuple[int, int, int, int]:
            return compose_allowance(self.window, prompt_chars + rewrite, 1, least, thinking=think is not None,
                                     think_tokens=think, options=options)

        out_tokens, think_tokens, _, story_chars = allow(None)
        if thinking:
            for considered in COMPOSE_OPTION_STEPS:
                out_tokens, think_tokens, full, story_chars = allow(compose_think_tokens(1, considered))
                if think_tokens >= full and story_chars >= min(len(target.text), STORY_FLOOR_CHARS):
                    break
            if think_tokens < COMPOSE_MIN_THINK_TOKENS:
                return self._budget(prompt_chars, target, thinking=False)
        return _Budget(out_tokens + estimate_tokens(rewrite) + think_tokens, think_tokens if thinking else 0,
                       max(0, story_chars))

    def _message(self, finding: _Finding, extra: str, thinking: bool) -> Tuple[str, _Budget]:
        """The message with as much story as fits: the chapter or a window around the passage, and
        earlier chapters only beside a whole chapter. Context files go when they leave no room for it."""
        target, bare = finding.target, review_suggest.StoryContext(goal=self.context.goal)
        for context in (review_suggest.StoryContext(self.context.goal, self.context.context_text), bare):
            base = finding.prompt(context, "", extra)
            budget = self._budget(len(self.system_prompt) + len(base), target, thinking)
            if budget.story_chars >= min(len(target.text), MIN_STORY_CHARS):
                break
        story = review_suggest.story_around(target, budget.story_chars)
        references = self.context.reference_text
        if references and len(target.text) + len(references) <= budget.story_chars:
            context = review_suggest.StoryContext(context.goal, context.context_text, references)
        message = finding.prompt(context, story, extra)
        budget.max_tokens = min(budget.max_tokens,
                                completion_headroom(self.window, len(self.system_prompt) + len(message)))
        return message, budget

    # -- the call ------------------------------------------------------------

    def _attempt(self, finding: _Finding, out: Outcome, extra: str = "", thinking: bool = True) -> CallResult:
        message, budget = self._message(finding, extra, thinking)
        result = CallResult()
        with self._turn():
            out.calls.append((message, result))
            started = time.monotonic()
            try:
                self._stream(finding, message, budget, result)
            except (RuntimeError, OSError, ValueError) as e:
                error = self._readable(e)
                result.tripped = result.tripped or f"call failed: {safe_error(error, log=False)}"
                raise error
            finally:
                result.duration = result.duration or time.monotonic() - started
                out.model = self._model_name()
        return result

    def _model_name(self) -> str:
        for name in (getattr(self.client, "last_model_used", None), getattr(self.client, "model", None)):
            if isinstance(name, str) and name:
                return name
        return ""

    def _readable(self, e: Exception) -> Exception:
        """The error as the author may see it: without the key, which a server can repeat in its answer,
        and not as the file error that an HTTP error counts as."""
        key = getattr(self.client, "api_key", None)
        leaks = isinstance(key, str) and len(key) >= 4 and key in str(e)
        text = str(e).replace(key, "[key]") if leaks else str(e)
        if leaks or (isinstance(e, OSError) and not isinstance(e, TimeoutError)):
            return RuntimeError(text)
        return e

    @contextmanager
    def _turn(self) -> Iterator[None]:
        """Hold the endpoint's queue slot for one call."""
        ticket, deadline = endpoint_queue.take(self.queue_key), time.monotonic() + MAX_WAIT_S
        try:
            while not endpoint_queue.try_acquire(ticket):
                if self.stop.wait(POLL_SECONDS):
                    raise CutOff("stopped")
                if time.monotonic() > deadline:
                    raise CutOff(f"the endpoint was busy with other requests for {int(MAX_WAIT_S // 60)} minutes")
            if self.stop.is_set():
                raise CutOff("stopped")
            yield
        finally:
            endpoint_queue.release(ticket)

    def _guard(self, finding: _Finding, budget: _Budget) -> ThinkingGuard:
        target = finding.target
        detector = RepetitionDetector(
            target_chapter_text=target.text, echo_limit=COMPOSE_ECHO_RATIO_LIMIT,
            quoted_sentences=[target.text[slice(*target.paragraph)]], cycle_limit=5, list_limit=4,
            input_text=finding.issue_text)
        return ThinkingGuard(detector, max_chars=int(budget.think_tokens * CHARS_PER_TOKEN),
                             max_seconds=budget.think_seconds)

    def _stream(self, finding: _Finding, message: str, budget: _Budget, result: CallResult) -> None:
        """Run the call on a thread of its own: an endpoint can be silent for minutes while it reads
        the prompt, and Stop must not wait for it."""
        timeout_s, over = budget.think_seconds + ANSWER_SECONDS, threading.Event()
        ended: "queue.Queue[Optional[Exception]]" = queue.Queue()
        events = stream_model_call(
            self.client, self.system_prompt, message, result, max_tokens=budget.max_tokens, temperature=TEMPERATURE,
            reasoning="low" if budget.think_tokens else "off", stop_event=over, guard=self._guard(finding, budget),
            timeout_s=timeout_s)

        def pump() -> None:
            try:
                for _ in events:
                    pass
                ended.put(None)
            except (KeyError, IndexError, TypeError, AttributeError) as e:
                ended.put(RuntimeError(f"the endpoint's answer could not be read ({type(e).__name__})"))
            except Exception as e:  # handed to the worker, which raises it
                ended.put(e)

        threading.Thread(target=pump, name="suggest-endpoint", daemon=True).start()
        deadline = time.monotonic() + timeout_s + ANSWER_GRACE_SECONDS
        try:
            self._wait(ended, deadline)
        finally:
            over.set()  # ends an abandoned call at its next token

    def _wait(self, ended: "queue.Queue[Optional[Exception]]", deadline: float) -> None:
        while True:
            try:
                error = ended.get(timeout=POLL_SECONDS)
            except queue.Empty:
                if self.stop.is_set():
                    raise CutOff("stopped")
                if time.monotonic() > deadline:
                    raise TimeoutError("the endpoint did not finish in time")
                continue
            if error is not None:
                raise error
            if self.stop.is_set():
                raise CutOff("stopped")
            return
