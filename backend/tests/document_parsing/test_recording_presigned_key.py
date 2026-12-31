"""Tests for /recording and /slides with a pre-uploaded S3 key (presigned upload handoff)."""

import io
from unittest.mock import MagicMock, patch

import pytest

from app.document_parsing.transcript_pipeline import _write_transcription
from app.shared.path_helper import UniversalFileHandler


class TestRecordingWithPresignedKey:
    """Tests for /recording endpoint with uploaded_s3_key (pre-uploaded file)."""

    @pytest.fixture
    def mock_services(self):
        with (
            patch("app.document_parsing.upload_routes.save_file") as mock_save,
            patch("app.document_parsing.upload_routes.dispatch_recording_task") as mock_dispatch,
            patch("app.document_parsing.upload_routes.task_manager") as mock_task_mgr,
            patch("app.document_parsing.upload_routes.create_task_identifier") as mock_task_id,
            patch("app.document_parsing.upload_routes.validate_user_model_access"),
            patch("app.document_parsing.upload_routes.S3Service") as mock_s3_cls,
        ):
            mock_task_id.return_value = "26-02-24-10-30-abc123"

            mock_task = MagicMock()
            mock_task.id = "task-789"
            mock_task_mgr.create_task.return_value = mock_task

            mock_s3_instance = MagicMock()
            mock_s3_instance.object_exists.return_value = True
            mock_s3_cls.return_value = mock_s3_instance

            mock_save.return_value = {
                "file_path": "/tmp/subtitle.srt",
                "original_filename": "subtitle.srt",
                "filename": "subtitle.srt",
                "file_size": 500,
                "file_type": ".srt",
                "subdir": "task/26-02-24-10-30-abc123",
                "s3_key": "users/testuser/tasks/26-02-24-10-30-abc123/subtitle.srt",
                "s3_uploaded": True,
            }

            yield {
                "save_file": mock_save,
                "dispatch": mock_dispatch,
                "task_mgr": mock_task_mgr,
                "s3": mock_s3_instance,
            }

    def test_recording_with_s3_key(self, authenticated_client_with_user, mock_services, configured_platform_provider):
        """Recording endpoint accepts uploaded_s3_key instead of file."""
        client, username = authenticated_client_with_user
        s3_key = f"users/{username}/tasks/26-02-24-10-30-abc123/video.mp4"

        response = client.post(
            "/api/file_parser/recording",
            data={
                "uploaded_s3_key": s3_key,
                "uploaded_filename": "video.mp4",
                "model": "gpt-4o-mini",
                "task_folder": "26-02-24-10-30-abc123",
            },
        )

        assert response.status_code == 200
        data = response.json()
        assert data["task_id"] == "task-789"
        assert data["status"] == "pending"
        # save_file should NOT be called for the main file (it was chunked)
        mock_services["save_file"].assert_not_called()

    def test_recording_with_s3_key_verifies_existence(self, authenticated_client_with_user, mock_services, configured_platform_provider):
        """S3 object existence is verified when using uploaded_s3_key."""
        client, username = authenticated_client_with_user
        s3_key = f"users/{username}/tasks/26-02-24-10-30-abc123/video.mp4"
        mock_services["s3"].object_exists.return_value = False

        response = client.post(
            "/api/file_parser/recording",
            data={
                "uploaded_s3_key": s3_key,
                "uploaded_filename": "video.mp4",
                "model": "gpt-4o-mini",
                "task_folder": "26-02-24-10-30-abc123",
            },
        )

        assert response.status_code == 500
        assert "not found" in response.json()["detail"].lower()

    def test_recording_rejects_other_user_s3_key(self, authenticated_client_with_user, mock_services, configured_platform_provider):
        """Cannot use another user's S3 key."""
        client, _ = authenticated_client_with_user

        response = client.post(
            "/api/file_parser/recording",
            data={
                "uploaded_s3_key": "users/otheruser/tasks/folder/video.mp4",
                "uploaded_filename": "video.mp4",
                "model": "gpt-4o-mini",
                "task_folder": "26-02-24-10-30-abc123",
            },
        )

        assert response.status_code == 403

    def test_recording_rejects_path_traversal_s3_key(self, authenticated_client_with_user, mock_services, configured_platform_provider):
        """S3 key with path traversal in uploaded_s3_key is rejected."""
        client, username = authenticated_client_with_user
        bad_key = f"users/{username}/tasks/../../admin/secret.txt"

        response = client.post(
            "/api/file_parser/recording",
            data={
                "uploaded_s3_key": bad_key,
                "uploaded_filename": "video.mp4",
                "model": "gpt-4o-mini",
                "task_folder": "26-02-24-10-30-abc123",
            },
        )

        assert response.status_code == 400

    def test_recording_rejects_invalid_format_s3_key(self, authenticated_client_with_user, mock_services, configured_platform_provider):
        """S3 key not matching expected pattern is rejected."""
        client, username = authenticated_client_with_user
        bad_key = f"users/{username}/random/path"

        response = client.post(
            "/api/file_parser/recording",
            data={
                "uploaded_s3_key": bad_key,
                "uploaded_filename": "video.mp4",
                "model": "gpt-4o-mini",
                "task_folder": "26-02-24-10-30-abc123",
            },
        )

        assert response.status_code == 400

    def test_recording_requires_file_or_s3_key(self, authenticated_client_with_user, mock_services, configured_platform_provider):
        """Neither file nor uploaded_s3_key returns 400."""
        client, _ = authenticated_client_with_user

        response = client.post(
            "/api/file_parser/recording",
            data={
                "model": "gpt-4o-mini",
                "task_folder": "26-02-24-10-30-abc123",
            },
        )

        assert response.status_code == 400
        assert "file" in response.json()["detail"].lower() or "s3_key" in response.json()["detail"].lower()

    def test_recording_with_s3_key_and_subtitle(self, authenticated_client_with_user, mock_services, configured_platform_provider):
        """Chunked upload recording with subtitle file works."""
        client, username = authenticated_client_with_user
        s3_key = f"users/{username}/tasks/26-02-24-10-30-abc123/video.mp4"
        subtitle_content = b"1\n00:00:00,000 --> 00:00:05,000\nHello\n"

        response = client.post(
            "/api/file_parser/recording",
            data={
                "uploaded_s3_key": s3_key,
                "uploaded_filename": "video.mp4",
                "model": "gpt-4o-mini",
                "task_folder": "26-02-24-10-30-abc123",
            },
            files={
                "subtitle_file": ("subs.srt", io.BytesIO(subtitle_content), "text/plain"),
            },
        )

        assert response.status_code == 200
        # save_file called once for the subtitle, not for the main file
        mock_services["save_file"].assert_called_once()

    def test_recording_dispatches_only_selected_sources(self, authenticated_client_with_user, mock_services):
        """Selected sources control which recording work is dispatched."""
        client, username = authenticated_client_with_user
        s3_key = f"users/{username}/tasks/26-02-24-10-30-abc123/video.mp4"

        response = client.post(
            "/api/file_parser/recording",
            data={
                "uploaded_s3_key": s3_key,
                "uploaded_filename": "video.mp4",
                "model": "gpt-4o-mini",
                "task_folder": "26-02-24-10-30-abc123",
                "selected_sources": "transcript",
            },
        )

        assert response.status_code == 200

        dispatch_call = mock_services["dispatch"].call_args
        spec = dispatch_call.kwargs["spec"]
        assert spec.sources == ("transcript",)
        assert spec.transcript_enabled and not spec.screenshot_enabled

    def test_recording_rejects_subtitle_when_transcript_source_disabled(
        self, authenticated_client_with_user, mock_services, configured_platform_provider
    ):
        """Subtitle upload requires transcript source to be enabled."""
        client, username = authenticated_client_with_user
        s3_key = f"users/{username}/tasks/26-02-24-10-30-abc123/video.mp4"
        subtitle_content = b"1\n00:00:00,000 --> 00:00:05,000\nHello\n"

        response = client.post(
            "/api/file_parser/recording",
            data={
                "uploaded_s3_key": s3_key,
                "uploaded_filename": "video.mp4",
                "model": "gpt-4o-mini",
                "task_folder": "26-02-24-10-30-abc123",
                "selected_sources": "screenshot",
            },
            files={
                "subtitle_file": ("subs.srt", io.BytesIO(subtitle_content), "text/plain"),
            },
        )

        assert response.status_code == 400
        assert "transcript" in response.json()["detail"].lower()

    def test_new_note_subtitle_named_transcription_stays_beside_the_transcript(
        self, authenticated_client_with_user, mock_services, data_tmp_path, configured_platform_provider
    ):
        client, username = authenticated_client_with_user
        s3_key = f"users/{username}/tasks/26-02-24-10-30-abc123/video.mp4"
        subtitle_content = b"WEBVTT\n\n00:00.000 --> 00:00.005\nHello\n"

        response = client.post(
            "/api/file_parser/recording",
            data={
                "uploaded_s3_key": s3_key,
                "uploaded_filename": "video.mp4",
                "model": "gpt-4o-mini",
                "task_folder": "26-02-24-10-30-abc123",
            },
            files={
                "subtitle_file": ("transcription.vtt", io.BytesIO(subtitle_content), "text/vtt"),
            },
        )

        assert response.status_code == 200, response.text
        mock_services["save_file"].assert_called_once()
        subtitle_name = mock_services["save_file"].call_args.kwargs["custom_filename"]
        assert subtitle_name == "transcription (2).vtt"

        folder = data_tmp_path
        folder.mkdir(parents=True, exist_ok=True)
        subtitle_path = str(folder / subtitle_name)
        assert UniversalFileHandler.write_file(subtitle_path, subtitle_content.decode(), require_s3_sync=True)
        _write_transcription(str(folder), "transcription.txt", "WEBVTT\n\n00:00.000 --> 00:00.005\nHello\n", "sha")
        assert UniversalFileHandler.read_file(subtitle_path, strict=True) == subtitle_content.decode()


    def test_recording_sanitizes_uploaded_filename(self, authenticated_client_with_user, mock_services, configured_platform_provider):
        """uploaded_filename is sanitized to prevent path traversal in metadata."""
        client, username = authenticated_client_with_user
        s3_key = f"users/{username}/tasks/26-02-24-10-30-abc123/video.mp4"

        response = client.post(
            "/api/file_parser/recording",
            data={
                "uploaded_s3_key": s3_key,
                "uploaded_filename": "../../../etc/passwd",
                "model": "gpt-4o-mini",
                "task_folder": "26-02-24-10-30-abc123",
            },
        )

        assert response.status_code == 200
        # Verify task was created with sanitized filename (no path separators)
        create_call = mock_services["task_mgr"].create_task.call_args
        stored_filename = create_call.kwargs.get("original_filename") or create_call[1].get("original_filename")
        assert "/" not in stored_filename
        assert ".." not in stored_filename


class TestS3KeyValidation:
    """Unit tests for validate_s3_key helper."""

    def test_valid_key(self):
        from app.document_parsing.presigned_upload import validate_s3_key

        # Should not raise
        validate_s3_key("users/alice/tasks/26-02-24-10-30-abc123/video.mp4", "alice")

    def test_rejects_path_traversal(self):
        from app.document_parsing.presigned_upload import validate_s3_key

        with pytest.raises(Exception) as exc_info:
            validate_s3_key("users/alice/tasks/../../../secret", "alice")
        assert exc_info.value.status_code == 400

    def test_rejects_wrong_user(self):
        from app.document_parsing.presigned_upload import validate_s3_key

        with pytest.raises(Exception) as exc_info:
            validate_s3_key("users/bob/tasks/folder/video.mp4", "alice")
        assert exc_info.value.status_code == 403

    def test_rejects_invalid_format(self):
        from app.document_parsing.presigned_upload import validate_s3_key

        with pytest.raises(Exception) as exc_info:
            validate_s3_key("users/alice/not-tasks/video.mp4", "alice")
        assert exc_info.value.status_code == 400
