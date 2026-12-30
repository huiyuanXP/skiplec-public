"""
Centralised error capture utilities.

Every except block should use capture_error() instead of calling
sentry_sdk.capture_exception() directly. This couples Sentry capture with
the message extraction in one call, making silent exception swallowing harder.

Usage:
    from app.core.errors import capture_error

    try:
        ...
    except Exception as exc:
        message = capture_error(exc, context="task-name")
        raise HTTPException(status_code=500, detail=message)
"""

from __future__ import annotations

import sentry_sdk


def to_message(exc: BaseException) -> str:
    """Return a display-safe message string from any exception."""
    return str(exc) if str(exc) else "An unexpected error occurred"


def capture_error(exc: BaseException, *, context: str | None = None) -> str:
    """
    Capture *exc* in Sentry and return a display-safe message string.

    Args:
        exc:     The exception to capture.
        context: Optional short label added as a Sentry tag so you can
                 filter by call-site in the dashboard.

    Returns:
        A human-readable error message safe for API responses/logs.
    """
    with sentry_sdk.push_scope() as scope:
        if context:
            scope.set_tag("context", context)
        sentry_sdk.capture_exception(exc)
    return to_message(exc)
