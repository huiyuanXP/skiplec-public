"""Tests for file parser API endpoints."""

import io
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock, patch

import pytest

from app.auth.local_mode import ensure_local_user
from app.document_parsing import upload_routes
from app.transcription.settings_service import TranscriptionSettings, read_settings, save_settings

pytestmark = pytest.mark.usefixtures("configured_platform_provider")


def _save_transcription_settings(clerk_user_id: str, endpoint_id: str, model: str = "whisper-1") -> None:
    """Save against the version currently stored, like a client that just loaded it."""
    stored = read_settings(clerk_user_id)
    save_settings(
        clerk_user_id,
        TranscriptionSettings(endpoint_id=endpoint_id, model=model),
        base_updated_at=stored.updated_at if stored is not None else None,
    )


def _generated_save(file_name: str = "note.md", *_rest):
    from app.notes.generated_notes import GeneratedSave

    return GeneratedSave(version=1, file_name=file_name, kept_current=False)


@pytest.fixture(autouse=True)
def mock_validate_user_model_access():
    with patch("app.document_parsing.note_routes.validate_user_model_access"):
        yield


@pytest.fixture(autouse=True)
def mock_dispatchers():
    with (
        patch("app.document_parsing.upload_routes.dispatch_slides_task"),
        patch("app.document_parsing.upload_routes.dispatch_recording_task"),
        patch("app.document_parsing.routes.dispatch_combined_workflow"),
        patch("app.document_parsing.task_routes.dispatch_slides_task"),
        patch("app.document_parsing.task_routes.dispatch_recording_task"),
        patch("app.document_parsing.task_routes.dispatch_note_generation"),
        patch("app.document_parsing.job_operations.stop_dispatched_task"),
    ):
        yield



@pytest.fixture(autouse=True)
def skip_pdf_hash_copy(monkeypatch):
    """Uploads here mock object storage, so the citation copy would find no source and sleep before retrying."""
    monkeypatch.setattr(upload_routes, "_rename_pdf_to_hash", lambda *_args: ("", ""))


def _add_note_trash(username: str, task_id: str, *, claimed: bool = False) -> None:
    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import NoteTrash
    from app.kernel.retention import RETENTION_DAYS

    stamp = datetime.now(UTC).replace(tzinfo=None)
    if claimed:
        stamp -= timedelta(days=RETENTION_DAYS + 1)
    with Session(engine) as session:
        session.merge(NoteTrash(clerk_user_id=f"clerk_{username}", task_id=task_id, deleted_at=stamp))
        session.commit()


def _remove_note_trash(username: str, task_id: str) -> None:
    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import NoteTrash

    with Session(engine) as session:
        row = session.get(NoteTrash, (f"clerk_{username}", task_id))
        if row:
            session.delete(row)
            session.commit()


class TestSlidesParsing:
    """Test suite for slides parsing endpoints."""

    def test_parse_slides(self, authenticated_client, sample_pdf_file):
        """Test slides file parsing."""
        with patch("app.document_parsing.routes.celery_app") as mock_celery:
            with patch("app.shared.file_saver.S3Service") as mock_s3:
                mock_s3_instance = MagicMock()
                mock_s3_instance.upload_file.return_value = True
                mock_s3.return_value = mock_s3_instance

                with open(sample_pdf_file, "rb") as f:
                    response = authenticated_client.post(
                        "/api/file_parser/slides",
                        files=[("files", ("test.pdf", f, "application/pdf"))],
                        data={"model": "gpt-6-luna", "provider": "builtin"},
                    )

                assert response.status_code == 200, response.json()
                data = response.json()
                assert "task_id" in data
                assert data["status"] == "pending"

    def test_parse_slides_multiple_files(self, authenticated_client, sample_pdf_file):
        """Test parsing multiple slides files."""
        with patch("app.document_parsing.routes.celery_app") as mock_celery:
            with patch("app.shared.file_saver.S3Service") as mock_s3:
                mock_s3_instance = MagicMock()
                mock_s3_instance.upload_file.return_value = True
                mock_s3.return_value = mock_s3_instance

                with open(sample_pdf_file, "rb") as f1:
                    content = f1.read()

                files = [
                    ("files", ("test1.pdf", io.BytesIO(content), "application/pdf")),
                    ("files", ("test2.pdf", io.BytesIO(content), "application/pdf")),
                ]
                response = authenticated_client.post(
                    "/api/file_parser/slides", files=files, data={"model": "gpt-6-luna", "provider": "builtin"}
                )

                assert response.status_code == 200, response.json()
                data = response.json()
                assert "task_id" in data

    def test_parse_slides_inline_filename_with_path_separator(self, authenticated_client, sample_pdf_file):
        """An inline upload whose filename contains '/' is stored under one sanitized S3 key segment."""
        with patch("app.shared.file_saver.S3Service") as mock_s3:
            mock_s3_instance = MagicMock()
            mock_s3_instance.upload_file.return_value = True
            mock_s3.return_value = mock_s3_instance

            with open(sample_pdf_file, "rb") as f:
                response = authenticated_client.post(
                    "/api/file_parser/slides",
                    files=[("files", ("week1/intro.pdf", f, "application/pdf"))],
                    data={"model": "gpt-6-luna", "provider": "builtin"},
                )

            assert response.status_code == 200, response.text
            s3_key = mock_s3_instance.upload_file.call_args.args[1]
            assert s3_key.endswith("/week1_intro.pdf")


class TestRecordingParsing:
    """Test suite for recording parsing endpoints."""

    def test_parse_recording(self, authenticated_client, test_data_dir):
        """Test recording file parsing."""
        # Create a dummy audio file
        audio_content = b"fake audio content"
        audio_file = test_data_dir / "test.mp3"
        audio_file.write_bytes(audio_content)

        with patch("app.document_parsing.routes.celery_app") as mock_celery:
            with patch("app.shared.file_saver.S3Service") as mock_s3:
                mock_s3_instance = MagicMock()
                mock_s3_instance.upload_file.return_value = True
                mock_s3.return_value = mock_s3_instance

                with open(audio_file, "rb") as f:
                    response = authenticated_client.post(
                        "/api/file_parser/recording",
                        files={"file": ("test.mp3", f, "audio/mpeg")},
                        data={"model": "gpt-6-luna", "provider": "builtin"},
                    )

                assert response.status_code == 200, response.json()
                data = response.json()
                assert "task_id" in data
                assert data["status"] == "pending"

    def test_parse_recording_with_subtitles(self, authenticated_client, test_data_dir, sample_srt_file):
        """Test recording parsing with subtitle file."""
        audio_content = b"fake audio content"
        audio_file = test_data_dir / "test.mp3"
        audio_file.write_bytes(audio_content)

        with patch("app.document_parsing.routes.celery_app") as mock_celery:
            with patch("app.shared.file_saver.S3Service") as mock_s3:
                mock_s3_instance = MagicMock()
                mock_s3_instance.upload_file.return_value = True
                mock_s3.return_value = mock_s3_instance

                with open(audio_file, "rb") as af, open(sample_srt_file, "rb") as sf:
                    response = authenticated_client.post(
                        "/api/file_parser/recording",
                        files={
                            "file": ("test.mp3", af, "audio/mpeg"),
                            "subtitle_file": ("test.srt", sf, "application/x-subrip"),
                        },
                        data={"model": "gpt-6-luna"},
                    )

                assert response.status_code == 200, response.json()

    def test_parse_recording_transcript_only_omits_the_parsing_model(self, authenticated_client, test_data_dir):
        audio_file = test_data_dir / "transcript-only.mp3"
        audio_file.write_bytes(b"fake audio content")

        with (
            patch("app.document_parsing.upload_routes.dispatch_recording_task") as dispatch,
            patch("app.shared.file_saver.S3Service") as mock_s3,
            open(audio_file, "rb") as f,
        ):
            mock_s3.return_value.upload_file.return_value = True
            response = authenticated_client.post(
                "/api/file_parser/recording",
                files={"file": ("transcript-only.mp3", f, "audio/mpeg")},
                data={
                    "selected_sources": "transcript",
                    "note_model": "gpt-6-luna",
                    "note_provider": "builtin",
                },
            )

        assert response.status_code == 200, response.text
        assert dispatch.call_args.kwargs["model"] == ""
        assert dispatch.call_args.kwargs["provider"] == "builtin"
        assert dispatch.call_args.kwargs["spec"].sources == ("transcript",)

    def test_parse_recording_screenshots_require_a_model(self, authenticated_client, test_data_dir):
        video_file = test_data_dir / "screenshots-only.mp4"
        video_file.write_bytes(b"fake video content")

        with (
            patch("app.document_parsing.upload_routes.task_manager") as manager,
            patch("app.document_parsing.upload_routes.dispatch_recording_task") as dispatch,
            open(video_file, "rb") as f,
        ):
            response = authenticated_client.post(
                "/api/file_parser/recording",
                files={"file": ("screenshots-only.mp4", f, "video/mp4")},
                data={"selected_sources": "screenshot"},
            )

        assert response.status_code == 422
        assert response.json()["detail"] == "Choose a model for recording screenshots."
        manager.create_task.assert_not_called()
        dispatch.assert_not_called()

    def test_parse_recording_with_both_sources(self, authenticated_client, test_data_dir):
        """Test recording parsing with transcript and screenshot sources selected."""
        video_content = b"fake video content"
        video_file = test_data_dir / "test.mp4"
        video_file.write_bytes(video_content)

        with patch("app.document_parsing.routes.celery_app") as mock_celery:
            with patch("app.shared.file_saver.S3Service") as mock_s3:
                mock_s3_instance = MagicMock()
                mock_s3_instance.upload_file.return_value = True
                mock_s3.return_value = mock_s3_instance

                with open(video_file, "rb") as f:
                    response = authenticated_client.post(
                        "/api/file_parser/recording",
                        files={"file": ("test.mp4", f, "video/mp4")},
                        data={
                            "model": "gpt-6-luna",
                            "selected_sources": "transcript,screenshot",
                            "similarity_threshold": "5",
                        },
                    )

                assert response.status_code == 200, response.json()


class TestTrashedNoteGuards:
    """Upload and generation routes answer 404 for a trashed or claimed note before creating tasks."""

    def test_slides_upload_rejects_a_claimed_note_before_creating_a_task(
        self, authenticated_client, created_test_user, sample_pdf_file
    ):
        _add_note_trash(created_test_user, "trashed-note", claimed=True)
        try:
            with (
                patch("app.document_parsing.upload_routes.task_manager") as tasks,
                open(sample_pdf_file, "rb") as f,
            ):
                response = authenticated_client.post(
                    "/api/file_parser/slides",
                    files=[("files", ("test.pdf", f, "application/pdf"))],
                    data={"model": "gpt-6-luna", "provider": "builtin", "task_folder": "trashed-note"},
                )
            assert response.status_code == 404
            tasks.create_task.assert_not_called()
        finally:
            _remove_note_trash(created_test_user, "trashed-note")

    @pytest.mark.parametrize("claimed", [False, True], ids=["trashed", "claimed"])
    def test_slides_upload_rejects_a_trashed_note_before_creating_a_task(
        self, authenticated_client, created_test_user, sample_pdf_file, claimed
    ):
        _add_note_trash(created_test_user, "trashed-note", claimed=claimed)
        try:
            with (
                patch("app.document_parsing.upload_routes.task_manager") as tasks,
                open(sample_pdf_file, "rb") as f,
            ):
                response = authenticated_client.post(
                    "/api/file_parser/slides",
                    files=[("files", ("test.pdf", f, "application/pdf"))],
                    data={"model": "gpt-6-luna", "provider": "builtin", "task_folder": "trashed-note"},
                )
            assert response.status_code == 404
            tasks.create_task.assert_not_called()
        finally:
            _remove_note_trash(created_test_user, "trashed-note")

    @pytest.mark.parametrize("claimed", [False, True], ids=["trashed", "claimed"])
    def test_recording_upload_rejects_a_trashed_note_before_creating_a_task(
        self, authenticated_client, created_test_user, claimed
    ):
        _add_note_trash(created_test_user, "trashed-note", claimed=claimed)
        try:
            with patch("app.document_parsing.upload_routes.task_manager") as tasks:
                response = authenticated_client.post(
                    "/api/file_parser/recording",
                    data={"model": "gpt-6-luna", "task_folder": "trashed-note"},
                )
            assert response.status_code == 404
            tasks.create_task.assert_not_called()
        finally:
            _remove_note_trash(created_test_user, "trashed-note")

    @pytest.mark.parametrize(
        "endpoint", ["generate-note", "generate-html-note", "generate-note-stream", "generate-note-stream-v2"]
    )
    @pytest.mark.parametrize("claimed", [False, True], ids=["trashed", "claimed"])
    def test_generation_rejects_a_trashed_note_before_creating_a_task(
        self, authenticated_client, created_test_user, endpoint, claimed
    ):
        from app.document_parsing import note_routes

        _add_note_trash(created_test_user, "trashed-note", claimed=claimed)
        try:
            with (
                patch.object(note_routes, "resolve_task_folder_or_raise", return_value="/tmp/trashed-note"),
                patch.object(note_routes, "task_manager") as tasks,
            ):
                response = authenticated_client.post(
                    f"/api/file_parser/{endpoint}",
                    data={"task_folder": "trashed-note", "model": "gpt-6-luna"},
                )
            assert response.status_code == 404
            tasks.create_task.assert_not_called()
        finally:
            _remove_note_trash(created_test_user, "trashed-note")


class TestCombinedParsing:
    """Each model is checked for the stage that consumes it, before uploads."""

    def test_combined_upload_pins_omitted_endpoint_once_for_distinct_models(
        self, client, sample_pdf_file, self_hosted_edition, store_endpoint
    ):
        from app.document_parsing import routes

        uid = ensure_local_user().clerk_user_id
        store_endpoint(uid, "combined", model_ids=["slides"], is_active=True)
        _save_transcription_settings(uid, "combined")
        with (
            patch.object(routes, "dispatch_combined_workflow") as dispatch,
            patch.object(routes, "note_base_version", return_value=3),
            patch("app.shared.file_saver.S3Service") as s3,
            open(sample_pdf_file, "rb") as slides,
        ):
            s3.return_value.upload_file.return_value = True
            response = client.post(
                "/api/file_parser/slides-and-recording",
                files={
                    "slides_files": ("slides.pdf", slides, "application/pdf"),
                    "recording_file": ("recording.mp3", b"audio", "audio/mpeg"),
                },
                data={"model": "slides", "recording_model": "frames", "note_model": "note"},
            )
        assert response.status_code == 200, response.text
        assert dispatch.call_args.kwargs["provider"] == "combined"
        for key in ("slides_task_id", "recording_task_id", "note_task_id"):
            task = routes.task_manager.get_task(response.json()[key])
            assert task.result["workflow"]["provider"] == "combined"
        note_task = routes.task_manager.get_task(response.json()["note_task_id"])
        assert note_task.result["note_base_version"] == 3

    @pytest.mark.parametrize(("models", "expected"), [
        # The hosted edition gates every stage against the administrator's model list.
        ({"model": "gpt-5.1"}, 422),
        ({"note_model": "gpt-5.1"}, 422),
        # Transcript-only recordings skip the parsing-stage model check.
        ({"selected_sources": "transcript", "recording_model": "gpt-5.1"}, 200),
    ])
    def test_parse_slides_and_recording(self, authenticated_client, sample_pdf_file, models, expected):
        from app.document_parsing import routes

        with (
            patch.object(routes, "save_file", wraps=routes.save_file) as save,
            patch.object(routes, "dispatch_combined_workflow") as dispatch,
            patch("app.shared.file_saver.S3Service") as s3,
            open(sample_pdf_file, "rb") as slides,
        ):
            s3.return_value.upload_file.return_value = True
            response = authenticated_client.post(
                "/api/file_parser/slides-and-recording",
                files={
                    "slides_files": ("slides.pdf", slides, "application/pdf"),
                    "recording_file": ("recording.mp3", b"audio", "audio/mpeg"),
                },
                data={"model": "gpt-6-luna", "provider": "builtin", **models},
            )
        assert response.status_code == expected, response.text
        if expected == 422:
            assert response.json()["detail"]["code"] == "model_unavailable"
            assert response.json()["detail"]["endpoint_id"] == "builtin"
            save.assert_not_called()
            dispatch.assert_not_called()
        else:
            assert {"slides_task_id", "recording_task_id", "note_task_id"} <= response.json().keys()
            dispatch.assert_called_once()

    @pytest.mark.parametrize(("endpoint", "field", "filename", "mime", "sources"), [
        ("slides", "files", "slides.pdf", "application/pdf", "screenshot"),
        ("recording", "file", "lecture.mp3", "audio/mpeg", "transcript"),
        ("recording", "file", "lecture.mp4", "video/mp4", "screenshot"),
    ])
    def test_single_upload_rejects_unavailable_note_model_before_storage(
        self, authenticated_client, endpoint, field, filename, mime, sources
    ):
        from app.document_parsing import upload_routes

        with (
            patch.object(upload_routes, "save_file", wraps=upload_routes.save_file) as save,
            patch("app.shared.file_saver.S3Service") as s3,
        ):
            s3.return_value.upload_file.return_value = True
            response = authenticated_client.post(
                f"/api/file_parser/{endpoint}",
                files={field: (filename, b"test", mime)},
                data={"model": "gpt-6-luna", "note_model": "gpt-5.1", "selected_sources": sources},
            )
        assert response.status_code == 403, response.text
        save.assert_not_called()

    def test_parse_slides_and_recording_creates_pdf_manifest(self, authenticated_client, sample_pdf_file, test_data_dir):
        """Combined uploads write pdf_manifest.json so note citations open the slides PDF."""
        audio_file = test_data_dir / "test.mp3"
        audio_file.write_bytes(b"fake audio content")

        with (
            patch("app.document_parsing.routes.dispatch_combined_workflow"),
            patch("app.document_parsing.routes._create_pdf_manifest") as mock_manifest,
            patch("app.shared.file_saver.S3Service") as mock_s3,
        ):
            mock_s3.return_value.upload_file.return_value = True
            with open(sample_pdf_file, "rb") as slides, open(audio_file, "rb") as recording:
                response = authenticated_client.post(
                    "/api/file_parser/slides-and-recording",
                    files={
                        "slides_files": ("lecture.pdf", slides, "application/pdf"),
                        "recording_file": ("recording.mp3", recording, "audio/mpeg"),
                    },
                    data={"model": "gpt-6-luna", "language": "English"},
                )

        assert response.status_code == 200, response.json()
        mock_manifest.assert_called_once()
        saved_slides_info, task_identifier, _username = mock_manifest.call_args.args
        assert [info["original_filename"] for info in saved_slides_info] == ["lecture.pdf"]
        assert task_identifier == response.json()["task_folder"]

    def test_combined_upload_stores_canonical_source_inputs(
        self,
        authenticated_client,
        sample_pdf_file,
        test_data_dir,
        mock_task_manager,
    ):
        audio_file = test_data_dir / "test.mp3"
        audio_file.write_bytes(b"fake audio content")
        created = [MagicMock(id="slides-id"), MagicMock(id="recording-id"), MagicMock(id="note-id")]
        mock_task_manager.create_task.side_effect = created

        with (
            patch("app.document_parsing.routes.task_manager", mock_task_manager),
            patch("app.document_parsing.routes.dispatch_combined_workflow"),
            patch("app.document_parsing.routes._create_pdf_manifest"),
            patch("app.shared.file_saver.S3Service") as mock_s3,
            open(sample_pdf_file, "rb") as slides,
            open(audio_file, "rb") as recording,
        ):
            mock_s3.return_value.upload_file.return_value = True
            response = authenticated_client.post(
                "/api/file_parser/slides-and-recording",
                files={
                    "slides_files": ("lecture.pdf", slides, "application/pdf"),
                    "recording_file": ("recording.mp3", recording, "audio/mpeg"),
                    "subtitle_file": ("captions.srt", b"1\n00:00:00,000 --> 00:00:01,000\nHi\n", "application/x-subrip"),
                },
                data={"model": "gpt-6-luna", "language": "English"},
            )

        assert response.status_code == 200, response.text
        pending = [
            call.kwargs["result"]
            for call in mock_task_manager.update_task_status.call_args_list
            if call.kwargs.get("result", {}).get("inputs")
        ]
        assert len(pending) == 3
        inputs = pending[0]["inputs"]
        assert set(inputs) == {"keys", "file_key", "subtitle_key"}
        assert len(inputs["keys"]) == 1
        assert inputs["file_key"].endswith("/recording.mp3")
        assert inputs["subtitle_key"].endswith(".srt")
        assert "slides_keys" not in inputs and "recording_key" not in inputs

    def test_parse_slides_and_recording_with_all_options(
        self, authenticated_client, sample_pdf_file, test_data_dir, sample_srt_file
    ):
        """Test combined parsing with all optional parameters."""
        video_content = b"fake video content"
        video_file = test_data_dir / "test.mp4"
        video_file.write_bytes(video_content)

        with patch("app.document_parsing.routes.celery_app") as mock_celery:
            with patch("app.shared.file_saver.S3Service") as mock_s3:
                mock_s3_instance = MagicMock()
                mock_s3_instance.upload_file.return_value = True
                mock_s3.return_value = mock_s3_instance

                with (
                    open(sample_pdf_file, "rb") as slides,
                    open(video_file, "rb") as recording,
                    open(sample_srt_file, "rb") as subtitle,
                ):
                    response = authenticated_client.post(
                        "/api/file_parser/slides-and-recording",
                        files={
                            "slides_files": ("slides.pdf", slides, "application/pdf"),
                            "recording_file": ("recording.mp4", recording, "video/mp4"),
                            "subtitle_file": ("subtitle.srt", subtitle, "application/x-subrip"),
                        },
                        data={
                            "model": "gpt-6-luna",
                            "slides_model": "gpt-6-luna",
                            "recording_model": "gpt-6-luna",
                            "note_model": "claude-opus-5-5",
                            "language": "Chinese",
                            "selected_sources": "transcript,screenshot",
                            "similarity_threshold": "5",
                            "task_name": "Full Test",
                        },
                    )

                assert response.status_code == 200, response.json()


    def test_parse_slides_and_recording_dispatch_failure_returns_structured_error(
        self,
        authenticated_client,
        sample_pdf_file,
        test_data_dir,
        mock_task_manager,
    ):
        """A dispatch failure should mark the three tasks FAILED and return a JSON 500."""
        from unittest.mock import MagicMock

        audio_content = b"fake audio content"
        audio_file = test_data_dir / "test.mp3"
        audio_file.write_bytes(audio_content)

        mock_task_manager.create_task.side_effect = [
            MagicMock(id="slides-id"),
            MagicMock(id="recording-id"),
            MagicMock(id="note-id"),
        ]

        with patch("app.document_parsing.routes.celery_app") as mock_celery:
            with patch("app.shared.file_saver.S3Service") as mock_s3:
                mock_s3_instance = MagicMock()
                mock_s3_instance.upload_file.return_value = True
                mock_s3.return_value = mock_s3_instance

                with (
                    patch("app.document_parsing.routes.task_manager", mock_task_manager),
                    patch(
                        "app.document_parsing.routes.dispatch_combined_workflow",
                        side_effect=RuntimeError("REDIS_URL is not configured for Celery parse backend"),
                    ),
                    open(sample_pdf_file, "rb") as slides,
                    open(audio_file, "rb") as recording,
                ):
                    response = authenticated_client.post(
                        "/api/file_parser/slides-and-recording",
                        files={
                            "slides_files": ("slides.pdf", slides, "application/pdf"),
                            "recording_file": ("recording.mp3", recording, "audio/mpeg"),
                        },
                        data={"model": "gpt-6-luna", "language": "English"},
                    )

                assert response.status_code == 500
                assert "Failed to start combined parsing" in response.json()["detail"]
                failed_ids = [call.args[0] for call in mock_task_manager.update_task_status.call_args_list if call.args[1] == "failed"]
                assert "slides-id" in failed_ids
                assert "recording-id" in failed_ids
                assert "note-id" in failed_ids


class TestTaskManagement:
    """Test suite for task management endpoints."""

    def test_get_task_status(self, unified_authenticated_client, mock_task_manager):
        """Getting a task owned by the current user returns its status."""
        from datetime import datetime

        from app.document_parsing.task_service import Task, TaskStatus, TaskType
        from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

        now = datetime.now()
        task = Task(
            id="test-task-id",
            type=TaskType.SLIDES,
            status=TaskStatus.COMPLETED,
            created_at=now,
            updated_at=now,
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            model="gpt-4",
            original_filename="lecture.pdf",
            result={"note": "done"},
        )
        mock_task_manager.get_task.return_value = task
        with patch("app.document_parsing.job_operations.task_manager", mock_task_manager):
            response = unified_authenticated_client.get("/api/file_parser/task/test-task-id")

        assert response.status_code == 200, response.text
        body = response.json()
        assert body["task_id"] == "test-task-id"
        assert body["status"] == "completed"
        assert body["result"] == {"note": "done"}

    def test_get_task_status_not_found(self, authenticated_client):
        """Test getting status for non-existent task."""
        response = authenticated_client.get("/api/file_parser/task/nonexistent-task-id")
        assert response.status_code == 404

    def test_get_task_status_unauthenticated(self, client):
        """Test getting task status without authentication."""
        response = client.get("/api/file_parser/task/test-task-id")
        assert response.status_code == 401

    def test_get_all_tasks(self, authenticated_client):
        """Test getting all tasks."""
        response = authenticated_client.get("/api/file_parser/tasks")
        assert response.status_code == 200, response.json()
        data = response.json()
        assert "tasks" in data
        assert isinstance(data["tasks"], list)

    def test_get_all_tasks_unauthenticated(self, client):
        """Test getting all tasks without authentication."""
        response = client.get("/api/file_parser/tasks")
        assert response.status_code == 401

    def test_cancel_task(self, unified_authenticated_client, mock_task_manager, monkeypatch):
        """Cancelling a running task terminates only that task's subprocess."""
        from datetime import datetime

        from app.document_parsing._task_state import running_subprocesses
        from app.document_parsing.task_service import Task, TaskStatus, TaskType
        from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

        target = MagicMock()
        target.poll.return_value = None
        other = MagicMock()
        other.poll.return_value = None
        monkeypatch.setitem(running_subprocesses, "test-task-id", target)
        monkeypatch.setitem(running_subprocesses, "other-task-id", other)

        now = datetime.now()
        task = Task(
            id="test-task-id",
            type=TaskType.SLIDES,
            status=TaskStatus.PROCESSING,
            created_at=now,
            updated_at=now,
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            model="gpt-4",
            original_filename="lecture.pdf",
            result={},
        )
        mock_task_manager.get_task.return_value = task
        with (
            patch("app.document_parsing.job_operations.task_manager", mock_task_manager),
            patch("app.document_parsing.job_operations.stop_dispatched_task", return_value=None),
        ):
            response = unified_authenticated_client.post("/api/file_parser/task/test-task-id/cancel")

        assert response.status_code == 200, response.text
        assert response.json()["cancelled"] == ["subprocess"]
        target.terminate.assert_called_once_with()
        other.terminate.assert_not_called()
        mock_task_manager.update_task_status.assert_called_once_with("test-task-id", TaskStatus.CANCELLED)

    def test_cancel_task_not_found(self, authenticated_client):
        """Test canceling non-existent task."""
        response = authenticated_client.post("/api/file_parser/task/nonexistent-task-id/cancel")
        assert response.status_code == 404


class TestNoteGeneration:
    """Test suite for note generation endpoints."""

    @staticmethod
    def _background_task_capture():
        captured = []
        background_tasks = MagicMock()
        background_tasks.add_task.side_effect = (
            lambda func, *args, **kwargs: captured.append((func, args, kwargs))
        )
        return background_tasks, captured

    def test_manual_markdown_generation_fails_when_storage_sync_fails(self):
        """A Markdown task must not complete when its required S3 sync fails."""
        from app.auth.dependencies import CurrentUser
        from app.document_parsing.note_routes import generate_note_manually
        from app.document_parsing.task_service import TaskStatus

        background_tasks, captured = self._background_task_capture()
        task = MagicMock(id="markdown-storage-failure")
        current_user = CurrentUser(clerk_user_id="clerk_testuser", username="testuser", role="user")

        with (
            patch("app.document_parsing.note_routes.validate_user_model_access"),
            patch("app.document_parsing.note_routes.gpt_handler.get_endpoint_config"),
            patch("app.document_parsing.note_routes.check_negative_balance"),
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value="/tmp/task"),
            patch("app.document_parsing.note_routes.task_manager") as mock_task_manager,
            patch("app.document_parsing.note_routes.generate_note_from_task", return_value="# note") as generate,
            patch("app.document_parsing.note_routes.note_base_version", return_value=0),
            patch(
                "app.document_parsing.note_routes.generated_notes.save_generated_note",
                side_effect=RuntimeError("storage down"),
            ) as mock_save,
        ):
            mock_task_manager.create_task.return_value = task
            generate_note_manually(
                background_tasks=background_tasks,
                task_folder="task",
                model="gpt-6-luna",
                provider="builtin",
                current_user=current_user,
                mode=None,
            )
            captured[0][0]()

        generate.assert_called_once()
        assert generate.call_args.kwargs["write_note"] is False
        mock_save.assert_called_once_with(
            "testuser", "task", "# note", base_version=0, file_name="note.md", language=None
        )
        assert any(
            call.args[1] == TaskStatus.FAILED
            and call.kwargs["error_message"] == "Failed to save note file"
            for call in mock_task_manager.update_task_status.call_args_list
        )
        assert not any(
            call.args[1] == TaskStatus.COMPLETED for call in mock_task_manager.update_task_status.call_args_list
        )

    def test_manual_html_generation_fails_when_storage_sync_fails(self):
        """An HTML task must not complete when its required S3 sync fails."""
        from app.auth.dependencies import CurrentUser
        from app.document_parsing.note_routes import generate_html_note_manually
        from app.document_parsing.task_service import TaskStatus

        background_tasks, captured = self._background_task_capture()
        task = MagicMock(id="html-storage-failure")
        current_user = CurrentUser(clerk_user_id="clerk_testuser", username="testuser", role="user")

        with (
            patch("app.document_parsing.note_routes.validate_user_model_access"),
            patch("app.document_parsing.note_routes.gpt_handler.get_endpoint_config"),
            patch("app.document_parsing.note_routes.check_negative_balance"),
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value="/tmp/task"),
            patch("app.document_parsing.note_routes.task_manager") as mock_task_manager,
            patch("app.document_parsing.note_routes.get_lecture_name", return_value="Lecture"),
            patch("app.document_parsing.note_routes.read_transcription_file", return_value="Transcript"),
            patch("app.document_parsing.note_routes.read_picture_info_from_folder", return_value=([], [])),
            patch(
                "app.document_parsing.note_routes.generate_html_note_with_poml",
                return_value="<html />",
            ),
            patch("app.document_parsing.note_routes.note_base_version", return_value=0),
            patch(
                "app.document_parsing.note_routes.generated_notes.save_generated_note",
                side_effect=RuntimeError("storage down"),
            ) as mock_save,
        ):
            mock_task_manager.create_task.return_value = task
            generate_html_note_manually(
                background_tasks=background_tasks,
                task_folder="task",
                model="gpt-6-luna",
                provider="builtin",
                language="English",
                current_user=current_user,
            )
            captured[0][0]()

        mock_save.assert_called_once_with(
            "testuser", "task", "<html />", base_version=0, file_name="note.html", language="English"
        )
        assert any(
            call.args[1] == TaskStatus.FAILED
            and call.kwargs["error_message"] == "Failed to save HTML note file"
            for call in mock_task_manager.update_task_status.call_args_list
        )
        assert not any(
            call.args[1] == TaskStatus.COMPLETED for call in mock_task_manager.update_task_status.call_args_list
        )

    def test_manual_markdown_generation_marks_a_note_lock_timeout_retryable(self):
        from app.auth.dependencies import CurrentUser
        from app.document_parsing.note_routes import generate_note_manually
        from app.document_parsing.task_service import TaskStatus
        from app.persistence.locking import NamedLockTimeout

        background_tasks, captured = self._background_task_capture()
        task = MagicMock(id="markdown-lock-timeout")
        current_user = CurrentUser(clerk_user_id="clerk_testuser", username="testuser", role="user")

        with (
            patch("app.document_parsing.note_routes.validate_user_model_access"),
            patch("app.document_parsing.note_routes.gpt_handler.get_endpoint_config"),
            patch("app.document_parsing.note_routes.check_negative_balance"),
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value="/tmp/task"),
            patch("app.document_parsing.note_routes.task_manager") as mock_task_manager,
            patch("app.document_parsing.note_routes.generate_note_from_task", return_value="# note"),
            patch("app.document_parsing.note_routes.note_base_version", return_value=0),
            patch(
                "app.document_parsing.note_routes.generated_notes.save_generated_note",
                side_effect=NamedLockTimeout("note:testuser:task"),
            ),
        ):
            mock_task_manager.create_task.return_value = task
            generate_note_manually(
                background_tasks=background_tasks,
                task_folder="task",
                model="gpt-6-luna",
                provider="builtin",
                current_user=current_user,
                mode=None,
            )
            captured[0][0]()

        assert any(
            call.args[1] == TaskStatus.FAILED
            and call.kwargs["error_message"]
            == "Another save is in progress for this note; retry shortly"
            and call.kwargs["result"] == {"retryable": True, "retry_after": 1}
            for call in mock_task_manager.update_task_status.call_args_list
        )
        assert not any(
            call.args[1] == TaskStatus.COMPLETED for call in mock_task_manager.update_task_status.call_args_list
        )

    def test_manual_html_generation_marks_a_note_lock_timeout_retryable(self):
        from app.auth.dependencies import CurrentUser
        from app.document_parsing.note_routes import generate_html_note_manually
        from app.document_parsing.task_service import TaskStatus
        from app.persistence.locking import NamedLockTimeout

        background_tasks, captured = self._background_task_capture()
        task = MagicMock(id="html-lock-timeout")
        current_user = CurrentUser(clerk_user_id="clerk_testuser", username="testuser", role="user")

        with (
            patch("app.document_parsing.note_routes.validate_user_model_access"),
            patch("app.document_parsing.note_routes.gpt_handler.get_endpoint_config"),
            patch("app.document_parsing.note_routes.check_negative_balance"),
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value="/tmp/task"),
            patch("app.document_parsing.note_routes.task_manager") as mock_task_manager,
            patch("app.document_parsing.note_routes.get_lecture_name", return_value="Lecture"),
            patch("app.document_parsing.note_routes.read_transcription_file", return_value="Transcript"),
            patch("app.document_parsing.note_routes.read_picture_info_from_folder", return_value=([], [])),
            patch(
                "app.document_parsing.note_routes.generate_html_note_with_poml",
                return_value="<html />",
            ),
            patch("app.document_parsing.note_routes.note_base_version", return_value=0),
            patch(
                "app.document_parsing.note_routes.generated_notes.save_generated_note",
                side_effect=NamedLockTimeout("note:testuser:task"),
            ),
        ):
            mock_task_manager.create_task.return_value = task
            generate_html_note_manually(
                background_tasks=background_tasks,
                task_folder="task",
                model="gpt-6-luna",
                provider="builtin",
                language="English",
                current_user=current_user,
            )
            captured[0][0]()

        assert any(
            call.args[1] == TaskStatus.FAILED
            and call.kwargs["error_message"]
            == "Another save is in progress for this note; retry shortly"
            and call.kwargs["result"] == {"retryable": True, "retry_after": 1}
            for call in mock_task_manager.update_task_status.call_args_list
        )
        assert not any(
            call.args[1] == TaskStatus.COMPLETED for call in mock_task_manager.update_task_status.call_args_list
        )

    def test_manual_markdown_generation_completes_after_save(self):
        from app.auth.dependencies import CurrentUser
        from app.document_parsing.note_routes import generate_note_manually
        from app.document_parsing.task_service import TaskStatus

        background_tasks, captured = self._background_task_capture()
        task = MagicMock(id="markdown-success")
        current_user = CurrentUser(clerk_user_id="clerk_testuser", username="testuser", role="user")
        events: list[str] = []

        with (
            patch("app.document_parsing.note_routes.validate_user_model_access"),
            patch("app.document_parsing.note_routes.gpt_handler.get_endpoint_config"),
            patch("app.document_parsing.note_routes.check_negative_balance"),
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value="/tmp/task"),
            patch("app.document_parsing.note_routes.task_manager") as mock_task_manager,
            patch("app.document_parsing.note_routes.generate_note_from_task", return_value="# note") as generate,
            patch("app.document_parsing.note_routes.note_base_version", return_value=0),
            patch(
                "app.document_parsing.note_routes.generated_notes.save_generated_note",
                side_effect=lambda *args, **kwargs: (events.append("save"), _generated_save())[1],
            ) as mock_save,
        ):
            mock_task_manager.create_task.return_value = task
            generate_note_manually(
                background_tasks=background_tasks,
                task_folder="task",
                model="gpt-6-luna",
                provider="builtin",
                current_user=current_user,
                mode=None,
            )
            captured[0][0]()

        mock_save.assert_called_once_with(
            "testuser", "task", "# note", base_version=0, file_name="note.md", language=None
        )
        assert generate.call_args.kwargs["task_id"] == "markdown-success"
        assert events == ["save"]
        assert any(
            call.args[1] == TaskStatus.COMPLETED for call in mock_task_manager.update_task_status.call_args_list
        )

    def test_manual_chaptered_generation_tolerates_a_task_store_read_failure(self):
        from app.auth.dependencies import CurrentUser
        from app.document_parsing.note_routes import generate_note_manually
        from app.document_parsing.task_service import TaskStatus
        from app.document_parsing.task_service import task_manager as real_task_manager

        background_tasks, captured = self._background_task_capture()
        task = MagicMock(id="chaptered-tolerant")
        current_user = CurrentUser(clerk_user_id="clerk_testuser", username="testuser", role="user")
        checked = []
        original_get_task = real_task_manager.get_task
        failures = {"armed": False, "seen": 0}

        def failing_get_task(task_id, *, strict=False):
            if failures["armed"]:
                failures["seen"] += 1
                raise RuntimeError("task store unavailable")
            return original_get_task(task_id, strict=strict)

        def fake_chaptered(*_args, **kwargs):
            should_stop = kwargs["should_stop"]
            failures["armed"] = True
            try:
                checked.append(should_stop())
                checked.append(should_stop())
            finally:
                failures["armed"] = False
            return "# note", MagicMock()

        with (
            patch("app.document_parsing.note_routes.gpt_handler.get_endpoint_config"),
            patch("app.document_parsing.note_routes.check_negative_balance"),
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value="/tmp/task"),
            patch("app.document_parsing.note_routes.get_lecture_name", return_value="Lecture"),
            patch("app.document_parsing.note_routes.finish_generation"),
            patch("app.document_parsing.note_routes.task_manager") as mock_task_manager,
            patch("app.document_parsing.note_routes.generate_chaptered_note", side_effect=fake_chaptered),
            patch("app.document_parsing.note_routes.note_base_version", return_value=0),
            patch(
                "app.document_parsing.note_routes.generated_notes.save_generated_note",
                return_value=_generated_save(),
            ),
            patch.object(real_task_manager, "get_task", failing_get_task),
        ):
            mock_task_manager.create_task.return_value = task
            mock_task_manager.should_stop.side_effect = real_task_manager.should_stop
            generate_note_manually(
                background_tasks=background_tasks,
                task_folder="task",
                model="gpt-6-luna",
                provider="builtin",
                current_user=current_user,
                mode="chaptered",
            )
            captured[0][0]()

        assert failures["seen"] == 2
        assert checked == [False, False]
        assert any(
            call.args[1] == TaskStatus.COMPLETED for call in mock_task_manager.update_task_status.call_args_list
        )

    def test_manual_html_generation_completes_after_save(self):
        from app.auth.dependencies import CurrentUser
        from app.document_parsing.note_routes import generate_html_note_manually
        from app.document_parsing.task_service import TaskStatus

        background_tasks, captured = self._background_task_capture()
        task = MagicMock(id="html-success")
        current_user = CurrentUser(clerk_user_id="clerk_testuser", username="testuser", role="user")
        events: list[str] = []

        with (
            patch("app.document_parsing.note_routes.validate_user_model_access"),
            patch("app.document_parsing.note_routes.gpt_handler.get_endpoint_config"),
            patch("app.document_parsing.note_routes.check_negative_balance"),
            patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value="/tmp/task"),
            patch("app.document_parsing.note_routes.task_manager") as mock_task_manager,
            patch("app.document_parsing.note_routes.get_lecture_name", return_value="Lecture"),
            patch("app.document_parsing.note_routes.read_transcription_file", return_value="Transcript"),
            patch("app.document_parsing.note_routes.read_picture_info_from_folder", return_value=([], [])),
            patch(
                "app.document_parsing.note_routes.generate_html_note_with_poml",
                return_value="<html />",
            ) as generate,
            patch("app.document_parsing.note_routes.note_base_version", return_value=0),
            patch(
                "app.document_parsing.note_routes.generated_notes.save_generated_note",
                side_effect=lambda *args, **kwargs: (events.append("save"), _generated_save("note.html", "html"))[1],
            ) as mock_save,
        ):
            mock_task_manager.create_task.return_value = task
            generate_html_note_manually(
                background_tasks=background_tasks,
                task_folder="task",
                model="gpt-6-luna",
                provider="builtin",
                language="English",
                current_user=current_user,
            )
            captured[0][0]()

        mock_save.assert_called_once_with(
            "testuser", "task", "<html />", base_version=0, file_name="note.html", language="English"
        )
        assert generate.call_args.kwargs["task_id"] == "html-success"
        assert events == ["save"]
        assert any(
            call.args[1] == TaskStatus.COMPLETED for call in mock_task_manager.update_task_status.call_args_list
        )

    def test_generate_note_manually(self, authenticated_client, test_data_dir):
        """Test manual note generation."""
        # Create a task folder structure
        task_folder = test_data_dir / "task" / "test-task"
        task_folder.mkdir(parents=True, exist_ok=True)
        (task_folder / "slides_img").mkdir(exist_ok=True)
        (task_folder / "frames").mkdir(exist_ok=True)
        (task_folder / "transcription.txt").write_text("Test transcription", encoding="utf-8")

        with patch("app.document_parsing.helpers.resolve_user_task_folder") as mock_resolve:
            mock_resolve.return_value = str(task_folder)

            response = authenticated_client.post(
                "/api/file_parser/generate-note",
                data={"task_folder": "test-task", "model": "gpt-6-luna", "max_tokens": "10000"},
            )

            assert response.status_code == 200, response.json()
            data = response.json()
            assert "task_id" in data
            assert data["status"] == "pending"

    def test_generate_note_manually_invalid_folder(self, authenticated_client):
        """Test manual note generation with invalid folder."""
        with patch("app.document_parsing.helpers.resolve_user_task_folder") as mock_resolve:
            mock_resolve.side_effect = ValueError("Invalid folder")

            response = authenticated_client.post(
                "/api/file_parser/generate-note", data={"task_folder": "nonexistent-folder", "model": "gpt-6-luna"}
            )

            assert response.status_code == 400

    def test_generate_html_note_manually(self, authenticated_client, test_data_dir):
        """Test manual HTML note generation."""
        task_folder = test_data_dir / "task" / "test-task"
        task_folder.mkdir(parents=True, exist_ok=True)
        (task_folder / "slides_img").mkdir(exist_ok=True)
        (task_folder / "frames").mkdir(exist_ok=True)
        (task_folder / "transcription.txt").write_text("Test transcription", encoding="utf-8")

        with patch("app.document_parsing.helpers.resolve_user_task_folder") as mock_resolve:
            mock_resolve.return_value = str(task_folder)

            response = authenticated_client.post(
                "/api/file_parser/generate-html-note",
                data={"task_folder": "test-task", "model": "gpt-6-luna", "language": "English", "max_tokens": "10000"},
            )

            assert response.status_code == 200, response.json()
            data = response.json()
            assert "task_id" in data
            assert data["status"] == "pending"

    def test_generate_note_manually_with_custom_params(self, authenticated_client, test_data_dir):
        """Test manual note generation with custom parameters."""
        task_folder = test_data_dir / "task" / "test-task"
        task_folder.mkdir(parents=True, exist_ok=True)
        (task_folder / "transcription.txt").write_text("Test", encoding="utf-8")

        with patch("app.document_parsing.helpers.resolve_user_task_folder") as mock_resolve:
            mock_resolve.return_value = str(task_folder)

            response = authenticated_client.post(
                "/api/file_parser/generate-note",
                data={
                    "task_folder": "test-task",
                    "model": "gpt-6-luna",
                    "max_tokens": "50000",
                    "max_completion_tokens": "50000",
                    "provider": "builtin",
                },
            )

            assert response.status_code == 200, response.json()


@pytest.mark.usefixtures("self_hosted_edition")
def test_manual_html_note_uses_resolved_client_credentials(
    unified_authenticated_client, store_endpoint, tmp_path
):
    from app.gateway.core import PreparedChat
    from app.gateway.core import resolve_chat_endpoint as real_resolve

    client = unified_authenticated_client
    endpoint_url, key = "https://mine.example/v1", "own-test-key"
    provider = "mine"
    store_endpoint(ensure_local_user().clerk_user_id, provider, base_url=endpoint_url, api_key=key, model_ids=["org/model"])
    endpoints = []

    def record_resolve(*args, **kwargs):
        resolved = real_resolve(*args, **kwargs)
        endpoints.append(resolved)
        return resolved

    with (
        patch("app.document_parsing.note_routes.resolve_task_folder_or_raise", return_value=str(tmp_path)),
        patch("app.document_parsing.note_routes.paper_document_ids", return_value=set()),
        patch("app.document_parsing.note_routes.task_manager") as manager,
        patch("app.gateway.core.resolve_chat_endpoint", side_effect=record_resolve),
        patch.object(PreparedChat, "complete", return_value={
            "choices": [{"message": {"content": "# Note"}}], "usage": {"total_tokens": 10},
        }),
    ):
        manager.create_task.return_value.id = "manual-note"
        result = client.post(
            "/api/file_parser/generate-html-note",
            data={"task_folder": "manual", "mode": "single", "model": "org/model", "provider": provider},
        )
    assert result.status_code == 200, result.text
    assert endpoints, "the note route must call the model gateway"
    resolved = endpoints[-1]
    assert (resolved.provider_id, resolved.api_key, resolved.base_url) == (provider, key, endpoint_url)


class TestNoteProviderSelection:
    """Uploads save the chosen note Endpoint and note streams record the selection."""

    @staticmethod
    def _upload(
        client,
        endpoint,
        *,
        provider="builtin",
        note_model="gpt-4o-mini",
        note_provider="builtin",
        mode=None,
        chapter_model=None,
        chapter_provider=None,
        recording_sources="transcript",
    ):
        data = {"model": "gpt-6-luna", "provider": provider}
        if endpoint == "recording":
            data["selected_sources"] = recording_sources
        if note_model is not None:
            data["note_model"] = note_model
        if note_provider is not None:
            data["note_provider"] = note_provider
        if mode is not None:
            data["mode"] = mode
        if chapter_model is not None:
            data["chapter_model"] = chapter_model
        if chapter_provider is not None:
            data["chapter_provider"] = chapter_provider
        files = (
            [("files", ("slides.pdf", b"%PDF-1.4", "application/pdf"))]
            if endpoint == "slides"
            else {"file": ("lecture.mp3", b"audio", "audio/mpeg")}
        )
        with (
            patch("app.document_parsing.upload_routes.task_manager") as manager,
            patch("app.document_parsing.upload_routes.save_file") as save,
            patch("app.document_parsing.upload_routes.save_topic"),
            patch("app.document_parsing.upload_routes.cleanup_temp_file"),
            patch("app.document_parsing.upload_routes._create_pdf_manifest"),
            patch("app.document_parsing.upload_routes._register_uploaded_sources"),
            patch("app.document_parsing.upload_routes.check_negative_balance"),
            patch("app.document_parsing.upload_routes.dispatch_slides_task"),
            patch("app.document_parsing.upload_routes.dispatch_recording_task"),
        ):
            manager.create_task.return_value = MagicMock(id="task-1")
            save.return_value = {
                "s3_key": "users/testuser/tasks/folder/source.pdf",
                "file_path": "/tmp/source.pdf",
                "s3_uploaded": True,
                "original_filename": "source.pdf",
            }
            response = client.post(f"/api/file_parser/{endpoint}", files=files, data=data)
        return response, manager, save

    @pytest.mark.parametrize("endpoint", ["slides", "recording"])
    def test_upload_pins_the_default_for_both_stages(self, endpoint, client, self_hosted_edition, store_endpoint):
        from app.llm.endpoint_config_service import set_active_endpoint

        uid = ensure_local_user().clerk_user_id
        selected = f"parse-{endpoint}"
        store_endpoint(uid, selected, model_ids=["gpt-6-luna", "gpt-4o-mini"])
        set_active_endpoint(uid, selected)
        _save_transcription_settings(uid, selected)
        response, manager, _ = self._upload(client, endpoint, provider="", note_provider=None)
        assert response.status_code == 200, response.text
        workflow = next(
            call.kwargs["result"]["workflow"]
            for call in manager.update_task_status.call_args_list
            if "workflow" in (call.kwargs.get("result") or {})
        )
        assert workflow["provider"] == workflow["note_provider"] == selected

    @pytest.mark.parametrize("endpoint", ["slides", "recording"])
    def test_upload_stores_resolved_note_provider(self, authenticated_client, endpoint):
        response, manager, _ = self._upload(authenticated_client, endpoint)
        assert response.status_code == 200, response.text
        workflows = [
            call.kwargs["result"]["workflow"]
            for call in manager.update_task_status.call_args_list
            if isinstance(call.kwargs.get("result"), dict) and "workflow" in call.kwargs["result"]
        ]
        assert workflows
        assert workflows[-1]["note_model"] == "gpt-4o-mini"
        assert workflows[-1]["note_provider"] == "builtin"

    @pytest.mark.parametrize("endpoint", ["slides", "recording"])
    def test_upload_ignores_note_provider_without_note_model(self, authenticated_client, endpoint):
        response, manager, _ = self._upload(authenticated_client, endpoint, note_model=None)
        assert response.status_code == 200, response.text
        workflows = [
            call.kwargs["result"]["workflow"]
            for call in manager.update_task_status.call_args_list
            if isinstance(call.kwargs.get("result"), dict) and "workflow" in call.kwargs["result"]
        ]
        assert workflows
        assert "note_model" not in workflows[-1]
        assert "note_provider" not in workflows[-1]

    @pytest.mark.parametrize("endpoint", ["slides", "recording"])
    def test_upload_rejects_unknown_note_provider_before_creating_a_task(self, authenticated_client, endpoint):
        response, manager, save = self._upload(
            authenticated_client, endpoint, note_provider="missing-endpoint"
        )
        assert response.status_code == 422
        assert response.json()["detail"]["code"] == "endpoint_missing"
        assert response.json()["detail"]["endpoint_id"] == "missing-endpoint"
        manager.create_task.assert_not_called()
        save.assert_not_called()

    @staticmethod
    def _agent_provider(monkeypatch):
        from app.llm import agent_provider_registry
        from app.llm.agent_provider_registry import AgentProvider, CatalogModel, ProviderCapabilities

        claude = AgentProvider(
            provider_id="claude",
            label="Claude Code",
            description="",
            extends="claude",
            enabled=True,
            available=True,
            unavailable_reason="",
            unavailable_code="",
            models=(CatalogModel(id="gpt-6-luna", label="gpt-6-luna", hidden=False),),
            modes=(),
            thinking_options=(),
            capabilities=ProviderCapabilities(images=True, structured_output="native", streaming=True),
        )
        monkeypatch.setattr(
            agent_provider_registry,
            "get_agent_provider",
            lambda clerk, pid: claude if pid == "claude" else None,
        )

    @staticmethod
    def _workflow(manager):
        workflows = [
            call.kwargs["result"]["workflow"]
            for call in manager.update_task_status.call_args_list
            if isinstance(call.kwargs.get("result"), dict) and "workflow" in call.kwargs["result"]
        ]
        assert workflows
        return workflows[-1]

    @pytest.mark.parametrize("endpoint", ["slides", "recording"])
    @pytest.mark.usefixtures("self_hosted_edition")
    def test_external_agent_single_upload_succeeds_under_chaptered_default(
        self, authenticated_client, endpoint, monkeypatch
    ):
        from app.core.config import settings

        self._agent_provider(monkeypatch)
        monkeypatch.setattr(settings, "NOTE_GENERATION_MODE", "chaptered")

        response, manager, save = self._upload(
            authenticated_client,
            endpoint,
            provider="agent:claude",
            note_model="gpt-6-luna",
            note_provider="agent:claude",
            mode="single",
            recording_sources="screenshot",
        )

        assert response.status_code == 200, response.text
        workflow = self._workflow(manager)
        assert workflow["note_model"] == "gpt-6-luna"
        assert workflow["note_provider"] == "agent:claude"
        assert workflow["mode"] == "single"
        assert "chapter_model" not in workflow and "chapter_provider" not in workflow
        manager.create_task.assert_called_once()
        save.assert_called_once()

    @pytest.mark.parametrize("endpoint", ["slides", "recording"])
    @pytest.mark.usefixtures("self_hosted_edition")
    def test_external_agent_upload_without_mode_is_single(self, authenticated_client, endpoint, monkeypatch):
        from app.core.config import settings

        self._agent_provider(monkeypatch)
        monkeypatch.setattr(settings, "NOTE_GENERATION_MODE", "chaptered")

        response, manager, _save = self._upload(
            authenticated_client,
            endpoint,
            provider="agent:claude",
            note_model="gpt-6-luna",
            note_provider="agent:claude",
            recording_sources="screenshot",
        )

        assert response.status_code == 200, response.text
        assert self._workflow(manager)["mode"] == "single"

    @pytest.mark.parametrize("endpoint", ["slides", "recording"])
    @pytest.mark.usefixtures("self_hosted_edition")
    def test_external_agent_chaptered_upload_without_chapter_model_is_rejected_before_storage(
        self, authenticated_client, endpoint, monkeypatch
    ):
        self._agent_provider(monkeypatch)

        response, manager, save = self._upload(
            authenticated_client,
            endpoint,
            provider="agent:claude",
            note_model="gpt-6-luna",
            note_provider="agent:claude",
            mode="chaptered",
        )

        assert response.status_code == 400, response.text
        assert "chapter_model" in response.json()["detail"]
        manager.create_task.assert_not_called()
        save.assert_not_called()

    @pytest.mark.parametrize(
        ("route_name", "sse_name"),
        [
            ("generate_note_stream", "generate_note_stream_sse"),
            ("generate_note_stream_v2", "generate_note_stream_v2_sse"),
        ],
    )
    def test_streaming_routes_record_note_selection(self, route_name, sse_name):
        from app.auth.dependencies import CurrentUser
        from app.document_parsing import note_routes

        task = MagicMock(id="note-task")
        manager = MagicMock()
        manager.create_task.return_value = task
        user = CurrentUser(clerk_user_id="clerk_testuser", username="testuser", role="user")
        with (
            patch.object(note_routes, "task_manager", manager),
            patch.object(note_routes, "check_negative_balance"),
            patch.object(note_routes, "resolve_task_folder_or_raise", return_value="/data/testuser/task/doc"),
            patch.object(note_routes, "paper_document_ids", return_value=set()),
            patch.object(note_routes, "note_base_version", return_value=3),
            patch.object(note_routes, sse_name) as sse,
        ):
            sse.return_value = iter(())
            kwargs = {
                "task_folder": "doc",
                "model": "gpt-6-luna",
                "language": "English",
                "max_tokens": 4000,
                "provider": "builtin",
                "current_user": user,
            }
            if route_name == "generate_note_stream":
                kwargs["mode"] = "single"
            getattr(note_routes, route_name)(**kwargs)
        assert manager.create_task.call_args.kwargs["result"] == {"note_base_version": 3}
        selection = {"model": "gpt-6-luna", "provider": "builtin", "mode": "single"}
        manager.update_task_status.assert_called_once_with(
            "note-task",
            note_routes.TaskStatus.PROCESSING,
            progress=5,
            result={"note_selection": selection},
        )
        assert sse.call_args.kwargs["base_version"] == 3

    @pytest.mark.usefixtures("self_hosted_edition")
    def test_chaptered_stream_records_external_agent_provider_selection(self):
        from app.auth.dependencies import CurrentUser
        from app.document_parsing import note_routes
        from app.llm import agent_provider_registry
        from app.llm.agent_provider_registry import AgentProvider, CatalogModel, ProviderCapabilities

        claude = AgentProvider(
            provider_id="claude",
            label="Claude Code",
            description="",
            extends="claude",
            enabled=True,
            available=True,
            unavailable_reason="",
            unavailable_code="",
            models=(CatalogModel(id="gpt-6-luna", label="gpt-6-luna", hidden=False),),
            modes=(),
            thinking_options=(),
            capabilities=ProviderCapabilities(images=True, structured_output="native", streaming=True),
        )
        task = MagicMock(id="note-task")
        manager = MagicMock()
        manager.create_task.return_value = task
        user = CurrentUser(clerk_user_id="clerk_testuser", username="testuser", role="user")
        with (
            patch.object(agent_provider_registry, "get_agent_provider", lambda clerk, pid: claude if pid == "claude" else None),
            patch.object(note_routes, "task_manager", manager),
            patch.object(note_routes, "check_negative_balance"),
            patch.object(note_routes, "resolve_task_folder_or_raise", return_value="/data/testuser/task/doc"),
            patch.object(note_routes, "paper_document_ids", return_value=set()),
            patch.object(note_routes, "note_base_version", return_value=3),
            patch.object(note_routes, "generate_chaptered_note_stream_sse", return_value=iter(())) as sse,
            patch(
                "app.document_parsing.helpers.resolve_chapter_target",
                return_value=("pi-model", "chapter-endpoint"),
            ),
            patch.object(note_routes, "_require_chapter_endpoint"),
        ):
            note_routes.generate_note_stream(
                task_folder="doc",
                model="gpt-6-luna",
                language="English",
                max_tokens=4000,
                provider="agent:claude",
                mode="chaptered",
                review_outline=False,
                chapter_model="pi-model",
                chapter_provider="chapter-endpoint",
                current_user=user,
            )
        sse.assert_called_once()
        assert manager.create_task.call_args.kwargs["result"] == {"note_base_version": 3}
        manager.update_task_status.assert_called_once_with(
            "note-task",
            note_routes.TaskStatus.PROCESSING,
            progress=5,
            result={
                "note_selection": {
                    "model": "gpt-6-luna",
                    "provider": "agent:claude",
                    "mode": "chaptered",
                },
                "chapter_selection": {"model": "pi-model", "provider": "chapter-endpoint"},
            },
        )
        assert sse.call_args.kwargs["base_version"] == 3
