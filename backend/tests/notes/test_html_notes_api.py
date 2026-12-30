"""Tests for HTML notes API endpoints."""

from datetime import datetime
from unittest.mock import MagicMock, patch
from uuid import uuid4

import pytest
from botocore.exceptions import ClientError, ReadTimeoutError
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.shared.document_ownership import DocumentOwnershipStorageError
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID


class TestHtmlNotesAPI:
    """Test suite for HTML notes API endpoints."""

    @pytest.mark.parametrize(
        "error",
        [
            ReadTimeoutError(endpoint_url="http://object-storage"),
            ClientError({"Error": {"Code": "SlowDown"}}, "ListObjectsV2"),
        ],
    )
    def test_list_notes_storage_failure_is_retryable(self, authenticated_client, error):
        with (
            patch("app.notes.routes._use_object_storage", return_value=True),
            patch("app.notes.routes._list_notes_from_s3", side_effect=error),
        ):
            response = authenticated_client.get("/api/html_notes/list")

        assert response.status_code == 503
        assert response.json()["detail"] == "Could not list your notes; try again later"

    def test_list_notes_requires_paper_ownership(self, authenticated_client):
        with patch("app.notes.routes.paper_document_ids", side_effect=DocumentOwnershipStorageError):
            response = authenticated_client.get("/api/html_notes/list")

        assert response.status_code == 503
        assert response.json()["detail"] == "Document storage is temporarily unavailable"

    def test_list_html_notes_empty(self, authenticated_client, test_data_dir):
        """Test listing HTML notes when no notes exist."""
        with patch("app.notes.routes._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.routes.get_user_tasks_dir") as mock_dir:
                # Create empty task directory
                task_base = test_data_dir / "empty_task"
                task_base.mkdir(parents=True, exist_ok=True)
                mock_dir.return_value = str(task_base)

                response = authenticated_client.get("/api/html_notes/list")

                assert response.status_code == 200
                data = response.json()
                assert isinstance(data, list)
                assert len(data) == 0

    def test_list_html_notes_from_s3(self, authenticated_client):
        """Test listing HTML notes from S3."""
        with patch("app.notes.routes._use_object_storage") as mock_storage:
            mock_storage.return_value = True
            with patch("app.notes.routes.S3Service") as mock_s3:
                mock_instance = MagicMock()
                mock_instance.list_files.return_value = [
                    {"name": "testuser/task/test-task-1/note.html", "size": 1000, "last_modified": datetime.now()},
                    {"name": "testuser/task/test-task-2/note.html", "size": 2000, "last_modified": datetime.now()},
                ]
                mock_s3.return_value = mock_instance

                response = authenticated_client.get("/api/html_notes/list")
                assert response.status_code == 200

    def test_list_html_notes_unauthenticated(self, client):
        """Test listing HTML notes without authentication."""
        response = client.get("/api/html_notes/list")
        assert response.status_code == 401

    def test_get_html_content(self, authenticated_client, test_data_dir):
        """Test getting HTML content."""
        with patch("app.notes.note_helpers._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve:
                # Create task directory with HTML file
                task_dir = test_data_dir / "task-123"
                task_dir.mkdir(parents=True, exist_ok=True)
                html_file = task_dir / "note.html"
                html_content = "<html><head></head><body><h1>Test Note</h1></body></html>"
                html_file.write_text(html_content, encoding="utf-8")

                mock_resolve.return_value = str(task_dir)

                response = authenticated_client.get("/api/html_notes/task/task-123/html/note.html")

                assert response.status_code == 200
                assert "text/html" in response.headers.get("content-type", "")
                # Check that base tag was injected
                assert "<base href=" in response.text

    def test_get_html_content_serves_note_without_google_fonts(self, authenticated_client, test_data_dir):
        with (
            patch("app.notes.note_helpers._use_object_storage", return_value=False),
            patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve,
        ):
            task_dir = test_data_dir / "task-fonts"
            task_dir.mkdir(parents=True, exist_ok=True)
            stored = (
                '<html><head><link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet">'
                "</head><body>记忆</body></html>"
            )
            html_file = task_dir / "note.html"
            html_file.write_text(stored, encoding="utf-8")
            mock_resolve.return_value = str(task_dir)

            response = authenticated_client.get("/api/html_notes/task/task-fonts/html/note.html")

            assert response.status_code == 200
            assert "fonts.googleapis.com" not in response.text
            assert "记忆" in response.text
            assert html_file.read_text(encoding="utf-8") == stored

    def test_get_html_content_not_found(self, authenticated_client, test_data_dir):
        """Test getting HTML content for non-existent file."""
        with patch("app.notes.note_helpers._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve:
                task_dir = test_data_dir / "task-nonexistent"
                task_dir.mkdir(parents=True, exist_ok=True)
                mock_resolve.return_value = str(task_dir)

                response = authenticated_client.get("/api/html_notes/task/task-123/html/nonexistent.html")

                assert response.status_code == 404

    def test_get_html_content_invalid_filename(self, authenticated_client):
        """Test getting HTML content with invalid filename."""
        # Filename with path traversal attempt - should return 400 or 404
        response = authenticated_client.get("/api/html_notes/task/task-123/html/../../../etc/passwd")
        assert response.status_code in [400, 404]

    def test_get_html_content_non_html_file(self, authenticated_client):
        """Test getting content for non-HTML file."""
        response = authenticated_client.get("/api/html_notes/task/task-123/html/test.txt")
        assert response.status_code == 400

    def test_get_html_content_path_traversal_protection(self, authenticated_client):
        """Test that path traversal is blocked in HTML content."""
        # Various path traversal attempts
        test_cases = [
            "/api/html_notes/task/../other-task/html/note.html",
            "/api/html_notes/task/task-123/html/..%2F..%2Fetc%2Fpasswd",
            "/api/html_notes/task/task-123/html/subdir/../../../etc/passwd",
        ]
        for test_path in test_cases:
            response = authenticated_client.get(test_path)
            # Should return 400 or 404, not expose files
            assert response.status_code in [400, 404]

    def test_get_html_content_from_s3(self, authenticated_client):
        """Test getting HTML content from S3."""
        with patch("app.notes.note_helpers._use_object_storage") as mock_storage:
            mock_storage.return_value = True
            with patch("app.notes.note_helpers.S3Service") as mock_s3:
                mock_instance = MagicMock()
                mock_body = MagicMock()
                mock_body.read.return_value = b"<html><head></head><body>S3 Content</body></html>"
                mock_instance.s3_client.get_object.return_value = {"Body": mock_body}
                mock_s3.return_value = mock_instance

                response = authenticated_client.get("/api/html_notes/task/task-123/html/note.html")
                assert response.status_code == 200

    def test_get_html_content_unauthenticated(self, client):
        """Test getting HTML content without authentication."""
        response = client.get("/api/html_notes/task/task-123/html/note.html")
        assert response.status_code == 401

    def test_get_static_file(self, authenticated_client, test_data_dir):
        """Test serving static files."""
        with patch("app.notes.export_routes._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.export_routes.resolve_user_task_folder") as mock_resolve:
                # Create task directory with static file
                task_dir = test_data_dir / "task-static"
                task_dir.mkdir(parents=True, exist_ok=True)
                static_file = task_dir / "image.png"
                static_file.write_bytes(b"\x89PNG\r\n\x1a\n")  # PNG header

                mock_resolve.return_value = str(task_dir)

                response = authenticated_client.get("/api/html_notes/task/task-static/file/image.png")

                assert response.status_code == 200
                assert "image/png" in response.headers.get("content-type", "")

    def test_get_static_file_not_found(self, authenticated_client, test_data_dir):
        """Test serving non-existent static file."""
        with patch("app.notes.export_routes._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.export_routes.resolve_user_task_folder") as mock_resolve:
                task_dir = test_data_dir / "task-static-notfound"
                task_dir.mkdir(parents=True, exist_ok=True)
                mock_resolve.return_value = str(task_dir)

                response = authenticated_client.get("/api/html_notes/task/task-123/file/nonexistent.png")

                assert response.status_code == 404

    def test_get_static_file_path_traversal_protection(self, authenticated_client, test_data_dir):
        """Test that path traversal is blocked for static files."""
        with patch("app.notes.export_routes._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.export_routes.resolve_user_task_folder") as mock_resolve:
                task_dir = test_data_dir / "task-traversal"
                task_dir.mkdir(parents=True, exist_ok=True)
                mock_resolve.return_value = str(task_dir)

                # Path traversal attempts
                test_cases = [
                    "/api/html_notes/task/task-123/file/../../../etc/passwd",
                    "/api/html_notes/task/task-123/file/..%2F..%2Fetc%2Fpasswd",
                    "/api/html_notes/task/task-123/file/subdir/../../etc/passwd",
                ]
                for test_path in test_cases:
                    response = authenticated_client.get(test_path)
                    # Should return 403, 404, or similar error
                    assert response.status_code in [403, 404]

    def test_get_static_file_from_s3(self, authenticated_client):
        """Test serving static files from S3."""
        with patch("app.notes.export_routes._use_object_storage") as mock_storage:
            mock_storage.return_value = True
            with patch("app.notes.export_routes.S3Service") as mock_s3:
                mock_instance = MagicMock()
                mock_body = MagicMock()
                mock_body.iter_chunks.return_value = iter([b"\x89PNG\r\n\x1a\n"])
                mock_instance.s3_client.get_object.return_value = {"Body": mock_body, "ContentType": "image/png"}
                mock_s3.return_value = mock_instance

                response = authenticated_client.get("/api/html_notes/task/task-123/file/image.png")
                assert response.status_code == 200

    def test_get_static_file_nested_path(self, authenticated_client, test_data_dir):
        """Test serving static files from nested paths."""
        with patch("app.notes.export_routes._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.export_routes.resolve_user_task_folder") as mock_resolve:
                # Create nested directory structure
                task_dir = test_data_dir / "task-nested"
                task_dir.mkdir(parents=True, exist_ok=True)
                subdir = task_dir / "assets" / "images"
                subdir.mkdir(parents=True, exist_ok=True)
                static_file = subdir / "logo.png"
                static_file.write_bytes(b"\x89PNG\r\n\x1a\n")

                mock_resolve.return_value = str(task_dir)

                response = authenticated_client.get("/api/html_notes/task/task-nested/file/assets/images/logo.png")

                assert response.status_code == 200
                assert "image/png" in response.headers.get("content-type", "")

    def test_get_static_file_unauthenticated(self, client):
        """Test serving static files without authentication."""
        response = client.get("/api/html_notes/task/task-123/file/image.png")
        assert response.status_code == 401

    def test_get_html_with_code_fence(self, authenticated_client, test_data_dir):
        """Test getting HTML content that's wrapped in code fences."""
        with patch("app.notes.note_helpers._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve:
                task_dir = test_data_dir / "task-fence"
                task_dir.mkdir(parents=True, exist_ok=True)
                html_file = task_dir / "note.html"
                # Content wrapped in markdown code fence
                html_content = """```html
<html>
<head></head>
<body>
<h1>Test Note</h1>
</body>
</html>
```"""
                html_file.write_text(html_content, encoding="utf-8")

                mock_resolve.return_value = str(task_dir)

                response = authenticated_client.get("/api/html_notes/task/task-fence/html/note.html")

                assert response.status_code == 200
                # Code fence should be stripped
                assert "```" not in response.text
                assert "<html>" in response.text


class TestDeleteNoteAPI:
    """Test suite for HTML note deletion API endpoint."""

    def test_delete_note_local_success(self, authenticated_client, created_test_user):
        """Deleting an unfinished note claims its marker and schedules the sweep."""
        with (
            patch(
                "app.document_parsing.unfinished_folders.task_folder_inventory",
                return_value={"task-to-delete": {"raw.pdf"}},
            ),
            patch("app.notes.trash.delete_unfinished_note") as mock_claim,
            patch("app.notes.trash.sweep_notes") as mock_sweep,
        ):
            response = authenticated_client.delete("/api/html_notes/task/task-to-delete")

            assert response.status_code == 200
            data = response.json()
            assert data["success"] is True
            assert data["task_id"] == "task-to-delete"
            assert "deletion initiated" in data["message"]
            mock_claim.assert_called_once_with(
                created_test_user, f"clerk_{created_test_user}", "task-to-delete"
            )
            mock_sweep.assert_called_once_with(
                created_test_user, f"clerk_{created_test_user}", ["task-to-delete"]
            )

    def test_delete_note_not_found(self, authenticated_client, test_data_dir):
        """Test deletion of non-existent note."""
        with (
            patch(
                "app.document_parsing.unfinished_folders.task_folder_inventory",
                return_value={},
            ),
            patch("app.notes.crud_routes.task_manager") as mock_tasks,
            patch("app.notes.trash.delete_unfinished_note") as mock_claim,
        ):
            mock_tasks.tasks_exist_for_folder.return_value = False

            response = authenticated_client.delete("/api/html_notes/task/non-existent-task")

            assert response.status_code == 404
            assert "not found" in response.json()["detail"].lower()
            mock_claim.assert_not_called()

    def test_delete_note_invalid_task_id(self, authenticated_client):
        """Test deletion with invalid task ID (path traversal attempt)."""
        test_cases = [
            "task-123/../other-task",
            "../../../etc",
            "task/nested",
            "task\\nested",
        ]
        for task_id in test_cases:
            response = authenticated_client.delete(f"/api/html_notes/task/{task_id}")
            # Should return 400, 404, 405 or 500 for invalid/path traversal attempts
            # 405 can occur when the path doesn't match any route
            # 500 can occur in CI when S3_ENDPOINT_URL is empty and causes an internal error
            assert response.status_code in [400, 404, 405, 500]

    def test_delete_note_unauthenticated(self, client):
        """Test deletion without authentication."""
        response = client.delete("/api/html_notes/task/some-task-id")
        assert response.status_code == 401

    def test_delete_note_s3_success(self, authenticated_client_with_user):
        """A finished note stays restorable until purge, which owns only its exact folder."""
        from app.shared.s3_service import S3Service

        client, username = authenticated_client_with_user
        task = "task-s3-delete"
        prefix = f"{username}/task/{task}/"
        targets = {prefix + "note.html", prefix + "slides_img/slide1.png"}
        protected = {f"{username}/task/{task}-copy/note.html", f"{username}_other/task/{task}/note.html"}
        storage = S3Service()
        strict_list = storage.list_files_strict

        def list_with_neighbors(**kwargs):
            objects = strict_list(**kwargs)
            if kwargs.get("prefix") == prefix:
                # Exercise the server's ownership check even if storage returns extra keys.
                objects.extend({"name": key} for key in protected)
            return objects

        try:
            for key in targets | protected:
                assert storage.put_object_bytes(key, b"original")
            response = client.delete(f"/api/html_notes/task/{task}")
            assert response.status_code == 200, response.text
            assert response.json()["success"] is True
            assert response.json()["restorable"] is True
            assert all(storage.object_exists(key, strict=True) for key in targets)

            with patch.object(S3Service, "list_files_strict", side_effect=list_with_neighbors) as listing:
                purge = client.delete(f"/api/html_notes/trash/note/{task}")
            assert purge.status_code == 200, purge.text
            listing.assert_any_call(prefix=prefix)
            assert not any(storage.object_exists(key, strict=True) for key in targets)
            assert all(storage.object_exists(key, strict=True) for key in protected)
        finally:
            for key in targets | protected:
                storage.delete_file(key, missing_ok=True)

    def test_delete_note_s3_empty(self, authenticated_client):
        """An existing DB task is accepted even when its storage folder is missing."""
        with (
            patch(
                "app.document_parsing.unfinished_folders.task_folder_inventory",
                return_value={},
            ),
            patch("app.notes.crud_routes.task_manager") as mock_tasks,
            patch("app.notes.trash.delete_unfinished_note") as mock_claim,
            patch("app.notes.trash.sweep_notes") as mock_sweep,
        ):
            mock_tasks.tasks_exist_for_folder.return_value = True

            response = authenticated_client.delete("/api/html_notes/task/empty-task")

            assert response.status_code == 200
            mock_claim.assert_called_once()
            mock_sweep.assert_called_once()

    def test_delete_note_s3_error(self, authenticated_client):
        """Do not accept deletion when its durable storage state cannot be checked."""
        with (
            patch(
                "app.document_parsing.unfinished_folders.task_folder_inventory",
                side_effect=Exception("S3 connection failed"),
            ),
            patch("app.notes.trash.delete_unfinished_note") as mock_claim,
        ):
            response = authenticated_client.delete("/api/html_notes/task/error-task")

            assert response.status_code == 500
            mock_claim.assert_not_called()


class TestNoteContentChapteredFlag:
    """The editor offers per-chapter regeneration only for notes that have a chaptered outline."""

    def _get_content(self, authenticated_client, task_dir):
        with (
            patch("app.notes.note_helpers._use_object_storage", return_value=False),
            patch("app.notes.note_helpers.resolve_user_task_folder", return_value=str(task_dir)),
            patch("app.notes.note_helpers._get_note_version", return_value=1),
        ):
            return authenticated_client.get(f"/api/html_notes/task/{task_dir.name}/content")

    def test_single_writer_note_is_not_chaptered(self, authenticated_client, test_data_dir):
        task_dir = test_data_dir / "task-single"
        task_dir.mkdir(parents=True, exist_ok=True)
        (task_dir / "note.md").write_text("# L\n\n## A\n", encoding="utf-8")

        response = self._get_content(authenticated_client, task_dir)

        assert response.status_code == 200
        assert response.json()["chaptered"] is False

    def test_note_with_outline_is_chaptered(self, authenticated_client, test_data_dir):
        task_dir = test_data_dir / "task-chaptered"
        (task_dir / "note_parts").mkdir(parents=True, exist_ok=True)
        (task_dir / "note.md").write_text("# L\n\n## A\n", encoding="utf-8")
        (task_dir / "note_parts" / "outline.json").write_text("{}", encoding="utf-8")

        response = self._get_content(authenticated_client, task_dir)

        assert response.status_code == 200
        assert response.json()["chaptered"] is True


class TestNoteScreenshotFailure:
    failure = {"reason": "incomplete", "readable_seconds": 12.5, "expected_seconds": 60.0}

    @pytest.fixture
    def note(self, test_data_dir, created_test_user):
        folder = test_data_dir / "lecture"
        folder.mkdir()
        (folder / "note.md").write_text("# Lecture\n", encoding="utf-8")
        with (
            patch("app.notes.note_helpers._use_object_storage", return_value=False),
            patch("app.notes.note_helpers.resolve_user_task_folder", return_value=str(folder)),
            patch("app.notes.crud_routes.resolve_user_task_folder", return_value=str(folder)),
            patch("app.notes.note_helpers._get_note_version", return_value=1),
        ):
            yield folder, f"clerk_{created_test_user}"

    @pytest.fixture
    def add_job(self):
        with Session(engine) as session:
            jobs = []

            def add(owner, result, task_type=TaskType.RECORDING, folder="lecture"):
                job = TaskJob(
                    id=str(uuid4()),
                    clerk_user_id=owner,
                    short_id=folder,
                    type=task_type.value,
                    status=TaskStatus.COMPLETED.value,
                    result=result,
                )
                session.add(job)
                session.commit()
                jobs.append(job)

            yield add
            for job in jobs:
                session.delete(job)
            session.commit()

    @pytest.mark.parametrize("endpoint", ["content", "note"])
    def test_latest_recording_failure(self, authenticated_client, note, add_job, endpoint):
        _, owner = note
        add_job(owner, {"screenshot_failure": {"reason": "failed"}})
        add_job(owner, {"screenshot_failure": self.failure})

        response = authenticated_client.get(f"/api/html_notes/task/lecture/{endpoint}")

        assert response.status_code == 200
        assert response.json()["screenshot_failure"] == self.failure

    @pytest.mark.parametrize("endpoint", ["content", "note"])
    def test_legacy_warning_stays_private(self, authenticated_client, note, add_job, endpoint):
        _, owner = note
        stderr = "[h264 @ 0x1234] Invalid NAL unit size"
        add_job(owner, {"warnings": [f"screenshots skipped: frame extraction failed ({stderr})"]})

        response = authenticated_client.get(f"/api/html_notes/task/lecture/{endpoint}")

        assert response.status_code == 200
        assert response.json()["content"] == "# Lecture\n"
        assert response.json()["screenshot_failure"] is None
        assert stderr not in response.text

    @pytest.mark.parametrize(("latest", "kept"), [(None, True), ({"reason": "unexpected"}, False)])
    def test_later_recording_without_a_failure_keeps_the_notice(self, authenticated_client, note, add_job, latest, kept):
        _, owner = note
        add_job(owner, {"screenshot_failure": self.failure})
        add_job(owner, {"screenshot_failure": latest})

        response = authenticated_client.get("/api/html_notes/task/lecture/content")

        assert response.status_code == 200
        assert response.json()["screenshot_failure"] == (self.failure if kept else None)

    def test_recovered_frames_skip_task_lookup(self, authenticated_client, note, add_job):
        folder, owner = note
        add_job(owner, {"screenshot_failure": self.failure})
        (folder / "frames").mkdir()
        (folder / "frames" / "all_pages.json").write_text("{}", encoding="utf-8")

        with patch.object(task_manager, "get_tasks_by_folder") as lookup:
            response = authenticated_client.get("/api/html_notes/task/lecture/content")

        assert response.status_code == 200
        assert response.json()["screenshot_failure"] is None
        lookup.assert_not_called()

    def test_no_recording_for_note(self, authenticated_client, note, add_job):
        _, owner = note
        add_job(owner, {"screenshot_failure": self.failure}, task_type=TaskType.SLIDES)
        add_job(owner, {"screenshot_failure": self.failure}, folder="other")

        response = authenticated_client.get("/api/html_notes/task/lecture/content")

        assert response.status_code == 200
        assert response.json()["screenshot_failure"] is None

    def test_other_owners_recording_is_private(self, authenticated_client, note, add_job):
        add_job(UNIFIED_TEST_USER_CLERK_ID, {"screenshot_failure": self.failure})

        response = authenticated_client.get("/api/html_notes/task/lecture/content")

        assert response.status_code == 200
        assert response.json()["screenshot_failure"] is None

    def test_task_store_failure_preserves_note(self, authenticated_client, note):
        with (
            patch.object(task_manager, "get_tasks_by_folder", side_effect=RuntimeError("offline")),
            patch("app.notes.crud_routes.logger.warning") as warning,
        ):
            response = authenticated_client.get("/api/html_notes/task/lecture/content")

        assert response.status_code == 200
        assert response.json()["content"] == "# Lecture\n"
        assert response.json()["screenshot_failure"] is None
        assert warning.call_args.kwargs["exc_info"] is True
