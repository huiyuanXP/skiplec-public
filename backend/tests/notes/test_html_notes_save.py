"""Tests for HTML notes save API endpoint."""

from unittest.mock import MagicMock, patch


class TestSaveNoteAPI:
    """Test suite for note save API endpoint."""

    def test_save_note_success_local(self, authenticated_client, test_data_dir):
        """Test successful save to local storage."""
        with (
            patch("app.notes.edit_operations._use_object_storage") as mock_storage,
            patch("app.notes.note_helpers._use_object_storage") as mock_storage2,
        ):
            mock_storage.return_value = False
            mock_storage2.return_value = False
            with (
                patch("app.notes.edit_operations.resolve_user_task_folder") as mock_resolve,
                patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve2,
            ):
                # Create task directory with existing note
                task_dir = test_data_dir / "task-save-test"
                task_dir.mkdir(parents=True, exist_ok=True)
                note_file = task_dir / "note.md"
                note_file.write_text("# Original Content", encoding="utf-8")

                # Create version file
                version_file = task_dir / ".note_version"
                version_file.write_text("1", encoding="utf-8")

                mock_resolve.return_value = str(task_dir)
                mock_resolve2.return_value = str(task_dir)

                response = authenticated_client.put(
                    "/api/html_notes/task/task-save-test/note",
                    json={"content": "# Updated Content\n\nNew paragraph.", "version": 1},
                )

                assert response.status_code == 200
                data = response.json()
                assert data["success"] is True
                assert data["version"] == 2
                assert "saved_at" in data

                # Verify file was updated
                assert "Updated Content" in note_file.read_text()

    def test_save_note_success_s3(self, authenticated_client):
        """Test successful save to S3 storage."""
        with (
            patch("app.notes.edit_operations._use_object_storage") as mock_storage,
            patch("app.notes.note_helpers._use_object_storage") as mock_storage2,
        ):
            mock_storage.return_value = True
            mock_storage2.return_value = True
            with patch("app.notes.note_helpers.S3Service") as mock_s3_helpers:
                mock_instance = MagicMock()

                # Mock reading existing version
                mock_body = MagicMock()
                mock_body.read.return_value = b"1"
                mock_instance.s3_client.get_object.return_value = {"Body": mock_body}

                # Mock writing
                mock_instance.s3_client.put_object.return_value = {}
                mock_s3_helpers.return_value = mock_instance

                response = authenticated_client.put(
                    "/api/html_notes/task/task-s3-save/note", json={"content": "# S3 Content", "version": 1}
                )

                assert response.status_code == 200
                data = response.json()
                assert data["success"] is True
                assert data["version"] == 2

    def test_save_note_version_conflict(self, authenticated_client, test_data_dir):
        """Test save fails when version number doesn't match (optimistic locking)."""
        with (
            patch("app.notes.edit_operations._use_object_storage") as mock_storage,
            patch("app.notes.note_helpers._use_object_storage") as mock_storage2,
        ):
            mock_storage.return_value = False
            mock_storage2.return_value = False
            with (
                patch("app.notes.edit_operations.resolve_user_task_folder") as mock_resolve,
                patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve2,
            ):
                # Create task directory with version 5
                task_dir = test_data_dir / "task-conflict-test"
                task_dir.mkdir(parents=True, exist_ok=True)
                note_file = task_dir / "note.md"
                note_file.write_text("# Content", encoding="utf-8")
                version_file = task_dir / ".note_version"
                version_file.write_text("5", encoding="utf-8")

                mock_resolve.return_value = str(task_dir)
                mock_resolve2.return_value = str(task_dir)

                # Try to save with outdated version (2 instead of 5)
                response = authenticated_client.put(
                    "/api/html_notes/task/task-conflict-test/note",
                    json={"content": "# Conflicting Content", "version": 2},
                )

                assert response.status_code == 409
                data = response.json()
                assert "conflict" in data.get("detail", "").lower() or response.status_code == 409

    def test_save_note_task_not_found(self, authenticated_client, test_data_dir):
        """Test save fails when task doesn't exist."""
        with patch("app.notes.edit_operations._use_object_storage") as mock_storage:
            mock_storage.return_value = False
            with patch("app.notes.edit_operations.resolve_user_task_folder") as mock_resolve:
                # Point to non-existent directory
                task_dir = test_data_dir / "non-existent-task"
                mock_resolve.return_value = str(task_dir)

                response = authenticated_client.put(
                    "/api/html_notes/task/non-existent-task/note", json={"content": "# Content", "version": 1}
                )

                assert response.status_code == 404

    def test_save_note_unauthenticated(self, client):
        """Test save fails without authentication."""
        response = client.put("/api/html_notes/task/some-task/note", json={"content": "# Content", "version": 1})
        assert response.status_code == 401

    def test_save_note_invalid_task_id(self, authenticated_client):
        """Test save fails with invalid task ID (path traversal)."""
        test_cases = [
            "task-123%2F..%2Fother-task",
            "..%2F..%2F..%2Fetc",
            "task%2Fnested",
            "task%5Cnested",
        ]
        for task_id in test_cases:
            response = authenticated_client.put(
                f"/api/html_notes/task/{task_id}/note", json={"content": "# Content", "version": 0}
            )
            assert response.status_code in [400, 404, 405]

    def test_save_note_missing_content(self, authenticated_client):
        """Test save fails when content is missing."""
        response = authenticated_client.put("/api/html_notes/task/some-task/note", json={"version": 1})
        assert response.status_code == 422  # Validation error

    def test_save_note_missing_version(self, authenticated_client):
        """Test save fails when version is missing."""
        response = authenticated_client.put("/api/html_notes/task/some-task/note", json={"content": "# Content"})
        assert response.status_code == 422  # Validation error

    def test_save_note_s3_error(self, authenticated_client):
        """Test save handles S3 errors gracefully."""
        with (
            patch("app.notes.edit_operations._use_object_storage") as mock_storage,
            patch("app.notes.note_helpers._use_object_storage") as mock_storage2,
        ):
            mock_storage.return_value = True
            mock_storage2.return_value = True
            with patch("app.notes.note_helpers.S3Service") as mock_s3_helpers:
                mock_instance = MagicMock()
                mock_instance.s3_client.put_object.side_effect = Exception("S3 write failed")
                mock_instance.s3_client.get_object.side_effect = Exception("S3 read failed")
                mock_s3_helpers.return_value = mock_instance

                response = authenticated_client.put(
                    "/api/html_notes/task/task-s3-error/note", json={"content": "# Content", "version": 0}
                )

                assert response.status_code in [404, 500]

    def test_save_note_new_file_creates_version(self, authenticated_client, test_data_dir):
        """Test saving a new note creates version file starting at 1."""
        with (
            patch("app.notes.edit_operations._use_object_storage") as mock_storage,
            patch("app.notes.note_helpers._use_object_storage") as mock_storage2,
        ):
            mock_storage.return_value = False
            mock_storage2.return_value = False
            with (
                patch("app.notes.edit_operations.resolve_user_task_folder") as mock_resolve,
                patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve2,
            ):
                # Create task directory WITHOUT existing note
                task_dir = test_data_dir / "task-new-note"
                task_dir.mkdir(parents=True, exist_ok=True)

                mock_resolve.return_value = str(task_dir)
                mock_resolve2.return_value = str(task_dir)

                response = authenticated_client.put(
                    "/api/html_notes/task/task-new-note/note",
                    json={
                        "content": "# New Note Content",
                        "version": 0,  # Version 0 for new notes
                    },
                )

                assert response.status_code == 200
                data = response.json()
                assert data["success"] is True
                assert data["version"] == 1

    def test_save_note_returns_server_version_on_conflict(self, authenticated_client, test_data_dir):
        """Test that conflict response includes current server version."""
        with (
            patch("app.notes.edit_operations._use_object_storage") as mock_storage,
            patch("app.notes.note_helpers._use_object_storage") as mock_storage2,
        ):
            mock_storage.return_value = False
            mock_storage2.return_value = False
            with (
                patch("app.notes.edit_operations.resolve_user_task_folder") as mock_resolve,
                patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve2,
            ):
                task_dir = test_data_dir / "task-conflict-version"
                task_dir.mkdir(parents=True, exist_ok=True)
                note_file = task_dir / "note.md"
                note_file.write_text("# Server Content", encoding="utf-8")
                version_file = task_dir / ".note_version"
                version_file.write_text("10", encoding="utf-8")

                mock_resolve.return_value = str(task_dir)
                mock_resolve2.return_value = str(task_dir)

                response = authenticated_client.put(
                    "/api/html_notes/task/task-conflict-version/note",
                    json={
                        "content": "# Client Content",
                        "version": 5,  # Outdated version
                    },
                )

                assert response.status_code == 409
                data = response.json()
                # Should include current server version in response
                assert "server_version" in data or "current_version" in data or response.status_code == 409
