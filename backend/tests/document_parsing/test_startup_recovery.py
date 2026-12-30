"""Startup recovery fails only the tasks that ran inside the API process that just restarted."""

import asyncio
import time
from datetime import UTC, datetime, timedelta

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing.task_service import (
    TaskService,
    TaskStatus,
    TaskType,
)
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

ACTIVE = [
    TaskStatus.UPLOADING,
    TaskStatus.PENDING,
    TaskStatus.PROCESSING,
    TaskStatus.GENERATING_GRID,
]


@pytest.fixture
def task_service():
    return TaskService()


@pytest.fixture
def make_task(task_service, unified_test_user):
    task_ids: list[str] = []

    def _make(
        status=TaskStatus.PROCESSING,
        backend: str | None = None,
        task_type=TaskType.SLIDES,
        run_id: str | None = None,
        age: timedelta | None = None,
    ):
        task = task_service.create_task(
            task_type=task_type,
            model="gpt-4",
            original_filename="lecture.pdf",
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
        )
        task_ids.append(task.id)
        execution = {"backend": backend} if backend else None
        if execution is not None and run_id is not None:
            execution["run_id"] = run_id
        result = {"execution": execution} if execution else None
        task_service.update_task_status(task.id, status, progress=50, result=result)
        if age is not None:
            when = datetime.now(UTC).replace(tzinfo=None) - age
            with Session(engine) as session:
                row = session.get(TaskJob, task.id)
                assert row is not None
                row.created_at = when
                row.updated_at = when
                session.add(row)
                session.commit()
        return task.id

    yield _make
    with Session(engine) as session:
        for task_id in task_ids:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
        session.commit()


@pytest.mark.parametrize("status", ACTIVE)
def test_active_task_without_a_runtime_owner_is_failed(task_service, make_task, status):
    task_id = make_task(status)

    cleaned = task_service.fail_api_process_tasks()

    assert cleaned >= 1
    updated = task_service.get_task(task_id)
    assert updated.status == TaskStatus.FAILED
    assert "server restarted" in updated.error_message


@pytest.mark.parametrize("backend", ["celery", "lambda", "ecs_oneoff"])
@pytest.mark.parametrize("status", ACTIVE)
def test_active_task_owned_by_another_runtime_is_left_alone(task_service, make_task, backend, status):
    task_id = make_task(status, backend=backend)

    task_service.fail_api_process_tasks()

    updated = task_service.get_task(task_id)
    assert updated.status == status
    assert updated.error_message is None
    assert updated.progress == 50


def test_work_recorded_as_api_process_is_failed_on_restart(task_service, make_task):
    task_id = make_task(TaskStatus.PROCESSING, backend="api")

    task_service.fail_api_process_tasks()

    assert task_service.get_task(task_id).status == TaskStatus.FAILED


def test_only_api_process_tasks_are_counted_and_failed(task_service, make_task):
    task_service.fail_api_process_tasks()
    api_ids = [make_task(TaskStatus.PROCESSING), make_task(TaskStatus.PENDING)]
    celery_id = make_task(TaskStatus.PROCESSING, backend="celery")
    done_id = make_task(TaskStatus.COMPLETED)

    cleaned = task_service.fail_api_process_tasks()

    assert cleaned == 2
    assert [task_service.get_task(task_id).status for task_id in api_ids] == [TaskStatus.FAILED] * 2
    assert task_service.get_task(celery_id).status == TaskStatus.PROCESSING
    assert task_service.get_task(done_id).status == TaskStatus.COMPLETED


@pytest.mark.parametrize("status", [TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED])
def test_terminal_tasks_are_not_touched(task_service, make_task, status):
    task_id = make_task(status)

    task_service.fail_api_process_tasks()

    assert task_service.get_task(task_id).status == status


def test_a_failed_task_keeps_its_original_error(task_service, make_task):
    task_id = make_task(TaskStatus.PENDING)
    task_service.update_task_status(task_id, TaskStatus.FAILED, error_message="Original error")

    task_service.fail_api_process_tasks()

    assert task_service.get_task(task_id).error_message == "Original error"


def test_returns_zero_when_no_api_process_task_is_active(task_service, make_task):
    task_service.fail_api_process_tasks()
    make_task(TaskStatus.PROCESSING, backend="celery")
    make_task(TaskStatus.COMPLETED)

    assert task_service.fail_api_process_tasks() == 0


def test_startup_settles_lost_celery_runs_in_the_background_and_keeps_queued_ones(
    task_service, make_task, monkeypatch
):
    from app import main
    from app.document_parsing import run_liveness
    from app.document_parsing.task_service import task_manager
    from tests.document_parsing.test_run_liveness import FakeRedis

    lost_id = make_task(
        TaskStatus.PROCESSING,
        backend="celery",
        run_id="startup-lost",
        age=timedelta(minutes=5),
    )
    queued_id = make_task(
        TaskStatus.PENDING,
        backend="celery",
        run_id="startup-queued",
        age=timedelta(hours=25),
    )
    broker = FakeRedis()
    broker.queue("startup-queued", "default_queue")
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    monkeypatch.setattr(
        run_liveness,
        "_postgres_started_at",
        lambda: datetime.now(UTC) - timedelta(hours=1),
    )
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)
    monkeypatch.setattr(
        run_liveness,
        "_active_celery_tasks",
        lambda: [task_service.get_task(lost_id), task_service.get_task(queued_id)],
    )
    monkeypatch.setattr(task_manager, "fail_api_process_tasks", lambda: 0)

    asyncio.run(main.startup_event())

    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        lost = task_service.get_task(lost_id)
        if lost is not None and lost.status is TaskStatus.TIMED_OUT:
            break
        time.sleep(0.01)
    time.sleep(0.05)
    lost = task_service.get_task(lost_id)
    assert lost.status is TaskStatus.TIMED_OUT
    assert lost.error_message == run_liveness.LOST_RUN_MESSAGE
    queued = task_service.get_task(queued_id)
    assert queued.status is TaskStatus.PENDING
    assert queued.error_message is None
