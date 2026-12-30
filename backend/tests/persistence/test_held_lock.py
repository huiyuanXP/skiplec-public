"""`persistence/locking.py::held_lock` keeps a long-lived lock on its own thread and connection.

The lock thread holds the PostgreSQL advisory lock in its own transaction, heartbeats it, and
is released by the database when its process dies or its connection idles out. The Data API
branch runs against a scratch PostgreSQL schema the same way the other persistence stores do.
"""

from __future__ import annotations

import asyncio
import threading
import time
import uuid

import pytest
from sqlalchemy import create_engine, text

from app.core.config import settings
from app.core.db import engine
from app.persistence import locking, task_jobs
from tests.learning.conftest import scratch_data_api_database


def _unique_name() -> str:
    return f"held-lock-test:{uuid.uuid4().hex}"


def _second_holder_waits_for_first() -> None:
    name = _unique_name()
    first_entered = threading.Event()
    release_first = threading.Event()
    second_entered = threading.Event()
    second_ready = threading.Event()

    def first() -> None:
        with locking.held_lock(name):
            first_entered.set()
            release_first.wait(15)

    def second() -> None:
        second_ready.set()
        with locking.held_lock(name):
            second_entered.set()

    first_thread = threading.Thread(target=first)
    second_thread = threading.Thread(target=second)
    first_thread.start()
    assert first_entered.wait(10)
    second_thread.start()
    try:
        assert second_ready.wait(10)
        assert not second_entered.wait(0.2)
    finally:
        release_first.set()
        first_thread.join(10)
    try:
        assert second_entered.wait(10)
    finally:
        second_thread.join(10)


def test_sqlalchemy_second_holder_waits_for_first(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    _second_holder_waits_for_first()


def test_data_api_second_holder_waits_for_first(monkeypatch: pytest.MonkeyPatch):
    with scratch_data_api_database() as database:
        monkeypatch.setattr(task_jobs, "_database", lambda: database)
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        _second_holder_waits_for_first()


def test_locked_body_uses_its_own_connection():
    with locking.held_lock(_unique_name()):
        assert locking.active_transaction() is None
        with engine.connect() as connection:
            assert connection.execute(text("SELECT 1")).scalar_one() == 1


def test_held_lock_works_while_the_application_pool_is_full(monkeypatch: pytest.MonkeyPatch):
    constrained = create_engine(
        engine.url,
        pool_size=1,
        max_overflow=0,
        pool_timeout=0.2,
        pool_pre_ping=True,
        hide_parameters=True,
    )
    monkeypatch.setattr(locking, "engine", constrained)
    try:
        with constrained.connect() as occupied:
            assert occupied.execute(text("SELECT 1")).scalar_one() == 1
            with locking.held_lock(_unique_name()):
                assert locking.active_transaction() is None
                occupied.close()
                with constrained.connect() as connection:
                    assert connection.execute(text("SELECT 1")).scalar_one() == 1
    finally:
        constrained.dispose()


def test_data_api_locked_body_uses_its_own_transaction(monkeypatch: pytest.MonkeyPatch):
    with scratch_data_api_database() as database:
        monkeypatch.setattr(task_jobs, "_database", lambda: database)
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        with locking.held_lock(_unique_name()):
            assert locking.active_transaction() is None
            with database.transaction() as transaction:
                assert transaction.query("SELECT 1 AS found", {}) == [{"found": 1}]


def test_stop_while_waiting_cancels_and_releases_for_other_holders():
    name = _unique_name()
    holder_entered = threading.Event()
    release_holder = threading.Event()
    stop_requested = threading.Event()
    cancelled = threading.Event()

    def holder() -> None:
        with locking.held_lock(name):
            holder_entered.set()
            release_holder.wait(15)

    def waiter() -> None:
        try:
            with locking.held_lock(name, should_stop=stop_requested.is_set):
                pass
        except asyncio.CancelledError:
            cancelled.set()

    holder_thread = threading.Thread(target=holder)
    waiter_thread = threading.Thread(target=waiter)
    holder_thread.start()
    assert holder_entered.wait(10)
    waiter_thread.start()
    try:
        time.sleep(0.1)
        stop_requested.set()
        assert cancelled.wait(10)
    finally:
        release_holder.set()
        holder_thread.join(10)
        waiter_thread.join(10)

    entered = threading.Event()

    def next_holder() -> None:
        with locking.held_lock(name):
            entered.set()

    next_thread = threading.Thread(target=next_holder)
    next_thread.start()
    try:
        assert entered.wait(10)
    finally:
        next_thread.join(10)


def test_frozen_holder_expires_and_logs_lock_lost(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(locking, "HELD_LOCK_IDLE_TIMEOUT_SECONDS", 1)
    monkeypatch.setattr(locking, "HELD_LOCK_HEARTBEAT_SECONDS", 60)
    warnings: list[dict] = []
    warning_seen = threading.Event()

    def record_warning(*args, **kwargs):
        warnings.append(kwargs)
        if kwargs.get("extra", {}).get("event_action") == "held_lock_lost":
            warning_seen.set()

    monkeypatch.setattr(locking.logger, "warning", record_warning)
    name = _unique_name()
    holder_entered = threading.Event()
    waiter_entered = threading.Event()
    release_holder = threading.Event()
    holder_done = threading.Event()
    holder_error: list[BaseException] = []

    def holder() -> None:
        try:
            with locking.held_lock(name):
                holder_entered.set()
                release_holder.wait(15)
        except BaseException as exc:
            holder_error.append(exc)
        finally:
            holder_done.set()

    def waiter() -> None:
        with locking.held_lock(name):
            waiter_entered.set()

    holder_thread = threading.Thread(target=holder)
    holder_thread.start()
    assert holder_entered.wait(10)
    waiter_thread = threading.Thread(target=waiter)
    waiter_thread.start()
    try:
        assert waiter_entered.wait(6)
        release_holder.set()
        holder_thread.join(10)
        waiter_thread.join(10)
        assert holder_done.is_set()
        assert holder_error == []
        assert warning_seen.wait(5)
    finally:
        release_holder.set()
        holder_thread.join(10)
        waiter_thread.join(10)

    assert any(
        warning.get("extra", {}).get("event_domain") == "persistence"
        and warning.get("extra", {}).get("event_action") == "held_lock_lost"
        and warning.get("extra", {}).get("event_outcome") == "degraded"
        for warning in warnings
    )


def test_heartbeat_keeps_the_lock_alive(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(locking, "HELD_LOCK_IDLE_TIMEOUT_SECONDS", 1)
    monkeypatch.setattr(locking, "HELD_LOCK_HEARTBEAT_SECONDS", 0.2)
    warnings: list[dict] = []
    monkeypatch.setattr(
        locking.logger,
        "warning",
        lambda *args, **kwargs: warnings.append(kwargs),
    )
    name = _unique_name()
    holder_entered = threading.Event()
    holder_release = threading.Event()
    second_entered = threading.Event()
    entered_results: list[bool] = []

    def holder() -> None:
        with locking.held_lock(name):
            holder_entered.set()
            holder_release.wait(15)

    def second() -> None:
        with locking.held_lock(name):
            entered_results.append(True)
            second_entered.set()

    holder_thread = threading.Thread(target=holder)
    holder_thread.start()
    assert holder_entered.wait(10)
    second_thread = threading.Thread(target=second)
    second_thread.start()
    try:
        assert not second_entered.wait(1.5)  # past the idle timeout
        holder_release.set()
        holder_thread.join(10)
        assert second_entered.wait(10)
    finally:
        holder_release.set()
        holder_thread.join(10)
        second_thread.join(10)

    assert entered_results == [True]
    assert warnings == []


def test_exception_in_body_releases_the_lock():
    name = _unique_name()
    before = engine.pool.checkedout()
    with pytest.raises(ValueError, match="boom"):
        with locking.held_lock(name):
            raise ValueError("boom")
    assert engine.pool.checkedout() == before
    with locking.held_lock(name):
        assert locking.active_transaction() is None
    assert engine.pool.checkedout() == before


def _terminate_advisory_lock_holder(name: str) -> None:
    with engine.begin() as connection:
        pid = connection.execute(
            text(
                "SELECT l.pid FROM pg_locks l "
                "WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1 "
                "AND ("
                "  (CASE WHEN l.classid::text::numeric >= 2147483648 "
                "        THEN l.classid::text::numeric - 4294967296 ELSE l.classid::text::numeric END)"
                "  * 4294967296 + l.objid::text::numeric"
                ") = hashtextextended(:name, 0)::numeric"
            ),
            {"name": name},
        ).scalar_one()
        connection.execute(text("SELECT pg_terminate_backend(:pid)"), {"pid": pid})


def test_lost_lock_ends_the_holder_and_logs_once(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(locking, "HELD_LOCK_HEARTBEAT_SECONDS", 0.2)
    warnings: list[dict] = []
    lost = threading.Event()

    def record_warning(*args, **kwargs):
        warnings.append(kwargs)
        if kwargs.get("extra", {}).get("event_action") == "held_lock_lost":
            lost.set()

    monkeypatch.setattr(locking.logger, "warning", record_warning)
    name = _unique_name()
    holder_entered = threading.Event()
    release_holder = threading.Event()
    holder_done = threading.Event()
    holder_errors: list[BaseException] = []
    second_entered = threading.Event()
    release_second = threading.Event()
    second_done = threading.Event()

    def holder() -> None:
        try:
            with locking.held_lock(name):
                holder_entered.set()
                release_holder.wait(15)
        except BaseException as exc:
            holder_errors.append(exc)
        finally:
            holder_done.set()

    def second_holder() -> None:
        try:
            with locking.held_lock(name):
                second_entered.set()
                release_second.wait(15)
        finally:
            second_done.set()

    holder_thread = threading.Thread(target=holder, daemon=True)
    second_thread = threading.Thread(target=second_holder, daemon=True)
    holder_thread.start()
    try:
        assert holder_entered.wait(10)
        _terminate_advisory_lock_holder(name)
        assert lost.wait(10)
        second_thread.start()
        assert second_entered.wait(10)
        assert not holder_done.is_set()
        time.sleep(0.3)  # longer than one heartbeat: a lost lock is logged only once
        assert not holder_done.is_set()
        assert not second_done.is_set()
        lost_warnings = [
            warning
            for warning in warnings
            if warning.get("extra", {}).get("event_action") == "held_lock_lost"
        ]
        assert len(lost_warnings) == 1
        assert lost_warnings[0]["extra"]["event_domain"] == "persistence"
        assert lost_warnings[0]["extra"]["event_outcome"] == "degraded"
    finally:
        release_second.set()
        release_holder.set()
        holder_thread.join(10)
        if second_thread.ident is not None:
            second_thread.join(10)
    assert holder_errors == []


def test_reacquire_takes_the_lost_lock_back_while_the_body_runs(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(locking, "HELD_LOCK_POLL_SECONDS", 0.1)
    monkeypatch.setattr(locking, "HELD_LOCK_HEARTBEAT_SECONDS", 0.2)
    warnings: list[dict] = []
    lost = threading.Event()

    def record_warning(*args, **kwargs):
        warnings.append(kwargs)
        if kwargs.get("extra", {}).get("event_action") == "held_lock_lost":
            lost.set()

    monkeypatch.setattr(locking.logger, "warning", record_warning)
    name = _unique_name()
    holder_entered = threading.Event()
    release_holder = threading.Event()
    holder_done = threading.Event()
    holder_errors: list[BaseException] = []

    def holder() -> None:
        try:
            with locking.held_lock(name, reacquire=True):
                holder_entered.set()
                release_holder.wait(15)
        except BaseException as exc:
            holder_errors.append(exc)
        finally:
            holder_done.set()

    holder_thread = threading.Thread(target=holder, daemon=True)
    holder_thread.start()
    assert holder_entered.wait(10)
    _terminate_advisory_lock_holder(name)
    assert lost.wait(10)
    time.sleep(0.6)

    second_entered = threading.Event()
    release_second = threading.Event()

    def second_holder() -> None:
        with locking.held_lock(name):
            second_entered.set()
            release_second.wait(15)

    second_thread = threading.Thread(target=second_holder, daemon=True)
    second_thread.start()
    try:
        assert not second_entered.wait(1.0)
        assert not holder_done.is_set()
    finally:
        release_second.set()
        release_holder.set()
        holder_thread.join(10)
        second_thread.join(10)
    assert holder_errors == []
    assert second_entered.is_set()
