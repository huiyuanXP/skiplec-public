import logging
import threading
import time

import pytest
from botocore.exceptions import EndpointConnectionError
from sqlalchemy.exc import (
    DBAPIError,
    IntegrityError,
    InterfaceError,
    OperationalError,
    ProgrammingError,
)
from sqlalchemy.exc import TimeoutError as PoolTimeoutError

from app.persistence import outage
from app.persistence.data_api import DataApiStatementTimeoutError, DataApiUnavailableError


def _drained() -> bool:
    with outage._lock:
        return not outage._queue and (outage._worker is None or not outage._worker.is_alive())


def _wait_for(predicate, timeout: float = 3.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.005)
    return predicate()


@pytest.fixture(autouse=True)
def _reset_outage(monkeypatch):
    monkeypatch.setattr(outage, "RETRY_SECONDS", 0.01)
    assert _wait_for(_drained)
    yield
    assert _wait_for(_drained)


def _outage_error() -> OperationalError:
    return OperationalError("UPDATE artifacts SET head = 2", {}, Exception("connection closed"))


def test_immediate_success_runs_job_on_calling_thread() -> None:
    caller = threading.get_ident()
    seen: list[int] = []

    def job() -> None:
        seen.append(threading.get_ident())

    assert outage.settle(job, "artifact head") is True
    assert seen == [caller]


def test_immediate_permanent_error_reaches_caller() -> None:
    def job() -> None:
        raise ValueError("bad write")

    with pytest.raises(ValueError, match="bad write"):
        outage.settle(job, "artifact head")


def test_outage_retries_head_then_drains_jobs_in_fifo_order() -> None:
    attempts = 0
    order: list[str] = []
    release = threading.Event()

    def head() -> None:
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            raise _outage_error()
        assert release.wait(3.0)
        order.append("head")

    assert outage.settle(head, "artifact head") is False
    assert outage.settle(lambda: order.append("task done"), "task done") is False
    assert outage.settle(lambda: order.append("later write"), "later write") is False
    assert order == []

    release.set()
    assert _wait_for(_drained)
    assert order == ["head", "task done", "later write"]
    assert attempts == 3


def test_queued_permanent_error_is_logged_and_later_jobs_run(caplog) -> None:
    release = threading.Event()
    attempts = 0
    later_ran = threading.Event()

    def head() -> None:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise _outage_error()
        assert release.wait(3.0)

    def permanent_failure() -> None:
        raise IntegrityError("INSERT INTO artifacts", {}, Exception("duplicate key"))

    with caplog.at_level(logging.ERROR, logger=outage.logger.name):
        assert outage.settle(head, "artifact head") is False
        assert outage.settle(permanent_failure, "broken write") is False
        assert outage.settle(later_ran.set, "later write") is False
        release.set()
        assert later_ran.wait(3.0)
        assert _wait_for(_drained)

    outage_records = [record for record in caplog.records if record.name == outage.logger.name]
    assert [record.getMessage() for record in outage_records] == [
        "Queued database write broken write failed"
    ]
    assert outage_records[0].exc_info is not None


def test_concurrent_settle_runs_every_job_once() -> None:
    release = threading.Event()
    head_blocked = threading.Event()
    attempts = 0

    def head() -> None:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise _outage_error()
        head_blocked.set()
        assert release.wait(3.0)

    assert outage.settle(head, "artifact head") is False
    assert head_blocked.wait(3.0)

    workers = 12
    barrier = threading.Barrier(workers)
    counts = [0] * workers
    results: list[bool | None] = [None] * workers
    counts_lock = threading.Lock()

    def run(index: int) -> None:
        def job() -> None:
            with counts_lock:
                counts[index] += 1

        barrier.wait(3.0)
        results[index] = outage.settle(job, f"write {index}")

    threads = [threading.Thread(target=run, args=(index,)) for index in range(workers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(3.0)

    release.set()
    assert _wait_for(_drained)
    assert results == [False] * workers
    assert counts == [1] * workers
    assert attempts == 2


@pytest.mark.parametrize(
    "error",
    [
        OperationalError("SELECT 1", {}, Exception("server closed the connection")),
        InterfaceError("SELECT 1", {}, Exception("connection unusable")),
        PoolTimeoutError("connection pool timed out"),
        DBAPIError("SELECT 1", {}, Exception("connection lost"), connection_invalidated=True),
        DataApiUnavailableError("RDS Data API unavailable"),
        EndpointConnectionError(endpoint_url="https://rds-data.example"),
    ],
)
def test_database_outage_errors_are_recognized(error) -> None:
    assert outage.is_database_outage(error) is True


def test_none_is_not_an_outage() -> None:
    assert outage.is_database_outage(None) is False


def test_wrapped_outage_is_recognized_through_cause_chain() -> None:
    wrapped = RuntimeError("drain failed")
    wrapped.__cause__ = _outage_error()

    assert outage.is_database_outage(wrapped) is True


def test_wrapped_outage_is_recognized_through_context_chain() -> None:
    try:
        try:
            raise _outage_error()
        except OperationalError:
            raise RuntimeError("drain failed") from None
    except RuntimeError as error:
        assert outage.is_database_outage(error) is True


@pytest.mark.parametrize(
    "error",
    [
        IntegrityError("INSERT INTO artifacts", {}, Exception("duplicate key")),
        ProgrammingError("SELECT FROM", {}, Exception("syntax error")),
        DataApiStatementTimeoutError("statement timed out"),
        ValueError("not a database error"),
    ],
)
def test_permanent_errors_are_not_outages(error) -> None:
    assert outage.is_database_outage(error) is False


def test_wrapped_permanent_error_is_not_an_outage() -> None:
    wrapped = RuntimeError("drain failed")
    wrapped.__cause__ = IntegrityError("INSERT INTO artifacts", {}, Exception("duplicate key"))

    assert outage.is_database_outage(wrapped) is False


def test_exception_chain_cycle_terminates() -> None:
    first = RuntimeError("first")
    second = RuntimeError("second")
    first.__cause__ = second
    second.__cause__ = first

    assert outage.is_database_outage(first) is False


def test_task_store_unavailable_error_is_an_outage() -> None:
    from app.document_parsing.task_service import TaskStoreUnavailableError

    assert outage.is_database_outage(TaskStoreUnavailableError("task store unavailable")) is True


def test_task_store_unavailable_error_with_permanent_cause_is_not_an_outage() -> None:
    from app.document_parsing.task_service import TaskStoreUnavailableError

    wrapped = TaskStoreUnavailableError("task store unavailable")
    wrapped.__cause__ = ProgrammingError("SELECT FROM", {}, Exception("syntax error"))

    assert outage.is_database_outage(wrapped) is False
