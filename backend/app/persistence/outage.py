"""In-process retry queue for database writes interrupted by a database outage."""

from __future__ import annotations

import logging
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass

from botocore.exceptions import BotoCoreError
from sqlalchemy.exc import (
    DBAPIError,
    IntegrityError,
    InterfaceError,
    OperationalError,
    ProgrammingError,
)
from sqlalchemy.exc import TimeoutError as PoolTimeoutError

from app.persistence.data_api import DataApiError, DataApiUnavailableError

logger = logging.getLogger(__name__)

RETRY_SECONDS = 1.0

_PERMANENT_SQLALCHEMY_ERRORS = (IntegrityError, ProgrammingError)
_TRANSIENT_SQLALCHEMY_ERRORS = (OperationalError, InterfaceError, PoolTimeoutError)


class TaskStoreUnavailableError(RuntimeError):
    """The task store could not be read or written; callers must retry or reconcile, not treat it as missing."""


@dataclass(frozen=True)
class _PendingWrite:
    label: str
    job: Callable[[], object]


_lock = threading.Lock()
_queue: deque[_PendingWrite] = deque()
_worker: threading.Thread | None = None


def is_database_outage(error: BaseException | None) -> bool:
    """Whether an error means the database is temporarily unreachable.

    Callers wrap driver errors, so the whole ``__cause__`` and ``__context__`` chain
    counts. Constraint, programming, statement, and other permanent errors return
    False because retrying them cannot succeed.
    """
    seen: set[int] = set()
    current = error
    task_store_unavailable = False
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, _PERMANENT_SQLALCHEMY_ERRORS):
            return False
        if isinstance(current, _TRANSIENT_SQLALCHEMY_ERRORS):
            return True
        if isinstance(current, DBAPIError) and current.connection_invalidated:
            return True
        if isinstance(current, DataApiUnavailableError):
            return True
        if isinstance(current, DataApiError):
            return False
        if isinstance(current, BotoCoreError):
            return True
        if isinstance(current, TaskStoreUnavailableError):
            task_store_unavailable = True
        current = current.__cause__ if current.__cause__ is not None else current.__context__
    return task_store_unavailable


def settle(job: Callable[[], object], label: str) -> bool:
    """Run a database write now, or queue it while the database is unavailable.

    Returns True when the write completed during this call and False when it was
    queued behind earlier pending writes. A job may run more than once after an
    ambiguous failure, so it must be idempotent. ``label`` identifies the write in
    error logs.
    """
    with _lock:
        if _queue:
            _queue.append(_PendingWrite(label, job))
            return False

    try:
        job()
    except Exception as error:
        if not is_database_outage(error):
            raise
        with _lock:
            _queue.append(_PendingWrite(label, job))
            _start_worker_locked()
        return False
    return True


def _start_worker_locked() -> None:
    global _worker
    if _worker is not None and _worker.is_alive():
        return
    worker = threading.Thread(target=_drain, name="database-outage-retry", daemon=True)
    _worker = worker
    worker.start()


def _drain() -> None:
    global _worker
    while True:
        with _lock:
            if not _queue:
                _worker = None
                return
            pending = _queue[0]
        try:
            pending.job()
        except Exception as error:
            if is_database_outage(error):
                time.sleep(RETRY_SECONDS)
                continue
            logger.error("Queued database write %s failed", pending.label, exc_info=True)
        with _lock:
            if _queue and _queue[0] is pending:
                _queue.popleft()
