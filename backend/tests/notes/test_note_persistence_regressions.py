"""Regression tests for note deletion + ordering persistence."""

from unittest.mock import MagicMock, patch
from uuid import uuid4

from sqlmodel import Session, select

from app.core.db import engine
from app.core.db_models import TaskJob
from app.notes.note_cleanup import delete_task_files_s3 as _delete_task_files_s3
from app.notes.note_helpers import NoteItem
from app.notes.trash_store import TrashSnapshot


class TestDataApiFolderRefresh:
    def test_list_restores_saved_folder_and_order_on_every_refresh(self, unified_authenticated_client, monkeypatch):
        from app.notes import routes

        monkeypatch.setattr(routes.settings, "PERSISTENCE_BACKEND", "data_api")
        with (
            patch("app.notes.trash.get_trash_store", return_value=MagicMock(
                snapshot=MagicMock(return_value=TrashSnapshot(frozenset(), frozenset(), frozenset()))
            )),
            patch.object(routes, "_use_object_storage", return_value=False),
            patch.object(routes, "_list_notes_from_local", side_effect=lambda _: [
                NoteItem(task_id="filed", file_name="note.md", mtime=20, size=10),
                NoteItem(task_id="unfiled", file_name="note.md", mtime=10, size=10),
            ]),
            patch("app.persistence.task_jobs.list_tasks", return_value=[{
                "id": "filed", "folder_id": "course-folder", "note_sort_order": 2,
                "shared_source_task_id": "shared-source",
            }]) as list_tasks,
        ):
            for _ in range(2):
                response = unified_authenticated_client.get("/api/html_notes/list")
                assert response.status_code == 200
                notes = response.json()
                assert [note["task_id"] for note in notes] == ["unfiled", "filed"]
                assert notes[1]["folder_id"] == "course-folder"
                assert notes[1]["sort_order"] == 2
                assert notes[1]["shared_source_task_id"] == "shared-source"
                assert notes[0]["folder_id"] is None
            assert list_tasks.call_count == 2
            list_tasks.assert_called_with("clerk_testuser")


def test_folder_and_membership_survive_reload_and_delete(authenticated_client, monkeypatch):
    from app.notes import routes

    monkeypatch.setattr(routes.settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    task_id = f"task-{uuid4()}"
    with (
        patch.object(routes, "_use_object_storage", return_value=False),
        patch.object(routes, "_list_notes_from_local", side_effect=lambda _: [
            NoteItem(task_id=task_id, file_name="note.md", mtime=20, size=10),
        ]),
    ):
        created = authenticated_client.post("/api/html_notes/folders/", json={"name": "Course"})
        assert created.status_code == 201
        folder_id = created.json()["id"]
        # Empty folders persist independently of note membership.
        assert folder_id in {folder["id"] for folder in authenticated_client.get("/api/html_notes/folders/").json()}
        moved = authenticated_client.patch(f"/api/html_notes/task/{task_id}/folder", json={"folder_id": folder_id})
        assert moved.status_code == 200
        for _ in range(2):
            assert authenticated_client.get("/api/html_notes/list").json()[0]["folder_id"] == folder_id
        assert authenticated_client.delete(f"/api/html_notes/folders/{folder_id}").status_code == 200
        assert authenticated_client.get("/api/html_notes/list").json()[0]["folder_id"] is None


class TestReorderNotesPersistence:
    """Ensure reorder endpoint persists sort state for S3-only notes."""

    def test_reorder_notes_creates_missing_task_rows(self, authenticated_client):
        task_id_1 = f"task-{uuid4()}"
        task_id_2 = f"task-{uuid4()}"

        response = authenticated_client.patch(
            "/api/html_notes/reorder-notes",
            json={"task_ids": [task_id_2, task_id_1]},
        )
        assert response.status_code == 200
        assert response.json().get("success") is True

        with Session(engine) as session:
            rows = session.exec(
                select(TaskJob).where(
                    TaskJob.id.in_([task_id_1, task_id_2]),  # type: ignore[attr-defined]
                )
            ).all()

        assert len(rows) == 2
        by_id = {row.id: row for row in rows}

        assert by_id[task_id_2].note_sort_order == 0
        assert by_id[task_id_1].note_sort_order == 1
        assert by_id[task_id_1].type == "note"
        assert by_id[task_id_2].type == "note"


class TestDeleteTaskS3LegacyPrefixes:
    """Ensure delete covers both new and legacy S3 key layouts."""

    def test_delete_task_files_s3_deletes_new_and_legacy_keys(self):
        mock_s3 = MagicMock()
        mock_s3.list_files_strict.side_effect = [
            [{"name": "users/testuser/tasks/task-abc/note.md"}],
            [{"name": "users/testuser/task/task-abc/old-note.html"}],
            [{"name": "testuser/task/task-abc/legacy-note.html"}],
        ]
        mock_s3.delete_file.return_value = True

        with patch("app.shared.s3_service.S3Service", return_value=mock_s3):
            deleted = _delete_task_files_s3("testuser", "task-abc")

        assert deleted == 3
        # new prefix + two legacy prefixes
        assert mock_s3.list_files_strict.call_count == 3
        deleted_keys = {c.args[0] for c in mock_s3.delete_file.call_args_list}
        assert deleted_keys == {
            "users/testuser/tasks/task-abc/note.md",
            "users/testuser/task/task-abc/old-note.html",
            "testuser/task/task-abc/legacy-note.html",
        }
