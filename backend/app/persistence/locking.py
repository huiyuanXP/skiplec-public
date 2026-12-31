"""Locks that serialize writers on one logical resource.

API workers share the database and nothing else, so `named_lock` takes a PostgreSQL
transaction-scoped advisory lock when the configured engine is PostgreSQL (directly or through
the Data API). The database releases the lock on commit or rollback. SQLite and other dialects
fall back to an in-process lock and record the reduced scope in the log.

`held_lock` holds a named lock on its own thread and database transaction for long-running work.
"""

from __future__ import annotations

import asyncio
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from contextvars import ContextVar
from typing import Any

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine
from sqlalchemy.pool import NullPool

from app.core.config import settings
from app.core.db import engine
from app.persistence import task_jobs
from app.persistence.data_api import DataApiStatementTimeoutError
from app.shared.logger import get_logger

logger = get_logger(__name__)

# Data API accepts an integer result for the lock query; the lock function itself returns void.
_ADVISORY_LOCK_SQL = "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(:name, 0))"
_active_transaction: ContextVar[Any | None] = ContextVar("active_named_lock_transaction", default=None)
_active_lock_timeout: ContextVar[int | None] = ContextVar("active_named_lock_timeout", default=None)
_in_process_locks: dict[str, threading.RLock] = {}
_in_process_locks_guard = threading.Lock()
_logged_fallback_dialects: set[str] = set()
_dedicated_lock_engine: Engine | None = None
_dedicated_lock_engine_guard = threading.Lock()


WRITER_LOCK_MAX_ATTEMPTS = 3
WRITER_LOCK_RETRY_DELAY_SECONDS = 1.0
# Joining a stopped lock thread can take the rest of a database lock wait.
HELD_LOCK_POLL_SECONDS = 1
HELD_LOCK_IDLE_TIMEOUT_SECONDS = 90
HELD_LOCK_HEARTBEAT_SECONDS = 20


class NamedLockTimeout(RuntimeError):
    """Waiting for another writer to release a named lock exceeded the lock timeout."""

    def __init__(self, name: str):
        self.name = name
        super().__init__(f"Timed out waiting for named lock {name}")


def active_transaction() -> Any | None:
    """The database connection or Data API transaction held by the current named lock.

    Database work inside the lock reuses this handle instead of taking another pooled connection.
    PostgreSQL advisory locks use it; the in-process fallback leaves it empty.
    """
    return _active_transaction.get()


def _data_api_backend() -> bool:
    return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


def _dialect_name() -> str:
    return str(getattr(getattr(engine, "dialect", None), "name", "") or "unknown")


def dedicated_lock_engine() -> Engine | None:
    global _dedicated_lock_engine
    if _data_api_backend() or _dialect_name() != "postgresql":
        return None
    if _dedicated_lock_engine is None:
        with _dedicated_lock_engine_guard:
            if _dedicated_lock_engine is None:
                # Long-running locks need their own connections because work inside them
                # may still need to borrow from the application pool.
                _dedicated_lock_engine = create_engine(engine.url, poolclass=NullPool, hide_parameters=True)
    return _dedicated_lock_engine


def _is_lock_timeout(exc: BaseException) -> bool:
    original = getattr(exc, "orig", exc)
    sqlstate = getattr(original, "pgcode", None) or getattr(original, "sqlstate", None)
    if sqlstate == "55P03":
        return True
    message = str(exc).lower()
    return "lock timeout" in message


def _lock_timeout_sql(timeout: int | None) -> str:
    if timeout is not None and timeout <= 0:
        raise ValueError("named_lock timeout must be a positive number of seconds")
    seconds = 0 if timeout is None else timeout
    return f"SET LOCAL lock_timeout = '{seconds}s'"


def _set_data_api_lock_timeout(transaction: Any, timeout: int | None) -> None:
    transaction.execute(_lock_timeout_sql(timeout), {})


def _acquire_data_api_lock(transaction: Any, name: str) -> None:
    try:
        transaction.execute(_ADVISORY_LOCK_SQL, {"name": name})
    except DataApiStatementTimeoutError as exc:
        raise NamedLockTimeout(name) from exc


def _set_sqlalchemy_lock_timeout(connection: Any, timeout: int | None) -> None:
    connection.execute(text(_lock_timeout_sql(timeout)))


def _acquire_sqlalchemy_lock(connection: Any, name: str) -> None:
    try:
        connection.execute(text(_ADVISORY_LOCK_SQL), {"name": name})
    except Exception as exc:
        if _is_lock_timeout(exc):
            raise NamedLockTimeout(name) from exc
        raise


def _acquire_nested(
    handle: Any,
    name: str,
    timeout: int | None,
    set_timeout: Callable[[Any, int | None], None],
    acquire: Callable[[Any, str], None],
) -> None:
    previous = _active_lock_timeout.get()
    changed = timeout != previous
    if changed:
        set_timeout(handle, timeout)
    try:
        acquire(handle, name)
    except BaseException:
        if changed:
            try:
                set_timeout(handle, previous)
            except Exception:
                # A lock timeout aborts the PostgreSQL transaction, so restoring the setting is impossible.
                pass
        raise
    if changed:
        set_timeout(handle, previous)


def _in_process_lock(name: str) -> threading.RLock:
    with _in_process_locks_guard:
        lock = _in_process_locks.get(name)
        if lock is None:
            lock = threading.RLock()
            _in_process_locks[name] = lock
        return lock


def _log_in_process_fallback(dialect: str) -> None:
    with _in_process_locks_guard:
        if dialect in _logged_fallback_dialects:
            return
        _logged_fallback_dialects.add(dialect)
    logger.warning(
        "Named lock uses an in-process lock for %s; other processes cannot share this lock",
        dialect,
        extra={
            "event_domain": "persistence",
            "event_action": "named_lock_fallback",
            "event_outcome": "degraded",
            "fields": {"dialect": dialect},
        },
    )


@contextmanager
def named_lock(
    name: str,
    timeout: int | None = None,
    *,
    bind: Engine | None = None,
) -> Iterator[None]:
    """Hold `name` for the caller, waiting up to `timeout` seconds when given.

    PostgreSQL runs the work inside the transaction that takes the advisory lock, so the lock
    is held until the block ends and released by the commit or rollback that ends it. A nested
    lock joins that same transaction, keeping one database connection per critical section.
    When `timeout` is given, PostgreSQL's `lock_timeout` bounds the wait and a timeout raises
    `NamedLockTimeout`; without it the database default waits until the holder releases.
    A nested lock applies its own `timeout` just to that acquisition and restores the outer
    transaction's timeout, so an outer explicit timeout does not leak into an inner default
    lock. SQLAlchemy PostgreSQL takes its connection from `bind` when given. Other dialects
    serialize threads in this process with a reentrant lock, applying `timeout` to that
    acquisition as well.
    """
    if timeout is not None and timeout <= 0:
        raise ValueError("named_lock timeout must be a positive number of seconds")
    active = _active_transaction.get()
    if _data_api_backend():
        if active is not None:
            _acquire_nested(active, name, timeout, _set_data_api_lock_timeout, _acquire_data_api_lock)
            yield
            return
        with task_jobs._database().transaction() as transaction:
            if timeout is not None:
                _set_data_api_lock_timeout(transaction, timeout)
            _acquire_data_api_lock(transaction, name)
            token = _active_transaction.set(transaction)
            timeout_token = _active_lock_timeout.set(timeout)
            try:
                yield
            finally:
                _active_lock_timeout.reset(timeout_token)
                _active_transaction.reset(token)
        return
    dialect = _dialect_name()
    if dialect == "postgresql":
        if active is not None:
            _acquire_nested(active, name, timeout, _set_sqlalchemy_lock_timeout, _acquire_sqlalchemy_lock)
            yield
            return
        with (bind or engine).begin() as connection:
            if timeout is not None:
                _set_sqlalchemy_lock_timeout(connection, timeout)
            _acquire_sqlalchemy_lock(connection, name)
            token = _active_transaction.set(connection)
            timeout_token = _active_lock_timeout.set(timeout)
            try:
                yield
            finally:
                _active_lock_timeout.reset(timeout_token)
                _active_transaction.reset(token)
        return
    _log_in_process_fallback(dialect)
    lock = _in_process_lock(name)
    if timeout is None:
        with lock:
            yield
        return
    if not lock.acquire(timeout=timeout):
        raise NamedLockTimeout(name)
    try:
        yield
    finally:
        lock.release()


@contextmanager
def _held_transaction(name: str, bind: Engine | None, wait: bool) -> Iterator[Any]:
    if wait:
        with named_lock(name, timeout=HELD_LOCK_POLL_SECONDS, bind=bind):
            yield active_transaction()
        return

    # A lock timeout would let an active worker finish before the caller can observe contention.
    sql = "SELECT pg_try_advisory_xact_lock(hashtextextended(:name, 0)) AS acquired"
    if _data_api_backend():
        with task_jobs._database().transaction() as transaction:
            if not transaction.query(sql, {"name": name})[0]["acquired"]:
                raise NamedLockTimeout(name)
            yield transaction
    elif bind is not None:
        with bind.begin() as connection:
            if not connection.execute(text(sql), {"name": name}).scalar_one():
                raise NamedLockTimeout(name)
            yield connection
    else:
        lock = _in_process_lock(name)
        if not lock.acquire(blocking=False):
            raise NamedLockTimeout(name)
        try:
            yield None
        finally:
            lock.release()


@contextmanager
def held_lock(
    name: str,
    *,
    should_stop: Callable[[], bool] | None = None,
    wait: bool = True,
    reacquire: bool = False,
) -> Iterator[None]:
    """Hold `name` on its own thread and database transaction for long-running work.

    The lock thread runs with its own empty context, so its connection and `named_lock` stay
    separate from the body's database work. On SQLAlchemy PostgreSQL it takes that connection
    from a process-wide NullPool engine, so held locks never take from the application pool; the
    transaction sets a 90-second idle timeout and sends a heartbeat every 20 seconds.

    A killed process closes its connection and releases the lock immediately; after a network
    interruption or a frozen process, PostgreSQL releases the lock after 90 seconds of idleness
    and the Data API after 3 minutes. Whenever the lock thread ends, it releases the lock, and the
    caller's `finally` stops and joins it before leaving the block.

    `wait=False` tries once and raises `NamedLockTimeout` immediately on contention.
    `should_stop` runs on the caller thread at least once a second while waiting and again right
    after acquisition. A true value stops the lock thread and raises `asyncio.CancelledError`;
    an exception from `should_stop` propagates to the caller unchanged. Acquisition errors are
    stored and re-raised by the caller. An error after acquisition (heartbeat or transaction
    exit) is logged once as `held_lock_lost`; the lock thread ends while the body keeps running
    so an already started paid call can still save its result. With `reacquire=True` the lock
    thread logs the loss and tries to take the lock again every second until the body ends. If
    the lock thread ends before acquiring the lock, the caller raises an exception and stops
    waiting.
    """
    check_stop = should_stop or (lambda: False)
    stop = threading.Event()
    acquired = threading.Event()
    state: dict[str, Any] = {}

    def log_lost(error: BaseException) -> None:
        extra = {
            "event_domain": "persistence",
            "event_action": "held_lock_lost",
            "event_outcome": "degraded",
            "fields": {"lock": name, "error": str(error)},
        }
        logger.warning("Held lock lost; continuing the running work", extra=extra)

    def hold() -> None:
        bind = dedicated_lock_engine()
        lost = False
        while not stop.is_set():
            recovering = lost
            try:
                with _held_transaction(name, bind, wait if not recovering else False) as handle:
                    if handle is not None and not _data_api_backend() and _dialect_name() == "postgresql":
                        handle.execute(
                            text(f"SET LOCAL idle_in_transaction_session_timeout = '{HELD_LOCK_IDLE_TIMEOUT_SECONDS}s'")
                        )
                    acquired.set()
                    lost = False
                    while not stop.wait(HELD_LOCK_HEARTBEAT_SECONDS):
                        if handle is not None:
                            if _data_api_backend():
                                handle.query("SELECT 1", {})
                            else:
                                handle.execute(text("SELECT 1"))
            except BaseException as exc:
                if wait and not recovering and isinstance(exc, NamedLockTimeout):
                    continue
                if acquired.is_set() and reacquire:
                    if not recovering:
                        log_lost(exc)
                        lost = True
                    if stop.wait(HELD_LOCK_POLL_SECONDS):
                        return
                    continue
                if acquired.is_set():
                    log_lost(exc)
                else:
                    state["error"] = exc
                    acquired.set()
                return
            return

    thread = threading.Thread(target=hold, name=f"held-lock:{name}", daemon=True)
    thread.start()
    try:
        while not acquired.wait(timeout=1):
            if not thread.is_alive():
                raise state.get("error") or RuntimeError(f"Held lock thread for {name} stopped before acquiring it")
            if check_stop():
                raise asyncio.CancelledError
        if state.get("error") is not None:
            raise state["error"]
        if check_stop():
            raise asyncio.CancelledError
        yield
    finally:
        stop.set()
        thread.join()


@contextmanager
def retry_on_named_lock_timeout(
    lock_factory: Callable[[], AbstractContextManager[None]],
    *,
    attempts: int | None = None,
    delay_seconds: float | None = None,
) -> Iterator[None]:
    """Acquire the lock from `lock_factory`, retrying bounded NamedLockTimeout failures."""
    total_attempts = WRITER_LOCK_MAX_ATTEMPTS if attempts is None else attempts
    delay = WRITER_LOCK_RETRY_DELAY_SECONDS if delay_seconds is None else delay_seconds
    if total_attempts < 1:
        raise ValueError("attempts must be at least 1")
    for attempt in range(1, total_attempts + 1):
        context = lock_factory()
        try:
            context.__enter__()
        except NamedLockTimeout:
            if attempt == total_attempts:
                raise
            logger.warning(
                "Writer lock busy; retrying",
                extra={
                    "event_domain": "persistence",
                    "event_action": "named_lock_retry",
                    "event_outcome": "retry",
                    "fields": {"attempt": attempt, "attempts": total_attempts},
                },
            )
            time.sleep(delay * attempt)
            continue
        try:
            yield
        except BaseException as exc:
            if context.__exit__(type(exc), exc, exc.__traceback__):
                return
            raise
        else:
            context.__exit__(None, None, None)
            return
