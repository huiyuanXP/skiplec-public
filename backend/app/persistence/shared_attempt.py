"""One paid step per name: a request that waits takes the holder's result or failure.

The holder runs under `held_lock(name)` with an attempt row for `attempt`. A waiter reuses
whatever the holder saved; when the holder failed after the call was metered, or with an error
in `shared_errors`, the waiter raises the same failure through `restore` without calling the
model again.
"""

from __future__ import annotations

import json
import time
from collections.abc import Callable, Mapping
from typing import TypeVar

from fastapi import HTTPException

from app.gateway.billing import observe_usage
from app.gateway.errors import GatewayError
from app.persistence import paid_attempts
from app.persistence.locking import NamedLockTimeout, held_lock
from app.shared.logger import get_logger

logger = get_logger(__name__)

T = TypeVar("T")

# An attempt row with no outcome and a free lock: the holder ended without recording what it paid.
INTERRUPTED = "The earlier request ended without a result. Please try again"


def describe_failure(exc: BaseException, known: Mapping[str, type[BaseException]]) -> str:
    """A JSON record of the failure, so a waiting request can raise the same error."""
    if isinstance(exc, GatewayError):
        return json.dumps(
            {
                "kind": "gateway",
                "status": exc.status_code,
                "code": exc.code,
                "message": exc.message,
                "call_id": exc.call_id,
                "reached_upstream": exc.reached_upstream,
            }
        )
    name = type(exc).__name__
    return json.dumps(
        {
            "kind": "known" if name in known else "unknown",
            "type": name,
            "message": str(exc),
        }
    )


def restore_failure(text: str, known: Mapping[str, type[BaseException]]) -> BaseException:
    """Rebuild the failure `describe_failure` recorded; plain text is an interrupted holder."""
    try:
        payload = json.loads(text)
    except ValueError:
        payload = None
    if not isinstance(payload, dict):
        return HTTPException(status_code=503, detail=text)
    if payload.get("kind") == "gateway":
        error = GatewayError(
            str(payload.get("message", "")),
            call_id=payload.get("call_id"),
            status_code=int(payload.get("status", 502)),
        )
        error.code = str(payload.get("code", error.code))
        error.reached_upstream = bool(payload.get("reached_upstream", True))
        return error
    message = str(payload.get("message", text))
    error_type = known.get(str(payload.get("type")))
    if error_type is None:
        return RuntimeError(message)
    return error_type(message)


def attempt_running(name: str, attempt: str) -> bool:
    """True while a holder is running this attempt; an abandoned row has a free lock."""
    current = paid_attempts.read_attempt(attempt)
    if current is None or current.outcome is not None:
        return False
    try:
        with held_lock(name, wait=False):
            return False
    except NamedLockTimeout:
        return True


def share_attempt(
    name: str,
    attempt: str,
    *,
    reuse: Callable[[], T | None],
    run: Callable[[], T],
    describe: Callable[[BaseException], str],
    restore: Callable[[str], BaseException],
    shared_errors: tuple[type[BaseException], ...] = (),
) -> T:
    """Return the holder's stored result, share its failure, or run and publish the result."""
    prior_id = _prior_attempt_id(attempt, name)
    with held_lock(name):
        reusable = reuse()
        if reusable is not None:
            return reusable
        current = paid_attempts.read_attempt(attempt)
        overlap = current if current is not None and current.attempt_id != prior_id else None
        if overlap is not None:
            if overlap.outcome == "failed":
                raise restore(overlap.failure or INTERRUPTED)
            if overlap.outcome is None:
                raise restore(INTERRUPTED)
        attempt_id = paid_attempts.start_attempt(attempt)
        with observe_usage() as usage:
            try:
                result = run()
            except BaseException as exc:
                shared = usage.metered or isinstance(exc, shared_errors)
                _finish_attempt(
                    attempt,
                    attempt_id,
                    "failed" if shared else None,
                    describe(exc) if shared else None,
                )
                raise
        _finish_attempt(attempt, attempt_id, "succeeded")
        return result


def _prior_attempt_id(attempt: str, lock_name: str) -> str | None:
    """Identify an attempt that ended before arrival, including an abandoned pending row."""
    arrived = paid_attempts.read_attempt(attempt)
    if arrived is None:
        return None
    if arrived.outcome is None:
        # A pending row whose lock is free belongs to a holder that never recorded an outcome.
        try:
            with held_lock(lock_name, wait=False):
                if paid_attempts.read_attempt(attempt) != arrived:
                    return None
        except NamedLockTimeout:
            return None
    return arrived.attempt_id


def _finish_attempt(attempt: str, attempt_id: str, outcome: str | None, failure: str | None = None) -> None:
    """Keep the lock through brief storage outages so waiters can see the paid outcome."""
    for remaining in (2, 1, 0):
        try:
            if outcome is None:
                paid_attempts.clear_attempt(attempt, attempt_id)
            else:
                paid_attempts.record_outcome(attempt, attempt_id, outcome, failure)
            return
        except Exception:
            if not remaining:
                logger.error("Failed to finish paid attempt %s", attempt_id, exc_info=True)
                return
            time.sleep(0.05)
