"""One paid step per name: a waiter takes the holder's result or failure."""

from __future__ import annotations

import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from types import SimpleNamespace

import pytest

from app.gateway.errors import GatewayError, UpstreamTimeoutError
from app.persistence import paid_attempts, shared_attempt
from app.persistence.locking import held_lock
from app.persistence.shared_attempt import (
    attempt_running,
    describe_failure,
    restore_failure,
    share_attempt,
)


def _keys() -> tuple[str, str]:
    token = uuid.uuid4().hex
    name = f"shared-attempt-test:{token}"
    return name, f"{name}:input"


@contextmanager
def _metered(metered: bool):
    yield SimpleNamespace(metered=metered)


def _restore(text: str) -> BaseException:
    return ValueError(text)


def _overlap(
    name: str,
    attempt: str,
    monkeypatch: pytest.MonkeyPatch,
    *,
    reuse,
    run,
    metered: bool,
):
    """Start a holder whose run waits, then a waiter that arrives before the holder finishes."""
    monkeypatch.setattr(shared_attempt, "observe_usage", lambda: _metered(metered))
    entered, release, guard = threading.Event(), threading.Event(), threading.Lock()
    first = {"pending": True}
    runs: list[str] = []

    def wrapped_run():
        runs.append("run")
        block = False
        with guard:
            if first["pending"]:
                block = True
                first["pending"] = False
        if block:
            entered.set()
            assert release.wait(20)
        return run()

    arrived = threading.Event()
    read_attempt = paid_attempts.read_attempt

    def tracked_read(value: str):
        snapshot = read_attempt(value)
        if entered.is_set():
            arrived.set()
        return snapshot

    monkeypatch.setattr(paid_attempts, "read_attempt", tracked_read)

    def call():
        return share_attempt(name, attempt, reuse=reuse, run=wrapped_run, describe=str, restore=_restore)

    with ThreadPoolExecutor(2) as pool:
        holder = pool.submit(call)
        assert entered.wait(20)
        waiter = pool.submit(call)
        arrived.wait(10)
        release.set()
    return holder, waiter, runs


def test_a_waiter_reuses_the_result_the_holder_saved(monkeypatch):
    name, attempt = _keys()
    saved: dict[str, str] = {}

    def run() -> str:
        saved["value"] = "made"
        return "made"

    holder, waiter, runs = _overlap(
        name, attempt, monkeypatch, reuse=lambda: saved.get("value"), run=run, metered=True
    )

    assert (holder.result(10), waiter.result(10)) == ("made", "made")
    assert runs == ["run"]
    assert paid_attempts.read_attempt(attempt).outcome == "succeeded"


def test_a_metered_failure_is_shared_and_an_explicit_retry_runs_again(monkeypatch):
    name, attempt = _keys()
    calls: list[int] = []

    def run() -> str:
        calls.append(1)
        if len(calls) == 1:
            raise LookupError("upstream broke")
        return "retry"

    holder, waiter, runs = _overlap(
        name, attempt, monkeypatch, reuse=lambda: None, run=run, metered=True
    )

    with pytest.raises(LookupError, match="upstream broke"):
        holder.result(10)
    with pytest.raises(ValueError, match="upstream broke"):
        waiter.result(10)
    assert runs == ["run"]
    assert calls == [1]
    assert paid_attempts.read_attempt(attempt).outcome == "failed"

    assert share_attempt(
        name, attempt, reuse=lambda: None, run=run, describe=str, restore=_restore
    ) == "retry"
    assert calls == [1, 1]
    assert paid_attempts.read_attempt(attempt).outcome == "succeeded"


def test_an_unmetered_failure_is_cleared_so_the_waiter_runs(monkeypatch):
    name, attempt = _keys()
    calls: list[int] = []

    def run() -> str:
        calls.append(1)
        if len(calls) == 1:
            raise ConnectionError("provider down")
        return "takeover"

    holder, waiter, runs = _overlap(
        name, attempt, monkeypatch, reuse=lambda: None, run=run, metered=False
    )

    with pytest.raises(ConnectionError, match="provider down"):
        holder.result(10)
    assert waiter.result(10) == "takeover"
    assert runs == ["run", "run"]
    assert calls == [1, 1]
    assert paid_attempts.read_attempt(attempt).outcome == "succeeded"


def test_a_recorded_failure_is_not_shared_with_a_request_that_arrives_later(monkeypatch):
    name, attempt = _keys()
    monkeypatch.setattr(shared_attempt, "observe_usage", lambda: _metered(True))
    attempt_id = paid_attempts.start_attempt(attempt)
    paid_attempts.record_outcome(attempt, attempt_id, "failed", "first failed")
    calls: list[int] = []

    def run() -> str:
        calls.append(1)
        return "again"

    assert share_attempt(
        name, attempt, reuse=lambda: None, run=run, describe=str, restore=_restore
    ) == "again"
    assert calls == [1]


def test_reuse_returns_before_a_recorded_failure_is_shared(monkeypatch):
    name, attempt = _keys()
    monkeypatch.setattr(shared_attempt, "observe_usage", lambda: _metered(True))
    attempt_id = paid_attempts.start_attempt(attempt)
    paid_attempts.record_outcome(attempt, attempt_id, "failed", "old failure")
    runs: list[int] = []

    result = share_attempt(
        name, attempt, reuse=lambda: "stored", run=lambda: runs.append(1), describe=str, restore=_restore
    )

    assert result == "stored"
    assert runs == []


def test_an_abandoned_pending_attempt_is_replaced(monkeypatch):
    name, attempt = _keys()
    monkeypatch.setattr(shared_attempt, "observe_usage", lambda: _metered(True))
    paid_attempts.start_attempt(attempt)

    assert share_attempt(
        name, attempt, reuse=lambda: None, run=lambda: "fresh", describe=str, restore=_restore
    ) == "fresh"


def test_attempt_running_reads_the_row_and_the_lock():
    name, attempt = _keys()
    assert attempt_running(name, attempt) is False

    entered, release = threading.Event(), threading.Event()

    def hold():
        with held_lock(name):
            paid_attempts.start_attempt(attempt)
            entered.set()
            assert release.wait(20)

    holder = threading.Thread(target=hold)
    holder.start()
    try:
        assert entered.wait(20)
        assert attempt_running(name, attempt) is True
    finally:
        release.set()
        holder.join()
    # The pending row stays after the holder leaves without an outcome, and its lock is free.
    assert paid_attempts.read_attempt(attempt).outcome is None
    assert attempt_running(name, attempt) is False

    attempt_id = paid_attempts.read_attempt(attempt).attempt_id
    paid_attempts.record_outcome(attempt, attempt_id, "succeeded")
    assert attempt_running(name, attempt) is False

    other = _keys()[1]
    paid_attempts.start_attempt(other)
    failed_id = paid_attempts.read_attempt(other).attempt_id
    paid_attempts.record_outcome(other, failed_id, "failed", "upstream broke")
    assert attempt_running(name, other) is False


def test_described_gateway_timeout_restores_status_code_and_message():
    error = UpstreamTimeoutError("Upstream request timed out")

    restored = restore_failure(describe_failure(error, {}), {})

    assert isinstance(restored, GatewayError)
    assert restored.status_code == 504
    assert restored.code == "upstream_timeout"
    assert restored.message == "Upstream request timed out"
