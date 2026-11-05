"""Record how an image provider was invoked, for telemetry.

Providers send their HTTP calls through `traced_request`. While a `tracing()`
block is active (one image generation), each call is recorded with its
method, URL, headers, body and outcome — secrets redacted and binary/base64
payloads replaced by a size note, so the record is safe to show and to keep
in the image history. Failed calls also keep the provider's own words: an
excerpt of the error response body, or the exception message, with every
credential the trace has seen replaced by "[redacted]". Outside a tracing
block nothing is recorded.
"""
from __future__ import annotations

import contextvars
import re
import time
from contextlib import contextmanager
from typing import Any, Callable, Dict, Iterator, List, Optional
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

#: Most calls kept per generation; status polling beyond this is counted only.
MAX_CALLS = 20
#: Longest string kept verbatim in a recorded body.
MAX_STRING_CHARS = 2000
#: Longest error-response excerpt or exception message kept per call.
MAX_ERROR_CHARS = 2000
REDACTED = "[redacted]"
#: Shorter values are too generic to redact by value (they would mangle text).
_MIN_SECRET_CHARS = 6

_SECRET_HEADERS = {"authorization", "proxy-authorization", "x-goog-api-key", "x-api-key", "api-key", "cookie"}
_SECRET_PARAMS = {"key", "api_key", "apikey", "token", "access_token", "auth", "signature", "sig"}
_SECRET_FIELD_RE = re.compile(r"(api[_-]?key|secret|password|token|authorization)", re.IGNORECASE)
# Base64 has no spaces (line breaks at most), so long prose never matches.
_BASE64_RE = re.compile(r"^(data:[\w/+.-]+;base64,)?[A-Za-z0-9+/=\r\n]+$")
# Credential shapes redacted even when the value was never seen: (pattern, replacement).
_TOKEN_PATTERNS = (
    (re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}"), r"\1 " + REDACTED),
    (re.compile(r"\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}"), REDACTED),
    (re.compile(r"(?i)([?&](?:key|api_key|apikey|token|access_token|auth|signature|sig)=)[^&\s'\"]+"),
     r"\1" + REDACTED),
    (re.compile(r"//[^/@\s:]+:[^/@\s]+@"), "//"),
)
_AUTH_PREFIX_RE = re.compile(r"(?i)^(bearer|basic|key|token)\s+")

_active: contextvars.ContextVar[Optional["InvocationTrace"]] = contextvars.ContextVar("invocation_trace", default=None)


def redact_headers(headers: Optional[Dict[str, Any]]) -> Dict[str, str]:
    return {
        str(k): (REDACTED if str(k).lower() in _SECRET_HEADERS else str(v))
        for k, v in (headers or {}).items()
    }


def redact_url(url: str) -> str:
    """Drop credentials embedded in the URL (user:pass@ or key-like query params)."""
    parts = urlsplit(url)
    netloc = parts.netloc.rsplit("@", 1)[-1]
    query = urlencode([
        (k, REDACTED if k.lower() in _SECRET_PARAMS else v)
        for k, v in parse_qsl(parts.query, keep_blank_values=True)
    ])
    return urlunsplit((parts.scheme, netloc, parts.path, query, parts.fragment))


def _summarize_string(value: str) -> str:
    if len(value) <= MAX_STRING_CHARS:
        return value
    if _BASE64_RE.match(value[:4096]):
        kind = value.split(";", 1)[0][5:] if value.startswith("data:") else "base64"
        return f"<{kind} data, {len(value)} chars>"
    return value[:MAX_STRING_CHARS] + f"… <{len(value) - MAX_STRING_CHARS} more chars>"


def summarize_payload(value: Any, depth: int = 0) -> Any:
    """JSON-safe copy of a request body: secrets redacted, binary/base64 summarized."""
    if depth > 12:
        return "<nested too deep>"
    if isinstance(value, (bytes, bytearray, memoryview)):
        return f"<{len(value)} bytes>"
    if isinstance(value, str):
        return _summarize_string(value)
    if isinstance(value, dict):
        return {
            str(k): (REDACTED if _SECRET_FIELD_RE.search(str(k)) else summarize_payload(v, depth + 1))
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [summarize_payload(v, depth + 1) for v in value]
    if value is None or isinstance(value, (bool, int, float)):
        return value
    return f"<{type(value).__name__}>"


def _file_size(content: Any) -> Optional[int]:
    if isinstance(content, (bytes, bytearray)):
        return len(content)
    getbuffer = getattr(content, "getbuffer", None)
    if callable(getbuffer):
        return getbuffer().nbytes
    return None


def summarize_files(files: Any) -> Dict[str, Any]:
    """`requests` multipart files → {field: {filename, content_type, bytes}}."""
    items = files.items() if isinstance(files, dict) else (files or [])
    out: Dict[str, Any] = {}
    for field, spec in items:
        spec = spec if isinstance(spec, (tuple, list)) else (None, spec)
        out[str(field)] = {
            "filename": spec[0] if len(spec) > 0 else None,
            "content_type": spec[2] if len(spec) > 2 else None,
            "bytes": _file_size(spec[1]) if len(spec) > 1 else None,
        }
    return out


def _redact_patterns(text: str) -> str:
    for pattern, replacement in _TOKEN_PATTERNS:
        text = pattern.sub(replacement, text)
    return text


def _secret_values(value: Any, depth: int = 0) -> List[str]:
    """Every string under a secret-looking key, at any depth."""
    if depth > 8:
        return []
    if isinstance(value, list):
        return [s for v in value for s in _secret_values(v, depth + 1)]
    if not isinstance(value, dict):
        return []
    found: List[str] = []
    for k, v in value.items():
        if isinstance(v, str) and (_SECRET_FIELD_RE.search(str(k)) or str(k).lower() in _SECRET_PARAMS):
            found.append(v)
        else:
            found.extend(_secret_values(v, depth + 1))
    return found


def _request_secrets(url: str, kwargs: Dict[str, Any]) -> List[str]:
    """Credential values a request carries (headers, query, body, URL userinfo)."""
    found: List[str] = []
    for k, v in (kwargs.get("headers") or {}).items():
        if str(k).lower() in _SECRET_HEADERS and isinstance(v, str):
            found += [v, _AUTH_PREFIX_RE.sub("", v)]
    parts = urlsplit(url)
    found += [v for k, v in parse_qsl(parts.query) if k.lower() in _SECRET_PARAMS]
    if parts.password:
        found.append(parts.password)
    for key in ("params", "json", "data"):
        found += _secret_values(kwargs.get(key))
    return found


class InvocationTrace:
    """HTTP calls made during one generation, oldest first."""

    def __init__(self) -> None:
        self.calls: List[Dict[str, Any]] = []
        self.dropped = 0
        # Credential values seen in this generation; never serialized.
        self._secrets: set = set()

    def add_secrets(self, values: Any) -> None:
        for v in values or ():
            if isinstance(v, str) and len(v.strip()) >= _MIN_SECRET_CHARS:
                self._secrets.add(v.strip())

    def redact(self, text: str) -> str:
        """`text` with every known credential and credential-shaped token redacted."""
        for secret in sorted(self._secrets, key=len, reverse=True):
            text = text.replace(secret, REDACTED)
        return _redact_patterns(text)

    def record(self, entry: Dict[str, Any]) -> None:
        if len(self.calls) >= MAX_CALLS:
            self.dropped += 1
            return
        self.calls.append(entry)

    def as_dict(self) -> Dict[str, Any]:
        return {"calls": self.calls, "omitted_calls": self.dropped}


def redact_text(text: str) -> str:
    """Redact credentials from free text (error messages, response bodies),
    including every value the active trace has seen."""
    trace = _active.get()
    return trace.redact(text) if trace is not None else _redact_patterns(text)


def _excerpt(text: str, limit: int = MAX_ERROR_CHARS) -> str:
    text = text.strip()
    return text if len(text) <= limit else text[:limit] + f"… <{len(text) - limit} more chars>"


def _error_body(resp: Any) -> Optional[str]:
    """Excerpt of a failed response's body: the provider's own explanation."""
    text = getattr(resp, "text", None)
    if not isinstance(text, str) or not text.strip():
        return None
    if len(text) > MAX_STRING_CHARS and _BASE64_RE.match(text[:4096]):
        return f"<{len(text)} chars of binary/base64 data>"
    return _excerpt(text)


@contextmanager
def tracing() -> Iterator[InvocationTrace]:
    trace = InvocationTrace()
    token = _active.set(trace)
    try:
        yield trace
    finally:
        _active.reset(token)


def _request_entry(method: str, url: str, kwargs: Dict[str, Any]) -> Dict[str, Any]:
    entry: Dict[str, Any] = {"method": method, "url": redact_url(url)}
    if kwargs.get("headers"):
        entry["headers"] = redact_headers(kwargs["headers"])
    if kwargs.get("params"):
        entry["params"] = summarize_payload(dict(kwargs["params"]))
    if kwargs.get("json") is not None:
        entry["json"] = summarize_payload(kwargs["json"])
    if kwargs.get("data") is not None:
        entry["data"] = summarize_payload(kwargs["data"])
    if kwargs.get("files"):
        entry["files"] = summarize_files(kwargs["files"])
    if kwargs.get("timeout") is not None:
        entry["timeout"] = summarize_payload(kwargs["timeout"])
    return entry


def traced_request(send: Callable[..., Any], method: str, url: str, **kwargs: Any) -> Any:
    """Call `send(url, **kwargs)`; when tracing, record the request and its outcome."""
    trace = _active.get()
    if trace is None:
        return send(url, **kwargs)
    trace.add_secrets(_request_secrets(url, kwargs))
    entry = _request_entry(method, url, kwargs)
    started = time.perf_counter()
    try:
        resp = send(url, **kwargs)
    except Exception as e:
        entry.update(error=type(e).__name__, error_message=trace.redact(_excerpt(str(e))),
                     duration_s=round(time.perf_counter() - started, 3))
        trace.record(entry)
        raise
    entry["duration_s"] = round(time.perf_counter() - started, 3)
    status = getattr(resp, "status_code", None)
    entry["status"] = status if isinstance(status, int) else None
    headers = getattr(resp, "headers", None)
    ctype = headers.get("content-type") if isinstance(headers, dict) or hasattr(headers, "lower_items") else None
    if isinstance(ctype, str):
        entry["response_content_type"] = ctype
    if isinstance(status, int) and status >= 400:
        body = _error_body(resp)
        if body:
            entry["response_body"] = trace.redact(body)
    trace.record(entry)
    return resp


def record_manual(method: str, url: str, **details: Any) -> None:
    """Record a call made without `requests` (e.g. urllib), when tracing."""
    trace = _active.get()
    if trace is not None:
        trace.record({"method": method, "url": redact_url(url), **summarize_payload(details)})
