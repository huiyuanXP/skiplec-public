"""Task status rules: terminal states are left only through the explicit reopen operation."""

from unittest.mock import MagicMock

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import task_service as task_service_module
from app.document_parsing.task_service import TaskService, TaskStatus, TaskType
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

TERMINAL = [
    TaskStatus.COMPLETED,
    TaskStatus.FAILED,
    TaskStatus.CANCELLED,
    TaskStatus.TIMED_OUT,
]


@pytest.fixture
def service():
    return TaskService()


@pytest.fixture
def new_task(service, unified_test_user):
    created: list[str] = []

    def _make():
        task = service.create_task(
            task_type=TaskType.SLIDES,
            model="gpt-4",
            original_filename="lecture.pdf",
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
        )
        created.append(task.id)
        return task

    yield _make
    with Session(engine) as session:
        for task_id in created:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
        session.commit()


@pytest.mark.parametrize("terminal", TERMINAL)
def test_terminal_status_is_not_overwritten_by_a_late_processing_update(service, new_task, terminal):
    task = new_task()
    service.update_task_status(task.id, terminal, progress=40, error_message="boom" if terminal == TaskStatus.FAILED else None)

    applied = service.update_task_status(
        task.id, TaskStatus.PROCESSING, progress=70, result={"late": True}
    )

    stored = service.get_task(task.id)
    assert applied is False
    assert stored.status == terminal
    assert stored.progress == 40
    assert "late" not in (stored.result or {})


def test_a_cancelled_task_stays_cancelled_when_the_worker_reports_failure_or_completion(service, new_task):
    task = new_task()
    service.update_task_status(task.id, TaskStatus.CANCELLED)

    assert service.update_task_status(task.id, TaskStatus.FAILED, error_message="late") is False
    assert service.update_task_status(task.id, TaskStatus.COMPLETED, progress=100) is False

    assert service.get_task(task.id).status == TaskStatus.CANCELLED


def test_active_updates_and_first_terminal_transition_are_applied(service, new_task):
    task = new_task()

    assert service.update_task_status(task.id, TaskStatus.PROCESSING, progress=10) is True
    assert service.update_task_status(task.id, TaskStatus.GENERATING_GRID, progress=60) is True
    assert service.update_task_status(task.id, TaskStatus.COMPLETED, progress=100) is True

    assert service.get_task(task.id).status == TaskStatus.COMPLETED


def test_a_terminal_task_accepts_a_result_update_that_keeps_its_status(service, new_task):
    task = new_task()
    service.update_task_status(task.id, TaskStatus.COMPLETED, progress=100, result={"a": 1})

    assert service.update_task_status(task.id, TaskStatus.COMPLETED, result={"b": 2}) is True

    assert service.get_task(task.id).result == {"a": 1, "b": 2}


def test_updating_a_missing_task_reports_not_applied(service):
    assert service.update_task_status("missing-task", TaskStatus.PROCESSING) is False


@pytest.mark.parametrize("terminal", [TaskStatus.FAILED, TaskStatus.CANCELLED, TaskStatus.TIMED_OUT])
def test_reopen_returns_a_terminal_task_to_pending_and_clears_the_error(service, new_task, terminal):
    task = new_task()
    service.update_task_status(
        task.id, terminal, progress=55, error_message="old error", result={"inputs": {"keys": ["k"]}}
    )

    reopened = service.reopen_task(task.id)

    stored = service.get_task(task.id)
    assert reopened is True
    assert stored.status == TaskStatus.PENDING
    assert stored.progress == 0
    assert stored.error_message is None
    assert stored.result == {"inputs": {"keys": ["k"]}}
    assert service.update_task_status(task.id, TaskStatus.PROCESSING, progress=2) is True


def test_reopen_merges_the_preserved_result_and_resets_progress(service, new_task):
    task = new_task()
    service.update_task_status(task.id, TaskStatus.FAILED, progress=80, error_message="x")

    service.reopen_task(task.id, result={"storage": {"prefix": "p/"}})

    stored = service.get_task(task.id)
    assert stored.result == {"storage": {"prefix": "p/"}}


def test_reopen_of_a_missing_task_reports_not_applied(service):
    assert service.reopen_task("missing-task") is False


def test_data_api_update_rejected_by_the_row_guard_reports_not_applied(monkeypatch):
    cancelled_row = {
        "id": "t1",
        "type": "slides",
        "status": "cancelled",
        "clerk_user_id": "u",
        "created_at": "2026-01-01T00:00:00Z",
        "updated_at": "2026-01-01T00:00:00Z",
    }
    repo = MagicMock()
    repo.update_task_status.return_value = None
    repo.get_task.return_value = cancelled_row
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(task_service_module, "data_api_tasks", repo)

    applied = TaskService().update_task_status("t1", TaskStatus.PROCESSING, progress=5)

    assert applied is False
    blocked = repo.update_task_status.call_args.kwargs["blocked_statuses"]
    assert set(blocked) == {"completed", "failed", "cancelled", "timed_out"}


def test_data_api_update_allows_a_terminal_status_to_repeat(monkeypatch):
    repo = MagicMock()
    repo.update_task_status.return_value = {"id": "t1"}
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(task_service_module, "data_api_tasks", repo)

    assert TaskService().update_task_status("t1", TaskStatus.COMPLETED, result={"a": 1}) is True

    blocked = repo.update_task_status.call_args.kwargs["blocked_statuses"]
    assert set(blocked) == {"failed", "cancelled", "timed_out"}
