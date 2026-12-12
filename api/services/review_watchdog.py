"""Watchdogs for harness review runs (design 10.3).

Margin can't cut a harness's thinking mid-stream, but it can bound the run. A watchdog is fed
the run's events (tool calls, streamed text, recorded issues) and, when polled, names the
first limit the run has broken. The caller stops the process through its `stop_event` and
keeps everything recorded so far.
"""
from __future__ import annotations

import json
import time
from dataclasses import dataclass, fields
from typing import Any, Callable, Dict, Optional, Set

# Defaults, overridable per workspace settings: `review_watchdogs: {wall_clock_s, ...}`, and per
# harness under `review_watchdogs: {"<harness id>": {...}}`
WALL_CLOCK_S = 15 * 60.0           # one review run
NO_PROGRESS_S = 4 * 60.0           # no tool call, recorded issue or output text
REPEAT_TOOL_LIMIT = 3              # the same tool with the same arguments, more than this many times
OUTPUT_CHARS_WITHOUT_ISSUE = 20_000  # streamed answer text while nothing has been recorded
CONTINUE_WALL_CLOCK_S = 5 * 60.0   # a Continue turn ("Finish recording, then stop.")


@dataclass
class WatchdogLimits:
    wall_clock_s: float = WALL_CLOCK_S
    no_progress_s: float = NO_PROGRESS_S
    repeat_tool_limit: int = REPEAT_TOOL_LIMIT
    output_chars: int = OUTPUT_CHARS_WITHOUT_ISSUE

    def poll_interval(self) -> float:
        """How often the event loop should poll: often enough for the shortest time limit."""
        return max(0.02, min(1.0, self.wall_clock_s / 8, self.no_progress_s / 8))

    def to_dict(self) -> Dict[str, Any]:
        return {f.name: getattr(self, f.name) for f in fields(self)}


def _positive(value: Any, cast: Callable[[Any], Any]) -> Optional[Any]:
    try:
        number = cast(value)
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def watchdog_limits(settings: Dict[str, Any], harness_id: Optional[str] = None,
                    wall_clock_s: Optional[float] = None) -> WatchdogLimits:
    """Defaults, then `settings.review_watchdogs`, then its per-harness entry; `wall_clock_s`
    replaces the default wall clock (Continue turns use a shorter one) unless settings set it."""
    limits = WatchdogLimits()
    if wall_clock_s is not None:
        limits.wall_clock_s = wall_clock_s
    raw = settings.get("review_watchdogs") if isinstance(settings, dict) else None
    if not isinstance(raw, dict):
        return limits
    layers = [raw]
    if harness_id and isinstance(raw.get(harness_id), dict):
        layers.append(raw[harness_id])
    for layer in layers:
        for f in fields(WatchdogLimits):
            cast = int if f.type in (int, "int") else float
            value = _positive(layer.get(f.name), cast)
            if value is not None:
                setattr(limits, f.name, value)
    return limits


def _tool_signature(event: Dict[str, Any]) -> str:
    params = event.get("parameters")
    try:
        args = json.dumps(params, sort_keys=True, default=str) if params is not None else ""
    except (TypeError, ValueError):
        args = str(params)
    return f"{event.get('tool') or 'tool'}|{args or event.get('detail') or ''}"


class HarnessWatchdog:
    """Tracks one harness run and reports the first limit it breaks (or None)."""

    def __init__(self, limits: WatchdogLimits, clock: Callable[[], float] = time.monotonic):
        self.limits = limits
        self._clock = clock
        self.started = clock()
        self.last_progress = self.started
        self.output_chars = 0
        self.recorded = 0
        # Findings are recorded through the MCP bridge; without it they arrive as a JSON fence in the
        # answer text, so "text without a recorded finding" says nothing and its limit is not applied.
        self.bridge = True
        self._calls: Dict[str, int] = {}
        self._open: Set[str] = set()
        self._repeat: Optional[str] = None
        self.tripped: Optional[str] = None

    def progress(self) -> None:
        self.last_progress = self._clock()

    def on_output(self, text: str) -> None:
        if text:
            self.output_chars += len(text)
            self.progress()

    def on_thinking(self, text: str) -> None:
        if text:
            self.progress()

    def on_tool(self, event: Dict[str, Any]) -> None:
        """Count each invocation once: at its `running` event, or at `done` when none came first."""
        sig = _tool_signature(event)
        state = event.get("state", "done")
        self.progress()
        if state == "running":
            self._open.add(sig)
        elif sig in self._open:
            self._open.discard(sig)
            return
        self._calls[sig] = self._calls.get(sig, 0) + 1
        if self._calls[sig] > self.limits.repeat_tool_limit and self._repeat is None:
            self._repeat = str(event.get("tool") or "a tool")

    def on_recorded(self, count: int) -> None:
        if count > self.recorded:
            self.recorded = count
            self.progress()

    def check(self) -> Optional[str]:
        """The reason to stop now, or None. Sticky: once tripped it keeps its first reason."""
        if self.tripped:
            return self.tripped
        now = self._clock()
        reason = None
        if now - self.started > self.limits.wall_clock_s:
            reason = f"stopped after {_duration(self.limits.wall_clock_s)} (run time limit)"
        elif self._repeat:
            reason = (f"called {self._repeat} with the same arguments more than "
                      f"{self.limits.repeat_tool_limit} times")
        elif self.bridge and self.recorded == 0 and self.output_chars > self.limits.output_chars:
            reason = (f"wrote {self.output_chars:,} characters of text without recording a finding "
                      f"(limit {self.limits.output_chars:,})")
        elif now - self.last_progress > self.limits.no_progress_s:
            reason = f"no progress for {_duration(self.limits.no_progress_s)}"
        self.tripped = reason
        return reason

    def guard_info(self) -> Dict[str, Any]:
        """Telemetry `guard` field for the run (design 11.1)."""
        return {"tripped": bool(self.tripped), "reason": self.tripped, "retried": False,
                "salvaged": self.recorded, "source": "harness_watchdog", "limits": self.limits.to_dict()}


def _duration(seconds: float) -> str:
    if seconds >= 60:
        minutes = seconds / 60
        return f"{minutes:g} minute{'s' if minutes != 1 else ''}"
    return f"{seconds:g} seconds"
