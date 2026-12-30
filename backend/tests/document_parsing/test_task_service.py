"""Tests for TaskService, folder cleanup, and the delete-note endpoint."""

import uuid
from unittest.mock import MagicMock, patch

import pytest
from sqlmodel import Session, select

from app.core.db import engine
from app.core.db_models import NoteTrash, TaskJob
from app.document_parsing import task_service as task_service_module
from app.document_parsing.task_service import (
    TaskService,
    TaskStatus,
    TaskStoreUnavailableError,
    TaskType,
)
from app.notes.trash_store import TrashStore
from tests.conftest import create_user, delete_user


@pytest.fixture
def task_service():
    """Provide a fresh TaskService instance."""
    return TaskService()


def test_data_api_timed_out_update_persists_the_error_message(monkeypatch):
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", "data_api")
    service = TaskService()
    with patch.object(
        task_service_module.data_api_tasks,
        "update_task_status",
        return_value={"id": "task-1", "status": "timed_out"},
    ) as update:
        assert service.update_task_status("task-1", TaskStatus.TIMED_OUT, error_message="Task timed out") is True
    assert update.call_args.kwargs["error_message"] == "Task timed out"


def test_data_api_task_reads_preserve_optional_fallback_and_strict_absence(monkeypatch):
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", "data_api")
    service = TaskService()
    with patch.object(task_service_module.data_api_tasks, "get_task", side_effect=RuntimeError("Unavailable")):
        assert service.get_task("task") is None
        with pytest.raises(TaskStoreUnavailableError, match="Unavailable"):
            service.get_task("task", strict=True)
    with patch.object(task_service_module.data_api_tasks, "get_task", return_value=None):
        assert service.get_task("task", strict=True) is None


def test_local_task_read_strict_wraps_store_failure(monkeypatch):
    service = TaskService()
    monkeypatch.setattr(task_service_module, "Session", MagicMock(side_effect=RuntimeError("db unavailable")))

    with pytest.raises(TaskStoreUnavailableError, match="db unavailable"):
        service.get_task("task", strict=True)
    with pytest.raises(RuntimeError, match="db unavailable"):
        service.get_task("task")


def test_create_task_stores_given_id_and_result_with_the_row():
    service = TaskService()
    username = "create_result_user"
    clerk_id = create_user(username, "pass")
    task_id = "test-create-result-task"
    try:
        task = service.create_task(
            task_type=TaskType.NOTE_GENERATION,
            model="gpt-6-luna",
            original_filename="regenerate",
            clerk_user_id=clerk_id,
            short_id="test-task",
            task_id=task_id,
            result={"regenerate": {"model": "gpt-6-luna", "language": "English"}},
        )

        assert task.id == task_id
        assert task.status == TaskStatus.PENDING
        assert task.result == {"regenerate": {"model": "gpt-6-luna", "language": "English"}}
        stored = service.get_task(task_id)
        assert stored is not None
        assert stored.result == task.result
    finally:
        with Session(engine) as session:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
            session.commit()
        delete_user(clerk_id)


def test_data_api_create_task_inserts_result_with_the_row(monkeypatch):
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", "data_api")
    calls: list[tuple[str, dict]] = []

    class Transaction:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def query(self, sql, parameters):
            calls.append((sql, parameters))
            return [
                {
                    "id": parameters["id"],
                    "clerk_user_id": parameters["clerk_user_id"],
                    "type": parameters["type"],
                    "status": "pending",
                    "folder_id": None,
                    "note_sort_order": 0,
                    "shared_source_task_id": None,
                    "model": parameters["model"],
                    "original_filename": parameters["original_filename"],
                    "short_id": parameters["short_id"],
                    "display_name": None,
                    "progress": 0,
                    "current_step": None,
                    "error_message": None,
                    "result": parameters["result_json"],
                    "created_at": "2026-12-25T00:00:00+00:00",
                    "updated_at": "2026-12-25T00:00:00+00:00",
                }
            ]

    class Database:
        def transaction(self):
            return Transaction()

    monkeypatch.setattr(task_service_module.data_api_tasks, "_database", lambda: Database())

    task = TaskService().create_task(
        task_type=TaskType.NOTE_GENERATION,
        model="gpt-6-luna",
        original_filename="regenerate",
        clerk_user_id="user_data_api",
        short_id="test-task",
        task_id="data-api-task",
        result={"regenerate": {"model": "gpt-6-luna", "language": "English"}},
    )

    sql, parameters = calls[0]
    assert "CAST(:result_json AS jsonb)" in sql
    assert parameters["id"] == "data-api-task"
    assert parameters["result_json"] == '{"regenerate":{"model":"gpt-6-luna","language":"English"}}'
    assert task.id == "data-api-task"
    assert task.result == {"regenerate": {"model": "gpt-6-luna", "language": "English"}}


@pytest.fixture
def seed_tasks(task_service):
    """Create a set of tasks for a user + folder to test cancellation against.

    Returns (task_service, short_id, username, created_task_ids).
    """
    username = "cancel_test_user"
    clerk_id = create_user(username, "pass")
    short_id = "test-folder-abc"

    tasks = []
    # Create tasks in various statuses
    for status in [
        TaskStatus.PENDING,
        TaskStatus.PROCESSING,
        TaskStatus.GENERATING_GRID,
        TaskStatus.FAILED,
        TaskStatus.COMPLETED,
        TaskStatus.CANCELLED,
    ]:
        task = task_service.create_task(
            task_type=TaskType.SLIDES,
            model="gpt-4",
            original_filename="test.pdf",
            clerk_user_id=clerk_id,
            short_id=short_id,
        )
        # Override status to the desired value
        task_service.update_task_status(task.id, status)
        tasks.append((task.id, status))

    yield task_service, short_id, clerk_id, tasks

    try:
        _drop_note_trash(clerk_id, short_id)
        with Session(engine) as session:
            for task_id, _ in tasks:
                job = session.get(TaskJob, task_id)
                if job:
                    session.delete(job)
            session.commit()
        delete_user(clerk_id)
    except Exception:
        pass


def _drop_note_trash(clerk_id: str, task_id: str) -> None:
    with Session(engine) as session:
        row = session.exec(
            select(NoteTrash).where(
                NoteTrash.clerk_user_id == clerk_id,
                NoteTrash.task_id == task_id,
            )
        ).first()
        if row is not None:
            session.delete(row)
            session.commit()


class TestBeginPurge:
    """TrashStore.begin_purge cancels a folder's active tasks and keeps finished history."""

    def test_cancels_active_tasks_and_keeps_finished_ones(self, seed_tasks):
        svc, short_id, clerk_id, tasks = seed_tasks

        TrashStore().begin_purge(clerk_id, short_id)

        assert TrashStore().is_note_trashed(clerk_id, short_id) is True
        active_statuses = {
            TaskStatus.PENDING,
            TaskStatus.PROCESSING,
            TaskStatus.GENERATING_GRID,
        }
        for task_id, original_status in tasks:
            task = svc.get_task(task_id)
            if original_status in active_statuses:
                assert task.status == TaskStatus.CANCELLED
            else:
                assert task.status == original_status

    def test_does_not_cancel_another_users_tasks_in_the_same_folder(self, task_service):
        suffix = uuid.uuid4().hex[:8]
        clerk_a = create_user(f"purge_owner_a_{suffix}", "pass")
        clerk_b = create_user(f"purge_owner_b_{suffix}", "pass")
        short_id = f"shared-folder-{suffix}"
        task_a = task_service.create_task(
            task_type=TaskType.SLIDES,
            model="gpt-4",
            original_filename="a.pdf",
            clerk_user_id=clerk_a,
            short_id=short_id,
        )
        task_b = task_service.create_task(
            task_type=TaskType.SLIDES,
            model="gpt-4",
            original_filename="b.pdf",
            clerk_user_id=clerk_b,
            short_id=short_id,
        )

        try:
            TrashStore().begin_purge(clerk_a, short_id)

            assert task_service.get_task(task_a.id).status == TaskStatus.CANCELLED
            assert task_service.get_task(task_b.id).status == TaskStatus.PENDING
        finally:
            _drop_note_trash(clerk_a, short_id)
            with Session(engine) as session:
                for task_id in (task_a.id, task_b.id):
                    job = session.get(TaskJob, task_id)
                    if job:
                        session.delete(job)
                session.commit()
            delete_user(f"purge_owner_a_{suffix}")
            delete_user(f"purge_owner_b_{suffix}")

    def test_does_not_cancel_other_folders_tasks(self, task_service):
        suffix = uuid.uuid4().hex[:8]
        clerk_id = create_user(f"folder_isolation_user_{suffix}", "pass")
        folder_a = f"folder-a-{suffix}"
        folder_b = f"folder-b-{suffix}"

        task_a = task_service.create_task(
            task_type=TaskType.SLIDES,
            model="gpt-4",
            original_filename="a.pdf",
            clerk_user_id=clerk_id,
            short_id=folder_a,
        )
        task_b = task_service.create_task(
            task_type=TaskType.SLIDES,
            model="gpt-4",
            original_filename="b.pdf",
            clerk_user_id=clerk_id,
            short_id=folder_b,
        )

        try:
            TrashStore().begin_purge(clerk_id, folder_a)

            assert task_service.get_task(task_a.id).status == TaskStatus.CANCELLED
            assert task_service.get_task(task_b.id).status == TaskStatus.PENDING
        finally:
            _drop_note_trash(clerk_id, folder_a)
            with Session(engine) as session:
                for task_id in (task_a.id, task_b.id):
                    job = session.get(TaskJob, task_id)
                    if job:
                        session.delete(job)
                session.commit()
            delete_user(f"folder_isolation_user_{suffix}")

    def test_updated_at_is_set_on_cancellation(self, task_service):
        suffix = uuid.uuid4().hex[:8]
        clerk_id = create_user(f"timestamp_user_{suffix}", "pass")
        short_id = f"timestamp-folder-{suffix}"

        task = task_service.create_task(
            task_type=TaskType.SLIDES,
            model="gpt-4",
            original_filename="test.pdf",
            clerk_user_id=clerk_id,
            short_id=short_id,
        )
        original_updated = task.updated_at

        try:
            TrashStore().begin_purge(clerk_id, short_id)
            updated_task = task_service.get_task(task.id)
            assert updated_task.updated_at >= original_updated
            assert updated_task.status == TaskStatus.CANCELLED
        finally:
            _drop_note_trash(clerk_id, short_id)
            with Session(engine) as session:
                job = session.get(TaskJob, task.id)
                if job:
                    session.delete(job)
                session.commit()
            delete_user(f"timestamp_user_{suffix}")


class TestTaskStatusUpdates:
    """Tests for TaskService.update_task_status behavior."""

    def test_clears_stale_error_message_when_leaving_failed_state(self, task_service):
        """Reopening a failed task for a retry drops the old failed error message."""
        username = "retry_user"
        clerk_id = create_user(username, "pass")
        task = task_service.create_task(
            task_type=TaskType.RECORDING,
            model="gpt-4",
            original_filename="lecture.mp4",
            clerk_user_id=clerk_id,
            short_id="retry-folder",
        )

        try:
            task_service.update_task_status(task.id, TaskStatus.FAILED, error_message="old error")
            failed_task = task_service.get_task(task.id)
            assert failed_task.error_message == "old error"

            task_service.reopen_task(task.id)
            retried_task = task_service.get_task(task.id)
            assert retried_task.status == TaskStatus.PENDING
            assert retried_task.error_message is None
        finally:
            with Session(engine) as session:
                job = session.get(TaskJob, task.id)
                if job:
                    session.delete(job)
                session.commit()
            delete_user(clerk_id)


def test_cancel_superseded_note_tasks_uses_data_api_repository_without_sqlalchemy(
    monkeypatch,
) -> None:
    cancel_failed = MagicMock(return_value=2)
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(task_service_module.data_api_tasks, "cancel_superseded_note_tasks", cancel_failed)
    monkeypatch.setattr(
        task_service_module,
        "Session",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            AssertionError("Data API task cleanup must not open a SQLAlchemy session")
        ),
    )

    cancelled = TaskService().cancel_superseded_note_tasks("lecture-folder", "user_clerk_subject")

    assert cancelled == 2
    cancel_failed.assert_called_once_with("lecture-folder", "user_clerk_subject")


class TestDeleteNoteEndpoint:
    """The delete_note endpoint claims unfinished notes and lets the background sweep clean them."""

    def test_delete_note_claims_unfinished_folder_before_background_sweep(
        self, authenticated_client, created_test_user
    ):
        events: list[tuple[str, tuple]] = []
        with (
            patch(
                "app.document_parsing.unfinished_folders.task_folder_inventory",
                return_value={"task-cancel-test": {"raw.pdf"}},
            ),
            patch(
                "app.notes.trash.delete_unfinished_note",
                side_effect=lambda *args: events.append(("claim", args)),
            ),
            patch(
                "app.notes.trash.sweep_notes",
                side_effect=lambda *args: events.append(("sweep", args)),
            ),
        ):
            response = authenticated_client.delete("/api/html_notes/task/task-cancel-test")

        assert response.status_code == 200
        assert events == [
            ("claim", (created_test_user, f"clerk_{created_test_user}", "task-cancel-test")),
            ("sweep", (created_test_user, f"clerk_{created_test_user}", ["task-cancel-test"])),
        ]

    def test_delete_note_succeeds_even_if_no_tasks_to_cancel(self, authenticated_client):
        """delete_note still works when the folder exists and there are no tasks to cancel."""
        with (
            patch(
                "app.document_parsing.unfinished_folders.task_folder_inventory",
                return_value={"task-no-tasks": set()},
            ),
            patch("app.notes.trash.delete_unfinished_note") as mock_claim,
            patch("app.notes.trash.sweep_notes") as mock_sweep,
        ):
            response = authenticated_client.delete("/api/html_notes/task/task-no-tasks")

            assert response.status_code == 200
            mock_claim.assert_called_once()
            mock_sweep.assert_called_once()

    def test_delete_note_succeeds_when_only_tasks_exist_no_files(self, authenticated_client):
        """A failed generating note with task rows but no stored folder is still accepted."""
        with (
            patch(
                "app.document_parsing.unfinished_folders.task_folder_inventory",
                return_value={},
            ),
            patch("app.notes.crud_routes.task_manager") as mock_tm,
            patch("app.notes.trash.delete_unfinished_note") as mock_claim,
            patch("app.notes.trash.sweep_notes") as mock_sweep,
        ):
            mock_tm.tasks_exist_for_folder.return_value = True

            response = authenticated_client.delete("/api/html_notes/task/task-no-files")

            assert response.status_code == 200
            assert response.json()["success"] is True
            mock_claim.assert_called_once()
            mock_sweep.assert_called_once()

    def test_delete_note_returns_404_when_nothing_to_clean(self, authenticated_client):
        """Returns 404 when there are no task records AND no stored folder."""
        with (
            patch(
                "app.document_parsing.unfinished_folders.task_folder_inventory",
                return_value={},
            ),
            patch("app.notes.crud_routes.task_manager") as mock_tm,
            patch("app.notes.trash.delete_unfinished_note") as mock_claim,
        ):
            mock_tm.tasks_exist_for_folder.return_value = False

            response = authenticated_client.delete("/api/html_notes/task/task-truly-gone")

            assert response.status_code == 404
            mock_claim.assert_not_called()

    def test_delete_note_with_finished_content_moves_to_trash(self, authenticated_client):
        with (
            patch(
                "app.document_parsing.unfinished_folders.task_folder_inventory",
                return_value={"finished": {"note.md"}},
            ),
            patch("app.notes.trash.trash_note", return_value=True) as mock_trash,
            patch("app.notes.trash.delete_unfinished_note") as mock_claim,
            patch("app.notes.trash.sweep_notes") as mock_sweep,
        ):
            response = authenticated_client.delete("/api/html_notes/task/finished")

            assert response.status_code == 200
            assert response.json()["restorable"] is True
            mock_trash.assert_called_once()
            mock_claim.assert_not_called()
            mock_sweep.assert_not_called()

    def test_delete_note_aborts_before_sweep_when_claiming_raises(self, authenticated_client):
        with (
            patch(
                "app.document_parsing.unfinished_folders.task_folder_inventory",
                return_value={"task-cancel-error": {"raw.pdf"}},
            ),
            patch(
                "app.notes.trash.delete_unfinished_note",
                side_effect=RuntimeError("DB error"),
            ),
            patch("app.notes.trash.sweep_notes") as mock_sweep,
        ):
            response = authenticated_client.delete("/api/html_notes/task/task-cancel-error")

            assert response.status_code == 500
            mock_sweep.assert_not_called()


def test_delete_tasks_by_folder_only_removes_requested_types(task_service):
    username = f"delete_types_{uuid.uuid4().hex[:8]}"
    clerk_id = create_user(username, "pass")
    short_id = f"delete-types-{uuid.uuid4().hex[:8]}"
    paper = task_service.create_task(
        task_type=TaskType.PAPER_PARSE,
        model="gpt-4",
        original_filename="paper.pdf",
        clerk_user_id=clerk_id,
        short_id=short_id,
    )
    slides = task_service.create_task(
        task_type=TaskType.SLIDES,
        model="gpt-4",
        original_filename="slides.pdf",
        clerk_user_id=clerk_id,
        short_id=short_id,
    )
    try:
        assert task_service.delete_tasks_by_folder(short_id, clerk_id, task_types=[]) == 0
        assert task_service.get_task(paper.id) is not None

        assert task_service.delete_tasks_by_folder(
            short_id, clerk_id, task_types=[TaskType.PAPER_PARSE]
        ) == 1
        assert task_service.get_task(paper.id) is None
        assert task_service.get_task(slides.id) is not None

        assert task_service.delete_tasks_by_folder(short_id, clerk_id) == 1
        assert task_service.get_task(slides.id) is None
    finally:
        with Session(engine) as session:
            for task_id in (paper.id, slides.id):
                job = session.get(TaskJob, task_id)
                if job:
                    session.delete(job)
            session.commit()
        delete_user(clerk_id)


def test_delete_tasks_by_folder_forwards_types_to_data_api(monkeypatch):
    delete_failed = MagicMock(return_value=1)
    monkeypatch.setattr(task_service_module.settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(task_service_module.data_api_tasks, "delete_tasks_by_folder", delete_failed)
    monkeypatch.setattr(
        task_service_module,
        "Session",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            AssertionError("Data API task cleanup must not open a SQLAlchemy session")
        ),
    )

    deleted = TaskService().delete_tasks_by_folder(
        "folder", "user_clerk", task_types=[TaskType.PAPER_PARSE]
    )

    assert deleted == 1
    delete_failed.assert_called_once_with(
        "folder", "user_clerk", task_types=[TaskType.PAPER_PARSE.value]
    )


def test_should_stop_treats_a_timed_out_task_as_stopped():
    service = TaskService()
    username = f"timed_out_stop_{uuid.uuid4().hex[:8]}"
    clerk_id = create_user(username, "pass")
    task = service.create_task(
        task_type=TaskType.RECORDING,
        model="gpt-4",
        original_filename="lecture.mp4",
        clerk_user_id=clerk_id,
        short_id="timed-out-folder",
    )
    try:
        assert service.update_task_status(task.id, TaskStatus.TIMED_OUT, error_message="worker stopped") is True
        assert service.should_stop(task.id) is True
    finally:
        with Session(engine) as session:
            job = session.get(TaskJob, task.id)
            if job:
                session.delete(job)
            session.commit()
        delete_user(clerk_id)
