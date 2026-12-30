"""Run scoping for task status writes: a superseded run stops writing and stops working."""

from concurrent.futures import ThreadPoolExecutor
from unittest.mock import MagicMock

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import task_service as task_service_module
from app.document_parsing.task_service import (
    TaskService,
    TaskStatus,
    TaskType,
    hold_run,
    is_superseded,
)
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID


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


def _store_run(service: TaskService, task_id: str, run_id: str) -> None:
    applied = service.update_task_status(
        task_id,
        TaskStatus.PENDING,
        result={"execution": {"backend": "celery", "run_id": run_id}},
    )
    assert applied is True


@pytest.mark.parametrize(
    "attempted",
    [TaskStatus.PROCESSING, TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED],
)
def test_a_superseded_run_cannot_write_any_status(service, new_task, attempted):
    task = new_task()
    _store_run(service, task.id, "run-1")
    _store_run(service, task.id, "run-2")

    with hold_run([task.id], "run-1"):
        applied = service.update_task_status(
            task.id,
            attempted,
            progress=77,
            result={"execution": {"backend": "celery", "run_id": "run-1"}},
            error_message="late" if attempted == TaskStatus.FAILED else None,
        )
        assert applied is False

    stored = service.get_task(task.id)
    assert stored.status == TaskStatus.PENDING
    assert stored.progress == 0
    assert stored.error_message is None
    assert stored.result == {"execution": {"backend": "celery", "run_id": "run-2"}}


def test_a_superseded_run_cannot_reopen_or_transition_the_task(service, new_task):
    task = new_task()
    _store_run(service, task.id, "run-1")
    _store_run(service, task.id, "run-2")

    with hold_run([task.id], "run-1"):
        assert service.reopen_task(task.id) is False
        assert service.transition_task(task.id, TaskStatus.PENDING, TaskStatus.PROCESSING, model="other") is False

    stored = service.get_task(task.id)
    assert (stored.status, stored.model) == (TaskStatus.PENDING, "gpt-4")
    assert stored.result["execution"]["run_id"] == "run-2"


def test_the_current_run_writes_and_a_redelivered_run_id_writes(service, new_task):
    task = new_task()
    _store_run(service, task.id, "run-1")

    with hold_run([task.id], "run-1"):
        assert service.update_task_status(task.id, TaskStatus.PROCESSING, progress=20) is True
    with hold_run([task.id], "run-1"):
        assert service.update_task_status(task.id, TaskStatus.COMPLETED, progress=100) is True

    stored = service.get_task(task.id)
    assert (stored.status, stored.progress) == (TaskStatus.COMPLETED, 100)


def test_a_process_without_a_declaration_still_writes(service, new_task):
    task = new_task()
    _store_run(service, task.id, "run-1")

    assert service.update_task_status(task.id, TaskStatus.COMPLETED, progress=100) is True

    assert service.get_task(task.id).status == TaskStatus.COMPLETED


@pytest.mark.parametrize("stored_result", [None, {"execution": {"backend": "celery"}}])
def test_a_stored_task_without_a_run_id_accepts_declared_run_writes(service, new_task, stored_result):
    task = new_task()
    if stored_result is not None:
        assert service.update_task_status(task.id, TaskStatus.PENDING, result=stored_result) is True

    with hold_run([task.id], "run-1"):
        assert service.update_task_status(task.id, TaskStatus.PROCESSING, progress=5) is True

    stored = service.get_task(task.id)
    assert (stored.status, stored.progress) == (TaskStatus.PROCESSING, 5)


def test_hold_run_without_a_run_id_keeps_the_outer_declaration(service, new_task):
    task = new_task()
    _store_run(service, task.id, "run-2")

    with hold_run([task.id], "run-1"):
        with hold_run([task.id], None):
            assert service.update_task_status(task.id, TaskStatus.PROCESSING) is False
        assert service.update_task_status(task.id, TaskStatus.PROCESSING) is False

    assert service.update_task_status(task.id, TaskStatus.PROCESSING) is True


def test_a_superseded_run_is_rejected_in_a_thread_pool_thread(service, new_task):
    task = new_task()
    _store_run(service, task.id, "run-1")
    _store_run(service, task.id, "run-2")

    with hold_run([task.id], "run-1"):
        with ThreadPoolExecutor(max_workers=1) as executor:
            applied = executor.submit(service.update_task_status, task.id, TaskStatus.PROCESSING, 30).result()

    assert applied is False
    stored = service.get_task(task.id)
    assert (stored.status, stored.progress) == (TaskStatus.PENDING, 0)


def test_declaring_one_task_does_not_reject_writes_to_another(service, new_task):
    declared = new_task()
    other = new_task()
    _store_run(service, declared.id, "run-2")
    _store_run(service, other.id, "run-1")

    with hold_run([declared.id], "run-1"):
        assert service.update_task_status(declared.id, TaskStatus.PROCESSING) is False
        assert service.update_task_status(other.id, TaskStatus.PROCESSING, progress=15) is True

    stored = service.get_task(other.id)
    assert (stored.status, stored.progress) == (TaskStatus.PROCESSING, 15)


def test_a_superseded_write_logs_a_structured_rejection(service, new_task, monkeypatch):
    task = new_task()
    _store_run(service, task.id, "run-1")
    _store_run(service, task.id, "run-2")
    warning = MagicMock()
    monkeypatch.setattr(task_service_module.logger, "warning", warning)

    with hold_run([task.id], "run-1"):
        assert service.update_task_status(task.id, TaskStatus.COMPLETED) is False

    warning.assert_called_once()
    extra = warning.call_args.kwargs["extra"]
    assert extra["event_domain"] == "task"
    assert extra["event_action"] == "status_update"
    assert extra["event_outcome"] == "rejected"
    assert extra["task_id"] == task.id
    assert extra["attempted_status"] == "completed"
    assert extra["declared_run_id"] == "run-1"
    assert extra["stored_run_id"] == "run-2"
    assert extra["reason"] == "superseded_run"


def test_is_superseded_compares_the_declared_run_with_the_stored_run(service, new_task):
    task = new_task()
    _store_run(service, task.id, "run-2")

    assert is_superseded(service.get_task(task.id)) is False
    with hold_run([task.id], "run-1"):
        assert is_superseded(service.get_task(task.id)) is True
    with hold_run([task.id], "run-2"):
        assert is_superseded(service.get_task(task.id)) is False


@pytest.mark.parametrize("status", list(TaskStatus))
def test_should_stop_is_true_only_for_cancelled_failed_or_timed_out_tasks(service, new_task, status):
    task = new_task()
    assert service.update_task_status(task.id, status) is True

    stopped = {TaskStatus.CANCELLED, TaskStatus.FAILED, TaskStatus.TIMED_OUT}
    assert service.should_stop(task.id) is (status in stopped)


@pytest.mark.parametrize("backend", ["sqlalchemy", "data_api"])
def test_should_stop_distinguishes_deletion_from_a_read_failure(service, monkeypatch, backend):
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", backend)
    if backend == "data_api":
        store = task_service_module.data_api_tasks
        monkeypatch.setattr(store, "get_task", MagicMock(return_value=None))
    else:
        store = Session
    assert service.should_stop("missing-task") is True

    read = MagicMock(side_effect=RuntimeError("task store unavailable"))
    monkeypatch.setattr(store, "get_task" if backend == "data_api" else "get", read)
    assert service.should_stop("task-1") is False
    read.assert_called_once()


def test_should_stop_is_true_for_a_superseded_run(service, new_task):
    task = new_task()
    _store_run(service, task.id, "run-2")

    assert service.should_stop(task.id) is False
    with hold_run([task.id], "run-1"):
        assert service.should_stop(task.id) is True
    with hold_run([task.id], "run-2"):
        assert service.should_stop(task.id) is False


def test_transition_task_updates_the_model(service, new_task):
    task = new_task()

    applied = service.transition_task(
        task.id,
        TaskStatus.PENDING,
        TaskStatus.PROCESSING,
        model="gpt-5",
        progress=10,
    )

    stored = service.get_task(task.id)
    assert applied is True
    assert (stored.status, stored.model, stored.progress) == (TaskStatus.PROCESSING, "gpt-5", 10)


def test_transition_task_leaves_the_model_unchanged_when_it_loses(service, new_task):
    task = new_task()
    assert service.transition_task(task.id, TaskStatus.PENDING, TaskStatus.PROCESSING, model="first") is True

    applied = service.transition_task(task.id, TaskStatus.PENDING, TaskStatus.PROCESSING, model="second")

    stored = service.get_task(task.id)
    assert applied is False
    assert stored.model == "first"


def test_data_api_transition_passes_run_id_and_model(monkeypatch):
    repo = MagicMock()
    repo.update_task_status.return_value = {"id": "t1"}
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(task_service_module, "data_api_tasks", repo)

    with hold_run(["t1"], "run-1"):
        applied = TaskService().transition_task(
            "t1",
            TaskStatus.PENDING,
            TaskStatus.PROCESSING,
            model="gpt-5",
            progress=25,
        )

    assert applied is True
    kwargs = repo.update_task_status.call_args.kwargs
    assert kwargs["run_id"] == "run-1"
    assert kwargs["model"] == "gpt-5"


def test_data_api_superseded_rejection_logs_the_stored_run(monkeypatch):
    repo = MagicMock()
    repo.update_task_status.return_value = None
    repo.get_task.return_value = {
        "id": "t1",
        "type": "slides",
        "status": "pending",
        "clerk_user_id": "u",
        "created_at": "2026-01-01T00:00:00Z",
        "updated_at": "2026-01-01T00:00:00Z",
        "result": {"execution": {"backend": "celery", "run_id": "run-2"}},
    }
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(task_service_module, "data_api_tasks", repo)
    warning = MagicMock()
    monkeypatch.setattr(task_service_module.logger, "warning", warning)

    with hold_run(["t1"], "run-1"):
        applied = TaskService().update_task_status("t1", TaskStatus.COMPLETED)

    assert applied is False
    assert repo.update_task_status.call_args.kwargs["run_id"] == "run-1"
    warning.assert_called_once()
    extra = warning.call_args.kwargs["extra"]
    assert extra["reason"] == "superseded_run"
    assert extra["stored_run_id"] == "run-2"
