"""Tests for presigned upload endpoints (presign + confirm).

Covers the 2-step presigned URL upload protocol:
1. POST /upload/presign  -- generate a presigned PUT URL
2. POST /upload/confirm  -- verify the upload via HeadObject
"""

import re
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

import pytest


class _InMemoryUploadSessionStore:
    """Test adapter for endpoint behavior across the upload-session seam."""

    def __init__(self) -> None:
        self.now = 0
        self._sessions = {}

    def create(self, *, s3_key, owner, namespace, file_size, ttl_seconds):
        self._sessions[s3_key] = (owner, namespace, file_size, self.now + ttl_seconds)

    def consume(self, *, s3_key, owner, namespace):
        session = self._sessions.get(s3_key)
        if session is None:
            return None
        expected_owner, expected_namespace, file_size, expires_at = session
        if owner != expected_owner or namespace != expected_namespace or expires_at <= self.now:
            return None
        del self._sessions[s3_key]
        return file_size


def _add_note_trash(username: str, task_id: str, *, claimed: bool = False) -> None:
    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import NoteTrash
    from app.kernel.retention import RETENTION_DAYS

    stamp = datetime.now(timezone.utc).replace(tzinfo=None)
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


class TestPresignEndpoint:
    """Tests for POST /upload/presign."""

    @pytest.fixture
    def mock_s3(self):
        with patch("app.document_parsing.presigned_upload.S3Service") as mock_cls:
            mock_instance = MagicMock()
            mock_instance.generate_presigned_upload_url.return_value = (
                "https://s3.example.com/test-bucket/users/testuser/tasks/folder/video.mp4?X-Amz-Signature=abc"
            )
            mock_cls.return_value = mock_instance
            yield mock_instance

    @pytest.fixture
    def mock_presign_sessions(self):
        with patch("app.document_parsing.presigned_upload.upload_sessions") as mock_sessions:
            mock_sessions.create = MagicMock()
            yield mock_sessions

    def test_presign_success(self, authenticated_client, mock_s3, mock_presign_sessions):
        """Presign returns presigned_url and s3_key on valid request."""
        response = authenticated_client.post(
            "/api/file_parser/upload/presign",
            json={
                "filename": "lecture.mp4",
                "task_folder": "26-02-24-10-30-abc123",
                "file_size": 150_000_000,
                "content_type": "video/mp4",
            },
        )

        assert response.status_code == 200
        data = response.json()
        assert "presigned_url" in data
        assert data["presigned_url"].startswith("https://")
        assert "s3_key" in data
        assert data["s3_key"].startswith("users/")
        assert data["s3_key"].endswith("/lecture.mp4")
        assert data["content_type"] == "video/mp4"
        assert data["expires_in"] == 3600
        mock_s3.generate_presigned_upload_url.assert_called_once()
        owner = data["s3_key"].split("/")[1]
        mock_presign_sessions.create.assert_called_once_with(
            s3_key=data["s3_key"],
            owner=owner,
            namespace=f"users/{owner}/tasks/26-02-24-10-30-abc123",
            file_size=150_000_000,
            ttl_seconds=4200,
        )

    def test_presign_file_too_large(self, authenticated_client, mock_s3, mock_presign_sessions):
        """File size exceeding 5 GB returns 400."""
        response = authenticated_client.post(
            "/api/file_parser/upload/presign",
            json={
                "filename": "huge.mp4",
                "task_folder": "26-02-24-10-30-abc123",
                "file_size": 6 * 1024 * 1024 * 1024,  # 6 GB
                "content_type": "video/mp4",
            },
        )

        assert response.status_code == 400
        assert "5 GB" in response.json()["detail"]

    def test_presign_invalid_task_folder(self, authenticated_client, mock_s3, mock_presign_sessions):
        """Task folder with path traversal returns 400."""
        response = authenticated_client.post(
            "/api/file_parser/upload/presign",
            json={
                "filename": "video.mp4",
                "task_folder": "../etc/bad",
                "file_size": 1000,
                "content_type": "video/mp4",
            },
        )

        assert response.status_code == 400
        assert "path traversal" in response.json()["detail"].lower()

    def test_presign_invalid_content_type_falls_back(self, authenticated_client, mock_s3, mock_presign_sessions):
        """Unsupported content type falls back to application/octet-stream."""
        response = authenticated_client.post(
            "/api/file_parser/upload/presign",
            json={
                "filename": "file.bin",
                "task_folder": "26-02-24-10-30-abc123",
                "file_size": 1000,
                "content_type": "text/html",  # not in ALLOWED_CONTENT_TYPES
            },
        )

        assert response.status_code == 200
        data = response.json()
        assert data["content_type"] == "application/octet-stream"
        # Verify S3 was called with the safe content type
        call_kwargs = mock_s3.generate_presigned_upload_url.call_args
        assert call_kwargs[1]["content_type"] == "application/octet-stream"

    def test_presign_accepts_valid_content_types(self, authenticated_client, mock_s3, mock_presign_sessions):
        """Valid media and PDF content types are preserved."""
        for ct in ["video/mp4", "audio/mpeg", "video/webm", "application/pdf", "application/octet-stream"]:
            mock_s3.generate_presigned_upload_url.return_value = "https://s3.example.com/signed"
            response = authenticated_client.post(
                "/api/file_parser/upload/presign",
                json={
                    "filename": "file.mp4",
                    "task_folder": "26-02-24-10-30-abc123",
                    "file_size": 1000,
                    "content_type": ct,
                },
            )
            assert response.status_code == 200
            assert response.json()["content_type"] == ct

    def test_presign_requires_auth(self, client):
        """Unauthenticated requests are rejected."""
        response = client.post(
            "/api/file_parser/upload/presign",
            json={
                "filename": "video.mp4",
                "task_folder": "26-02-24-10-30-abc123",
                "file_size": 1000,
                "content_type": "video/mp4",
            },
        )

        assert response.status_code == 401

    def test_presign_handles_s3_failure(self, authenticated_client, mock_s3, mock_presign_sessions):
        """S3 presigned URL generation failure returns 500."""
        mock_s3.generate_presigned_upload_url.return_value = None

        response = authenticated_client.post(
            "/api/file_parser/upload/presign",
            json={
                "filename": "video.mp4",
                "task_folder": "26-02-24-10-30-abc123",
                "file_size": 1000,
                "content_type": "video/mp4",
            },
        )

        assert response.status_code == 500

    def test_presign_sanitizes_filename(self, authenticated_client, mock_s3, mock_presign_sessions):
        """Filenames with path separators are sanitized."""
        response = authenticated_client.post(
            "/api/file_parser/upload/presign",
            json={
                "filename": "../../etc/passwd",
                "task_folder": "26-02-24-10-30-abc123",
                "file_size": 1000,
                "content_type": "application/octet-stream",
            },
        )

        assert response.status_code == 200
        data = response.json()
        assert "/" not in data["filename"]
        assert ".." not in data["filename"]

    def test_presign_rejects_pptx(self, authenticated_client, mock_s3, mock_presign_sessions):
        """Slide decks that need a PDF export are rejected before issuing a URL."""
        response = authenticated_client.post(
            "/api/file_parser/upload/presign",
            json={
                "filename": "deck.pptx",
                "task_folder": "26-02-24-10-30-abc123",
                "file_size": 1000,
                "content_type": "application/octet-stream",
            },
        )

        assert response.status_code == 400
        assert response.json()["detail"] == (
            "PowerPoint and Keynote files need to be exported to PDF first. Choose the exported PDF."
        )
        mock_s3.generate_presigned_upload_url.assert_not_called()
        mock_presign_sessions.create.assert_not_called()

    def test_material_replacement_presign_uses_server_owned_staging_prefix(
        self, authenticated_client_with_user, mock_s3, mock_presign_sessions
    ):
        client, username = authenticated_client_with_user
        material_id = "a" * 24
        response = client.post(
            "/api/file_parser/upload/presign/material-replacement",
            json={
                "filename": "new.pdf",
                "task_folder": "lecture",
                "material_id": material_id,
                "file_size": 123,
                "content_type": "application/pdf",
                "s3_key": "users/attacker/tasks/lecture/note.md",
            },
        )

        assert response.status_code == 200
        data = response.json()
        prefix = f"users/{username}/tasks/lecture/.staging/materials/{material_id}/"
        assert data["s3_key"].startswith(prefix)
        token, filename = data["s3_key"][len(prefix):].split("/")
        assert re.fullmatch(r"[0-9a-f]{32}", token)
        assert filename == "new.pdf"
        assert data["filename"] == "new.pdf"
        mock_s3.generate_presigned_upload_url.assert_called_once()
        assert mock_s3.generate_presigned_upload_url.call_args.args[0] == data["s3_key"]
        mock_presign_sessions.create.assert_called_once_with(
            s3_key=data["s3_key"],
            owner=username,
            namespace=f"users/{username}/tasks/lecture",
            file_size=123,
            ttl_seconds=4200,
        )

    @pytest.mark.parametrize("material_id", ["../lecture", "a" * 23, "g" * 24, "a" * 32])
    def test_material_replacement_presign_rejects_invalid_material_id(
        self, authenticated_client_with_user, mock_s3, mock_presign_sessions, material_id
    ):
        client, _ = authenticated_client_with_user
        response = client.post(
            "/api/file_parser/upload/presign/material-replacement",
            json={
                "filename": "new.pdf",
                "task_folder": "lecture",
                "material_id": material_id,
                "file_size": 123,
                "content_type": "application/pdf",
            },
        )

        assert response.status_code == 400
        mock_s3.generate_presigned_upload_url.assert_not_called()
        mock_presign_sessions.create.assert_not_called()



    @pytest.mark.parametrize(
        "path", ["/api/file_parser/upload/presign", "/api/file_parser/upload/presign/material-replacement"]
    )
    @pytest.mark.parametrize("claimed", [False, True], ids=["trashed", "claimed"])
    def test_presign_rejects_a_trashed_note(
        self, authenticated_client, created_test_user, mock_s3, mock_presign_sessions, path, claimed
    ):
        _add_note_trash(created_test_user, "trashed-note", claimed=claimed)
        body = {
            "filename": "lecture.mp4",
            "task_folder": "trashed-note",
            "file_size": 1000,
            "content_type": "video/mp4",
        }
        if path.endswith("material-replacement"):
            body["material_id"] = "a" * 24
        try:
            response = authenticated_client.post(path, json=body)
            assert response.status_code == 404
            mock_s3.generate_presigned_upload_url.assert_not_called()
            mock_presign_sessions.create.assert_not_called()
        finally:
            _remove_note_trash(created_test_user, "trashed-note")

class TestConfirmEndpoint:
    """Tests for POST /upload/confirm."""

    @pytest.fixture
    def mock_s3(self):
        with patch("app.document_parsing.presigned_upload.S3Service") as mock_cls:
            mock_instance = MagicMock()
            mock_instance.get_object_metadata.return_value = {
                "size": 150_000_000,
                "last_modified": "2025-01-01T00:00:00",
            }
            mock_instance.delete_file.return_value = True
            mock_cls.return_value = mock_instance
            yield mock_instance

    @pytest.fixture
    def mock_presign_sessions(self):
        with patch("app.document_parsing.presigned_upload.upload_sessions") as mock_sessions:
            mock_sessions.consume = MagicMock(return_value=150_000_000)
            yield mock_sessions

    def _make_s3_key(self, username):
        return f"users/{username}/tasks/26-02-24-10-30-abc123/video.mp4"

    def test_confirm_success(self, authenticated_client_with_user, mock_s3, mock_presign_sessions):
        """Confirm returns verified=True when size matches."""
        client, username = authenticated_client_with_user
        s3_key = self._make_s3_key(username)

        response = client.post(
            "/api/file_parser/upload/confirm",
            json={"s3_key": s3_key},
        )

        assert response.status_code == 200
        data = response.json()
        assert data["verified"] is True
        assert data["s3_key"] == s3_key
        assert data["actual_size"] == 150_000_000
        assert data["message"] == "Upload verified successfully"
        mock_presign_sessions.consume.assert_called_once_with(
            s3_key=s3_key,
            owner=username,
            namespace=f"users/{username}/tasks/26-02-24-10-30-abc123",
        )
        mock_s3.get_object_metadata.assert_called_once_with(s3_key)

    def test_confirm_accepts_a_material_replacement_staging_key(
        self, authenticated_client_with_user, mock_s3, mock_presign_sessions
    ):
        client, username = authenticated_client_with_user
        s3_key = (
            f"users/{username}/tasks/26-02-24-10-30-abc123/"
            f".staging/materials/{'a' * 24}/{'b' * 32}/new.pdf"
        )

        response = client.post(
            "/api/file_parser/upload/confirm",
            json={"s3_key": s3_key},
        )

        assert response.status_code == 200
        assert response.json()["verified"] is True
        mock_presign_sessions.consume.assert_called_once_with(
            s3_key=s3_key,
            owner=username,
            namespace=f"users/{username}/tasks/26-02-24-10-30-abc123",
        )
        mock_s3.get_object_metadata.assert_called_once_with(s3_key)

    def test_confirm_consumes_session_exactly_once(self, authenticated_client_with_user, mock_s3):
        client, username = authenticated_client_with_user
        s3_key = self._make_s3_key(username)
        namespace = f"users/{username}/tasks/26-02-24-10-30-abc123"
        sessions = _InMemoryUploadSessionStore()
        sessions.create(
            s3_key=s3_key,
            owner=username,
            namespace=namespace,
            file_size=150_000_000,
            ttl_seconds=60,
        )

        with patch("app.document_parsing.presigned_upload.upload_sessions", sessions):
            first = client.post("/api/file_parser/upload/confirm", json={"s3_key": s3_key})
            replay = client.post("/api/file_parser/upload/confirm", json={"s3_key": s3_key})

        assert first.status_code == 200
        assert replay.status_code == 400
        assert "presign session" in replay.json()["detail"].lower()
        mock_s3.get_object_metadata.assert_called_once_with(s3_key)

    def test_confirm_rejects_expired_session(self, authenticated_client_with_user, mock_s3):
        client, username = authenticated_client_with_user
        s3_key = self._make_s3_key(username)
        namespace = f"users/{username}/tasks/26-02-24-10-30-abc123"
        sessions = _InMemoryUploadSessionStore()
        sessions.create(
            s3_key=s3_key,
            owner=username,
            namespace=namespace,
            file_size=150_000_000,
            ttl_seconds=60,
        )
        sessions.now = 60

        with patch("app.document_parsing.presigned_upload.upload_sessions", sessions):
            response = client.post("/api/file_parser/upload/confirm", json={"s3_key": s3_key})

        assert response.status_code == 400
        mock_s3.get_object_metadata.assert_not_called()

    def test_confirm_no_presign_session(self, authenticated_client_with_user, mock_s3, mock_presign_sessions):
        """Confirm with no prior presign session returns 400."""
        client, username = authenticated_client_with_user
        s3_key = self._make_s3_key(username)
        mock_presign_sessions.consume.return_value = None

        response = client.post(
            "/api/file_parser/upload/confirm",
            json={"s3_key": s3_key},
        )

        assert response.status_code == 400
        assert "presign session" in response.json()["detail"].lower()

    def test_confirm_size_mismatch_deletes_file(self, authenticated_client_with_user, mock_s3, mock_presign_sessions):
        """Size mismatch returns 409 and deletes the incomplete file."""
        client, username = authenticated_client_with_user
        s3_key = self._make_s3_key(username)
        # Declared size is 150M but actual is 100M
        mock_presign_sessions.consume.return_value = 150_000_000
        mock_s3.get_object_metadata.return_value = {
            "size": 100_000_000,
            "last_modified": "2025-01-01T00:00:00",
        }

        response = client.post(
            "/api/file_parser/upload/confirm",
            json={"s3_key": s3_key},
        )

        assert response.status_code == 409
        assert "integrity" in response.json()["detail"].lower()
        mock_s3.delete_file.assert_called_once_with(s3_key)

    def test_confirm_s3_key_wrong_user(self, authenticated_client_with_user, mock_s3, mock_presign_sessions):
        """S3 key not belonging to the authenticated user returns 403."""
        client, _ = authenticated_client_with_user
        other_key = "users/otheruser/tasks/26-02-24-10-30-abc123/video.mp4"

        response = client.post(
            "/api/file_parser/upload/confirm",
            json={"s3_key": other_key},
        )

        assert response.status_code == 403
        mock_presign_sessions.consume.assert_not_called()

    def test_confirm_s3_key_path_traversal(self, authenticated_client_with_user, mock_s3, mock_presign_sessions):
        """S3 key with path traversal returns 400."""
        client, username = authenticated_client_with_user
        bad_key = f"users/{username}/tasks/../../admin/secret.txt"

        response = client.post(
            "/api/file_parser/upload/confirm",
            json={"s3_key": bad_key},
        )

        assert response.status_code == 400

    def test_confirm_object_not_found_in_s3(self, authenticated_client_with_user, mock_s3, mock_presign_sessions):
        """Object not found in S3 returns 404."""
        client, username = authenticated_client_with_user
        s3_key = self._make_s3_key(username)
        mock_s3.get_object_metadata.return_value = None

        response = client.post(
            "/api/file_parser/upload/confirm",
            json={"s3_key": s3_key},
        )

        assert response.status_code == 404
        assert "not found" in response.json()["detail"].lower()

    def test_confirm_requires_auth(self, client):
        """Unauthenticated requests are rejected."""
        response = client.post(
            "/api/file_parser/upload/confirm",
            json={"s3_key": "users/someone/tasks/folder/video.mp4"},
        )

        assert response.status_code == 401

    def test_confirm_s3_key_invalid_format(self, authenticated_client_with_user, mock_s3, mock_presign_sessions):
        """S3 key not matching expected pattern returns 400."""
        client, username = authenticated_client_with_user
        bad_key = f"users/{username}/arbitrary/path"

        response = client.post(
            "/api/file_parser/upload/confirm",
            json={"s3_key": bad_key},
        )

        assert response.status_code == 400


class TestDeleteKeyEndpoint:
    """Tests for POST /upload/delete-key.

    Covers cleanup of partial S3 objects for skipped/failed multi-file uploads.
    """

    @pytest.fixture
    def mock_s3(self):
        with patch("app.document_parsing.presigned_upload.S3Service") as mock_cls:
            mock_instance = MagicMock()
            mock_cls.return_value = mock_instance
            yield mock_instance

    def _make_s3_key(self, username: str) -> str:
        return f"users/{username}/tasks/26-02-24-10-30-abc123/slides.pdf"

    def test_delete_key_success(self, authenticated_client_with_user, mock_s3):
        """Delete returns 200 and status=deleted for a valid owned key."""
        client, username = authenticated_client_with_user
        s3_key = self._make_s3_key(username)

        response = client.post(
            "/api/file_parser/upload/delete-key",
            json={"s3_key": s3_key},
        )

        assert response.status_code == 200
        data = response.json()
        assert data["s3_key"] == s3_key
        assert data["status"] == "deleted"
        mock_s3.delete_file.assert_called_once_with(s3_key)

    def test_delete_key_requires_auth(self, client):
        """Unauthenticated requests are rejected with 401."""
        response = client.post(
            "/api/file_parser/upload/delete-key",
            json={"s3_key": "users/someone/tasks/folder/file.pdf"},
        )

        assert response.status_code == 401

    def test_delete_key_wrong_user(self, authenticated_client_with_user, mock_s3):
        """S3 key belonging to another user returns 403."""
        client, _ = authenticated_client_with_user
        other_key = "users/otheruser/tasks/26-02-24-10-30-abc123/slides.pdf"

        response = client.post(
            "/api/file_parser/upload/delete-key",
            json={"s3_key": other_key},
        )

        assert response.status_code == 403
        mock_s3.delete_file.assert_not_called()

    def test_delete_key_path_traversal(self, authenticated_client_with_user, mock_s3):
        """S3 key with path traversal is rejected with 400."""
        client, username = authenticated_client_with_user
        bad_key = f"users/{username}/tasks/../../admin/secret.txt"

        response = client.post(
            "/api/file_parser/upload/delete-key",
            json={"s3_key": bad_key},
        )

        assert response.status_code == 400
        mock_s3.delete_file.assert_not_called()

    def test_delete_key_invalid_format(self, authenticated_client_with_user, mock_s3):
        """S3 key not matching expected format returns 400."""
        client, username = authenticated_client_with_user
        bad_key = f"users/{username}/arbitrary/path"

        response = client.post(
            "/api/file_parser/upload/delete-key",
            json={"s3_key": bad_key},
        )

        assert response.status_code == 400
        mock_s3.delete_file.assert_not_called()

    def test_delete_key_empty_s3_key(self, authenticated_client_with_user, mock_s3):
        """Empty s3_key string is rejected by Pydantic validation (422)."""
        client, _ = authenticated_client_with_user

        response = client.post(
            "/api/file_parser/upload/delete-key",
            json={"s3_key": ""},
        )

        assert response.status_code == 422

    def test_delete_key_missing_body(self, authenticated_client_with_user, mock_s3):
        """Missing request body returns 422."""
        client, _ = authenticated_client_with_user

        response = client.post("/api/file_parser/upload/delete-key")

        assert response.status_code == 422
