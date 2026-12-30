"""A note task waiting for the user's outline review: persisted state, one-shot resume, restart and delete rules."""

from unittest.mock import MagicMock

import pytest
from sqlmodel import Session, select

from app.core.db import engine
from app.core.db_models import NoteTrash, TaskJob
from app.document_parsing import task_service as task_service_module
from app.document_parsing.task_service import TaskService, TaskStatus, TaskType
from app.notes.trash_store import TrashStore
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID


@pytest.fixture
def service():
    return TaskService()


@pytest.fixture
def new_task(service, unified_test_user):
    created: list[str] = []

    def _make(status: TaskStatus | None = None, short_id: str | None = None, task_type=TaskType.NOTE_GENERATION):
        task = service.create_task(
            task_type=task_type,
            model="gpt-4",
            original_filename="note",
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            short_id=short_id,
        )
        created.append(task.id)
        if status:
            service.update_task_status(task.id, status, progress=40)
        return task

    yield _make
    with Session(engine) as session:
        for task_id in created:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
        session.commit()


def test_transition_moves_a_task_only_out_of_the_expected_status_and_only_once(service, new_task):
    task = new_task(TaskStatus.AWAITING_OUTLINE_REVIEW)

    first = service.transition_task(task.id, TaskStatus.AWAITING_OUTLINE_REVIEW, TaskStatus.PROCESSING, progress=25)
    second = service.transition_task(task.id, TaskStatus.AWAITING_OUTLINE_REVIEW, TaskStatus.PROCESSING, progress=25)

    assert (first, second) == (True, False)
    assert service.get_task(task.id).status == TaskStatus.PROCESSING


@pytest.mark.parametrize("status", [TaskStatus.PROCESSING, TaskStatus.CANCELLED, TaskStatus.FAILED])
def test_transition_leaves_a_task_in_any_other_status_untouched(service, new_task, status):
    task = new_task(status)

    applied = service.transition_task(task.id, TaskStatus.AWAITING_OUTLINE_REVIEW, TaskStatus.PROCESSING, progress=99)

    stored = service.get_task(task.id)
    assert applied is False
    assert (stored.status, stored.progress) == (status, 40)


def test_a_cancelled_task_cannot_enter_the_review_wait(service, new_task):
    task = new_task(TaskStatus.CANCELLED)

    assert service.update_task_status(task.id, TaskStatus.AWAITING_OUTLINE_REVIEW) is False
    assert service.get_task(task.id).status == TaskStatus.CANCELLED


def test_a_task_waiting_for_review_is_recoverable_and_not_failed_by_a_restart(service, new_task):
    task = new_task(TaskStatus.AWAITING_OUTLINE_REVIEW)

    service.fail_api_process_tasks()

    assert service.get_task(task.id).status == TaskStatus.AWAITING_OUTLINE_REVIEW
    assert task.id in service.get_active_tasks(UNIFIED_TEST_USER_CLERK_ID)


def test_purging_a_folder_cancels_the_one_waiting_for_review(service, new_task):
    task = new_task(TaskStatus.AWAITING_OUTLINE_REVIEW, short_id="review-folder")

    try:
        TrashStore().begin_purge(UNIFIED_TEST_USER_CLERK_ID, "review-folder")

        assert service.get_task(task.id).status == TaskStatus.CANCELLED
        assert service.transition_task(task.id, TaskStatus.AWAITING_OUTLINE_REVIEW, TaskStatus.PROCESSING) is False
    finally:
        with Session(engine) as session:
            marker = session.exec(
                select(NoteTrash).where(
                    NoteTrash.clerk_user_id == UNIFIED_TEST_USER_CLERK_ID,
                    NoteTrash.task_id == "review-folder",
                )
            ).first()
            if marker is not None:
                session.delete(marker)
                session.commit()


def test_a_new_note_generation_supersedes_failed_and_waiting_note_tasks(service, new_task):
    tasks = [
        new_task(status, short_id="supersede-folder")
        for status in (TaskStatus.FAILED, TaskStatus.AWAITING_OUTLINE_REVIEW, TaskStatus.PROCESSING)
    ]

    cancelled = service.cancel_superseded_note_tasks("supersede-folder", UNIFIED_TEST_USER_CLERK_ID)

    assert cancelled == 2
    assert [service.get_task(t.id).status for t in tasks] == [
        TaskStatus.CANCELLED,
        TaskStatus.CANCELLED,
        TaskStatus.PROCESSING,
    ]


def test_data_api_transition_blocks_every_status_but_the_expected_one(monkeypatch):
    repo = MagicMock()
    repo.update_task_status.return_value = {"id": "t1"}
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(task_service_module, "data_api_tasks", repo)

    applied = TaskService().transition_task("t1", TaskStatus.AWAITING_OUTLINE_REVIEW, TaskStatus.PROCESSING)

    assert applied is True
    blocked = repo.update_task_status.call_args.kwargs["blocked_statuses"]
    assert set(blocked) == {s.value for s in TaskStatus} - {"awaiting_outline_review"}


def _age(task_id: str, hours: int) -> None:
    from datetime import datetime, timedelta, timezone

    with Session(engine) as session:
        job = session.get(TaskJob, task_id)
        job.created_at = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=hours)
        session.add(job)
        session.commit()


def test_a_paused_review_stays_recoverable_past_the_24h_window(service, new_task):
    paused = new_task(TaskStatus.AWAITING_OUTLINE_REVIEW, short_id="old-review")
    failed = new_task(TaskStatus.FAILED, short_id="old-failed")
    fresh = new_task(TaskStatus.PROCESSING, short_id="fresh-run")
    _age(paused.id, 60)
    _age(failed.id, 60)

    active = service.get_active_tasks(UNIFIED_TEST_USER_CLERK_ID)

    assert paused.id in active
    assert failed.id not in active
    assert fresh.id in active


def test_incomplete_folder_tasks_include_a_paused_review(service, new_task):
    paused = new_task(TaskStatus.AWAITING_OUTLINE_REVIEW, short_id="incomplete-folder")

    found = service.get_incomplete_tasks_by_folder("incomplete-folder", UNIFIED_TEST_USER_CLERK_ID)

    assert [task.id for task in found] == [paused.id]


def test_active_statuses_cover_the_paused_review():
    assert task_service_module.ACTIVE_STATUSES == {
        TaskStatus.UPLOADING,
        TaskStatus.PENDING,
        TaskStatus.PROCESSING,
        TaskStatus.GENERATING_GRID,
        TaskStatus.AWAITING_OUTLINE_REVIEW,
    }
