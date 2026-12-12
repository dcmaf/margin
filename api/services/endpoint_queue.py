"""Per-endpoint request queue (design 8.4): local endpoints usually serve one request at a time,
so endpoint thread turns (and their summary calls) take turns, first come first served.

Every endpoint caller goes through it: review runs, promote and bridge-suggestion calls,
Simple Assist edit/chat, and thread turns. A caller takes a ticket, polls `try_acquire` (reporting `position` while it waits) and always
calls `release`, which frees the endpoint or gives the ticket up. Nothing here is bound to an
event loop, so it works from any request handler or thread.
"""
from __future__ import annotations

import asyncio
import itertools
import threading
from dataclasses import dataclass
from typing import Any, AsyncIterator, Awaitable, Callable, Dict, Mapping, Set

POLL_SECONDS = 0.2


@dataclass
class Ticket:
    key: str
    number: int
    acquired: bool = False
    released: bool = False


class _Line:
    def __init__(self) -> None:
        self.counter = itertools.count()
        self.serving = 0
        self.busy = False
        self.abandoned: Set[int] = set()


class EndpointQueue:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._lines: Dict[str, _Line] = {}

    def _line(self, key: str) -> _Line:
        line = self._lines.get(key)
        if line is None:
            line = self._lines[key] = _Line()
        return line

    @staticmethod
    def _skip_abandoned(line: _Line) -> None:
        while line.serving in line.abandoned:
            line.abandoned.discard(line.serving)
            line.serving += 1

    def take(self, key: str) -> Ticket:
        with self._lock:
            return Ticket(key, next(self._line(key).counter))

    def try_acquire(self, ticket: Ticket) -> bool:
        if ticket.acquired:
            return True
        with self._lock:
            line = self._line(ticket.key)
            self._skip_abandoned(line)
            if line.serving == ticket.number and not line.busy:
                line.busy = True
                ticket.acquired = True
            return ticket.acquired

    def position(self, ticket: Ticket) -> int:
        """Requests ahead of this ticket (0 = it runs next, or is running)."""
        with self._lock:
            line = self._line(ticket.key)
            gone = sum(1 for t in line.abandoned if line.serving <= t < ticket.number)
            return max(0, ticket.number - line.serving - gone)

    def release(self, ticket: Ticket) -> None:
        with self._lock:
            if ticket.released:
                return
            ticket.released = True
            line = self._line(ticket.key)
            if ticket.acquired:
                line.busy = False
                line.serving += 1
            elif ticket.number >= line.serving:
                line.abandoned.add(ticket.number)
            self._skip_abandoned(line)


endpoint_queue = EndpointQueue()


def endpoint_key(settings: Mapping[str, Any]) -> str:
    """The queue line for the configured endpoint."""
    return str(settings.get("active_endpoint") or "default")


def queued_message(ahead: int) -> str:
    return f"Waiting for the endpoint ({ahead} request{'s' if ahead != 1 else ''} ahead)..."


async def wait_for_turn(ticket: Ticket, stop: threading.Event,
                        is_disconnected: Callable[[], Awaitable[bool]]) -> AsyncIterator[int]:
    """Wait until `ticket` holds the endpoint, yielding the number of requests ahead whenever it
    changes. Sets `stop` and returns early when the caller stops or the client goes away; the
    caller still releases the ticket."""
    last = None
    while not endpoint_queue.try_acquire(ticket):
        if stop.is_set() or await is_disconnected():
            stop.set()
            return
        ahead = endpoint_queue.position(ticket)
        if ahead != last:
            last = ahead
            yield ahead
        await asyncio.sleep(POLL_SECONDS)
