"""One paid step per name: a request that waits takes the holder's result or failure.

The holder runs under `held_lock(name)` with an attempt row for `attempt`. A waiter reuses
whatever the holder saved; when the holder failed after the call was metered, the waiter
raises the same failure through `restore` without calling the model again.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import TypeVar

from app.gateway.billing import observe_usage
from app.persistence import paid_attempts
from app.persistence.locking import NamedLockTimeout, held_lock
from app.shared.logger import get_logger

logger = get_logger(__name__)

T = TypeVar("T")

# An attempt row with no outcome and a free lock: the holder ended without recording what it paid.
INTERRUPTED = "The earlier request ended without a result. Please try again"


def share_attempt(
    name: str,
    attempt: str,
    *,
    reuse: Callable[[], T | None],
    run: Callable[[], T],
    describe: Callable[[BaseException], str],
    restore: Callable[[str], BaseException],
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
                _finish_attempt(
                    attempt,
                    attempt_id,
                    "failed" if usage.metered else None,
                    describe(exc) if usage.metered else None,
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
