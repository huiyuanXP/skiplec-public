from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from typing import Any

SENSITIVE_HEADER_SUBSTRINGS: tuple[str, ...] = (
    "authorization",
    "cookie",
    "x-api-key",
    "token",
)

# Logger prefixes whose errors are operational (LLM/transcription failures),
# not bugs. Drop them from Sentry alerts; they remain in log files.
IGNORED_LOGGER_PREFIXES: tuple[str, ...] = (
    "app.llm.",
    "app.note_generation.",
    "app.transcription.",
)

# Keyword substrings that mark an error as LLM-operational regardless of logger
IGNORED_ERROR_KEYWORDS: tuple[str, ...] = (
    "error code: 4",  # 400/401/403/404/429 from LLM providers
    "error code: 5",  # 500/502/503 from LLM providers
    "multi-modal messages",  # Model doesn't support vision
    "streaming error",
    "rate limit",
    "context length exceeded",
    "content management policy",
)

# Keyword substrings that mark an error as expected user behavior.
# Keep these in Sentry for visibility, but prevent alert spam.
DEMOTED_ERROR_KEYWORDS: tuple[str, ...] = (
    "model is not available",
)


def _iter_event_texts(event: Mapping[str, Any]) -> Iterable[str]:
    message = event.get("message")
    if isinstance(message, str) and message:
        yield message

    logentry = event.get("logentry")
    if isinstance(logentry, Mapping):
        log_message = logentry.get("message")
        if isinstance(log_message, str) and log_message:
            yield log_message

    exception = event.get("exception")
    if not isinstance(exception, Mapping):
        return

    values = exception.get("values")
    if not isinstance(values, list):
        return

    for exc in values:
        if not isinstance(exc, Mapping):
            continue
        for key in ("value", "type"):
            v = exc.get(key)
            if isinstance(v, str) and v:
                yield v


def _contains_any_keyword(texts: Iterable[str], keywords: tuple[str, ...]) -> bool:
    for text in texts:
        lowered = text.lower()
        for kw in keywords:
            if kw in lowered:
                return True
    return False


def should_drop_event(event: Mapping[str, Any]) -> bool:
    logger_name = event.get("logger")
    if isinstance(logger_name, str) and logger_name:
        if any(logger_name.startswith(p) for p in IGNORED_LOGGER_PREFIXES):
            return True

    return _contains_any_keyword(_iter_event_texts(event), IGNORED_ERROR_KEYWORDS)


def should_demote_event(event: Mapping[str, Any]) -> bool:
    return _contains_any_keyword(_iter_event_texts(event), DEMOTED_ERROR_KEYWORDS)


def _scrub_headers(headers: Any) -> Any:
    if not isinstance(headers, Mapping):
        return headers

    def scrub_value(key: str, value: Any) -> Any:
        lowered = key.lower()
        if any(s in lowered for s in SENSITIVE_HEADER_SUBSTRINGS):
            return "[Filtered]"
        return value

    return {k: scrub_value(str(k), v) for k, v in headers.items()}


_SHARE_PARAMETER = re.compile(r"(?:token|share_id)(?:_\d+)?")
_TOKEN_VALUE = r"(?:[A-Za-z0-9_-]{43}|[a-fA-F0-9]{64})(?![A-Za-z0-9_-])"
_SHARE_PATH_PREFIX = r"(?:/|%2F|%252F)shared(?:/|%2F|%252F)"
_SHARE_CREDENTIAL = re.compile(
    rf"""(?P<prefix>{_SHARE_PATH_PREFIX}|['"]{_SHARE_PARAMETER.pattern}['"]\s*:\s*['"]|\b{_SHARE_PARAMETER.pattern}\s*[=:]\s*['"]?){_TOKEN_VALUE}""",
    re.IGNORECASE,
)
_SOURCE_PATH_FIELDS = frozenset({"abs_path", "filename", "module"})


def redact_share_credentials(value: str) -> str:
    """Replace share tokens in plain URLs, encoded redirects and credential fields."""
    return _SHARE_CREDENTIAL.sub(r"\g<prefix>[token]", value)


def _strip_frame_locals(value: Any) -> Any:
    # Local variable values can carry credentials under any name (including
    # nested SDK kwargs), while frames retain module, function and line info.
    if isinstance(value, Mapping):
        return {
            key: _strip_frame_locals(item)
            for key, item in value.items()
            if key != "vars"
        }
    if isinstance(value, (list, tuple)):
        return [_strip_frame_locals(item) for item in value]
    return value


def _scrub_share_links(value: Any) -> Any:
    # Sentry also copies URLs into spans, breadcrumbs and exception messages.
    if isinstance(value, str):
        return redact_share_credentials(value)
    if isinstance(value, Mapping):
        scrubbed: dict[Any, Any] = {}
        for key, item in value.items():
            name = str(key)
            if name in _SOURCE_PATH_FIELDS:
                scrubbed[key] = item
            elif _SHARE_PARAMETER.fullmatch(name):
                scrubbed[key] = "[token]"
            else:
                scrubbed[key] = _scrub_share_links(item)
        return scrubbed
    if isinstance(value, (list, tuple)):
        return [_scrub_share_links(item) for item in value]
    return value


def scrub_pii(event: Mapping[str, Any]) -> dict[str, Any]:
    new_event: dict[str, Any] = _scrub_share_links(_strip_frame_locals(event))

    request = new_event.get("request")
    if not isinstance(request, Mapping):
        return new_event

    headers = request.get("headers")
    if headers is None:
        return new_event

    new_request = dict(request)
    new_request["headers"] = _scrub_headers(headers)
    new_event["request"] = new_request
    return new_event


def sentry_before_send(event: Mapping[str, Any], hint: Any) -> dict[str, Any] | None:
    if should_drop_event(event):
        return None

    new_event: dict[str, Any] = dict(event)

    if should_demote_event(new_event):
        new_event["level"] = "info"
        fingerprint = list(new_event.get("fingerprint") or [])
        fingerprint.append("demoted-user-error")
        new_event["fingerprint"] = fingerprint

    return scrub_pii(new_event)

