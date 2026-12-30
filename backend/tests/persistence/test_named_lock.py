"""`persistence/locking.py::named_lock` serializes two connections on both persistence backends.

The SQLAlchemy branch locks inside `engine.begin()`. Production runs the Data API branch, which
locks inside an RDS Data API transaction; the test runs that branch against a scratch PostgreSQL
schema, the same way the other Data API stores are tested.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from contextlib import AbstractContextManager, contextmanager
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.exc import OperationalError

from app.core.config import settings
from app.core.db import engine
from app.notes import search_index, trash_store
from app.persistence import locking, task_jobs
from app.persistence.data_api import DataApiStatementTimeoutError
from tests.learning.conftest import scratch_data_api_database

Lock = Callable[[str], AbstractContextManager[None]]


def _events_while_two_writers_compete(lock: Lock) -> list[str]:
    """Two threads take `lock` with the same name; the events show who got in and in what order."""
    events: list[str] = []
    start = threading.Barrier(2)
    first_inside = threading.Event()
    release_first = threading.Event()
    second_ready = threading.Event()

    def first() -> None:
        start.wait()
        with lock("lens:alice:paper-1"):
            events.append("first-in")
            first_inside.set()
            release_first.wait(10)
            events.append("first-out")

    def second() -> None:
        start.wait()
        first_inside.wait(10)
        second_ready.set()
        with lock("lens:alice:paper-1"):
            events.append("second-in")

    threads = [threading.Thread(target=first), threading.Thread(target=second)]
    for thread in threads:
        thread.start()
    try:
        assert second_ready.wait(10)
        # The second writer reaches the lock while the first one holds it, and waits on the database.
        time.sleep(0.1)
        assert events == ["first-in"]
    finally:
        release_first.set()
        for thread in threads:
            thread.join(10)
    return events


def test_the_sqlalchemy_lock_serializes_two_connections():
    assert _events_while_two_writers_compete(locking.named_lock) == ["first-in", "first-out", "second-in"]


def test_sqlalchemy_locked_work_and_nested_locks_share_one_connection():
    before = engine.pool.checkedout()
    with locking.named_lock("trash:alice:reuse-one"):
        held = engine.pool.checkedout()
        assert held == before + 1
        with locking.named_lock("trash:alice:reuse-two"):
            with trash_store._transaction() as tx:
                assert isinstance(tx, trash_store.SqlTransaction)
                assert engine.pool.checkedout() == held
            with search_index._transaction() as tx:
                assert isinstance(tx, search_index._SqlTransaction)
                assert tx.query("SELECT 1 AS found", {}) == [{"found": 1}]
                assert engine.pool.checkedout() == held
            with pytest.raises(Exception):
                with search_index._transaction() as tx:
                    tx.execute("SELECT * FROM missing_projection_table", {})
            with search_index._transaction() as tx:
                assert tx.query("SELECT 1 AS found", {}) == [{"found": 1}]
                assert engine.pool.checkedout() == held
    assert engine.pool.checkedout() == before


def test_the_data_api_lock_serializes_two_transactions(monkeypatch: pytest.MonkeyPatch):
    with scratch_data_api_database() as database:
        monkeypatch.setattr(task_jobs, "_database", lambda: database)
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")

        assert _events_while_two_writers_compete(locking.named_lock) == [
            "first-in",
            "first-out",
            "second-in",
        ]


def test_data_api_locked_work_and_nested_locks_share_one_transaction(monkeypatch: pytest.MonkeyPatch):
    with scratch_data_api_database() as database:
        monkeypatch.setattr(task_jobs, "_database", lambda: database)
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        opened = 0
        original = database.transaction

        @contextmanager
        def counted():
            nonlocal opened
            opened += 1
            with original() as transaction:
                yield transaction

        monkeypatch.setattr(database, "transaction", counted)
        with locking.named_lock("trash:alice:reuse-one"):
            with locking.named_lock("trash:alice:reuse-two"):
                with trash_store._transaction() as transaction:
                    assert transaction.query("SELECT 1 AS found", {}) == [{"found": 1}]
                with search_index._transaction() as transaction:
                    assert transaction.query("SELECT 1 AS found", {}) == [{"found": 1}]
                with pytest.raises(Exception):
                    with search_index._transaction() as transaction:
                        transaction.execute("SELECT * FROM missing_projection_table", {})
                with search_index._transaction() as transaction:
                    assert transaction.query("SELECT 1 AS found", {}) == [{"found": 1}]
        assert opened == 1


def test_sqlite_named_lock_uses_the_in_process_fallback(monkeypatch):
    sqlite_engine = create_engine("sqlite://")
    monkeypatch.setattr(locking, "engine", sqlite_engine)
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    monkeypatch.setattr(locking, "_logged_fallback_dialects", set())
    warnings: list[tuple[tuple, dict]] = []
    monkeypatch.setattr(locking.logger, "warning", lambda *args, **kwargs: warnings.append((args, kwargs)))

    assert _events_while_two_writers_compete(locking.named_lock) == [
        "first-in",
        "first-out",
        "second-in",
    ]
    with locking.named_lock("note:fallback:reentrant"):
        with locking.named_lock("note:fallback:reentrant"):
            assert locking.active_transaction() is None

    assert len(warnings) == 1
    args, kwargs = warnings[0]
    assert "in-process lock" in args[0]
    assert args[1] == "sqlite"
    assert kwargs["extra"]["event_action"] == "named_lock_fallback"


def test_sqlite_named_lock_applies_explicit_timeout_when_contended(monkeypatch):
    sqlite_engine = create_engine("sqlite://")
    monkeypatch.setattr(locking, "engine", sqlite_engine)
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    monkeypatch.setattr(locking, "_logged_fallback_dialects", set())
    timeouts: list[int | None] = []

    class BusyLock:
        def acquire(self, timeout=None):
            timeouts.append(timeout)
            return False

        def release(self):
            raise AssertionError("an unacquired lock must not be released")

    monkeypatch.setattr(locking, "_in_process_lock", lambda _name: BusyLock())

    with pytest.raises(locking.NamedLockTimeout):
        with locking.named_lock("note:fallback:busy", timeout=2):
            pass
    assert timeouts == [2]


def test_sqlite_named_lock_releases_an_explicitly_timed_acquisition(monkeypatch):
    sqlite_engine = create_engine("sqlite://")
    monkeypatch.setattr(locking, "engine", sqlite_engine)
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    monkeypatch.setattr(locking, "_logged_fallback_dialects", set())

    class RecordingLock:
        timeout: int | None = None
        released = False

        def acquire(self, timeout=None):
            self.timeout = timeout
            return True

        def release(self):
            self.released = True

    lock = RecordingLock()
    monkeypatch.setattr(locking, "_in_process_lock", lambda _name: lock)

    with locking.named_lock("note:fallback:free", timeout=3):
        assert lock.timeout == 3
        assert not lock.released
    assert lock.released


def _postgres_timeout_engine(statements: list[str], *, fail_on_lock: bool = True):
    class Connection:
        def execute(self, statement, parameters=None):
            sql = str(statement)
            statements.append(sql)
            if fail_on_lock and "pg_advisory_xact_lock" in sql:
                raise OperationalError(sql, {}, Exception("canceling statement due to lock timeout"))
            return None

    class FakeEngine:
        dialect = SimpleNamespace(name="postgresql")

        @contextmanager
        def begin(self):
            yield Connection()

    return FakeEngine()


def _data_api_timeout_database(statements: list[str], *, fail_on_lock: bool = True):
    class Transaction:
        def execute(self, sql, parameters=None):
            statements.append(sql)
            if fail_on_lock and "pg_advisory_xact_lock" in sql:
                raise DataApiStatementTimeoutError("statement timed out")
            return 1

    class Database:
        @contextmanager
        def transaction(self):
            yield Transaction()

    return Database()


def test_postgres_named_lock_default_waits_without_a_lock_timeout_and_maps_timeout(monkeypatch):
    statements: list[str] = []
    monkeypatch.setattr(locking, "engine", _postgres_timeout_engine(statements))
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")

    with pytest.raises(locking.NamedLockTimeout):
        with locking.named_lock("note:alice:busy"):
            pass

    assert len(statements) == 1
    assert "pg_advisory_xact_lock" in statements[0]


def test_postgres_named_lock_applies_explicit_timeout(monkeypatch):
    statements: list[str] = []
    monkeypatch.setattr(locking, "engine", _postgres_timeout_engine(statements))
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")

    with pytest.raises(locking.NamedLockTimeout):
        with locking.named_lock("note:alice:busy", timeout=10):
            pass

    assert statements[0] == "SET LOCAL lock_timeout = '10s'"
    assert "pg_advisory_xact_lock" in statements[1]


def test_data_api_named_lock_default_waits_without_a_lock_timeout_and_maps_timeout(monkeypatch):
    statements: list[str] = []
    monkeypatch.setattr(task_jobs, "_database", lambda: _data_api_timeout_database(statements))
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")

    with pytest.raises(locking.NamedLockTimeout):
        with locking.named_lock("note:alice:busy"):
            pass

    assert len(statements) == 1
    assert "pg_advisory_xact_lock" in statements[0]


def test_data_api_named_lock_applies_explicit_timeout(monkeypatch):
    statements: list[str] = []
    monkeypatch.setattr(task_jobs, "_database", lambda: _data_api_timeout_database(statements))
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")

    with pytest.raises(locking.NamedLockTimeout):
        with locking.named_lock("note:alice:busy", timeout=10):
            pass

    assert statements[0] == "SET LOCAL lock_timeout = '10s'"
    assert "pg_advisory_xact_lock" in statements[1]


def test_nested_postgres_locks_apply_their_own_timeout_without_leaking(monkeypatch):
    statements: list[str] = []
    monkeypatch.setattr(locking, "engine", _postgres_timeout_engine(statements, fail_on_lock=False))
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")

    with locking.named_lock("note:outer", timeout=10):
        with locking.named_lock("note:inner"):
            pass
    assert statements == [
        "SET LOCAL lock_timeout = '10s'",
        "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(:name, 0))",
        "SET LOCAL lock_timeout = '0s'",
        "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(:name, 0))",
        "SET LOCAL lock_timeout = '10s'",
    ]

    statements.clear()
    with locking.named_lock("note:outer"):
        with locking.named_lock("note:inner", timeout=10):
            pass
    assert statements == [
        "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(:name, 0))",
        "SET LOCAL lock_timeout = '10s'",
        "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(:name, 0))",
        "SET LOCAL lock_timeout = '0s'",
    ]


def test_nested_data_api_locks_apply_their_own_timeout_without_leaking(monkeypatch):
    statements: list[str] = []
    monkeypatch.setattr(
        task_jobs,
        "_database",
        lambda: _data_api_timeout_database(statements, fail_on_lock=False),
    )
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")

    with locking.named_lock("note:outer", timeout=10):
        with locking.named_lock("note:inner"):
            pass
    assert statements == [
        "SET LOCAL lock_timeout = '10s'",
        "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(:name, 0))",
        "SET LOCAL lock_timeout = '0s'",
        "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(:name, 0))",
        "SET LOCAL lock_timeout = '10s'",
    ]


def test_named_lock_rejects_a_non_positive_timeout(monkeypatch):
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    with pytest.raises(ValueError):
        with locking.named_lock("note:alice:busy", timeout=0):
            pass


def test_retry_on_named_lock_timeout_retries_until_acquired(monkeypatch):
    monkeypatch.setattr(locking, "WRITER_LOCK_RETRY_DELAY_SECONDS", 0)
    attempts: list[int] = []

    @contextmanager
    def busy_then_free():
        attempts.append(len(attempts) + 1)
        if len(attempts) < 3:
            raise locking.NamedLockTimeout("artifact-projection:test")
        yield

    ran = 0
    with locking.retry_on_named_lock_timeout(busy_then_free):
        ran += 1

    assert attempts == [1, 2, 3]
    assert ran == 1


def test_retry_on_named_lock_timeout_stops_after_bounded_attempts(monkeypatch):
    monkeypatch.setattr(locking, "WRITER_LOCK_RETRY_DELAY_SECONDS", 0)
    attempts: list[int] = []

    @contextmanager
    def always_busy():
        attempts.append(len(attempts) + 1)
        raise locking.NamedLockTimeout("artifact-projection:busy")
        yield

    with pytest.raises(locking.NamedLockTimeout):
        with locking.retry_on_named_lock_timeout(always_busy):
            pass

    assert len(attempts) == locking.WRITER_LOCK_MAX_ATTEMPTS


@pytest.mark.parametrize("body_error", [locking.NamedLockTimeout("body"), ValueError("body")])
def test_retry_on_named_lock_timeout_does_not_retry_body_errors(monkeypatch, body_error):
    monkeypatch.setattr(locking, "WRITER_LOCK_RETRY_DELAY_SECONDS", 0)
    attempts: list[int] = []

    @contextmanager
    def free_lock():
        attempts.append(1)
        yield

    with pytest.raises(type(body_error), match=str(body_error)):
        with locking.retry_on_named_lock_timeout(free_lock, attempts=3, delay_seconds=0):
            raise body_error

    assert attempts == [1]
