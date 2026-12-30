"""Unit tests for the refactored save_file function.

Tests temp file creation, S3 upload integration, S3 key generation,
cleanup utility, and error handling.
"""

import os
import tempfile
from unittest.mock import MagicMock, patch


class TestSaveFile:
    """Tests for save_file() with temp file + S3 upload."""

    def _make_upload_file(self, filename="test.pdf", content=b"fake content"):
        """Create a mock UploadFile."""
        import io

        mock_file = MagicMock()
        mock_file.filename = filename
        mock_file.file = io.BytesIO(content)
        return mock_file

    @patch("app.shared.file_saver.S3Service")
    def test_save_file_creates_temp_file(self, mock_s3_class):
        """save_file should write to a temp file, not backend/data/."""
        from app.shared.file_saver import save_file

        mock_s3_class.return_value.upload_file.return_value = True
        upload_file = self._make_upload_file()

        result = save_file(upload_file, subdir="task/26-01-19-15-30", user="testuser")

        assert result["success"] is True
        assert result["file_path"].startswith(tempfile.gettempdir())
        assert os.path.exists(result["file_path"])

        # Verify content was written
        with open(result["file_path"], "rb") as f:
            assert f.read() == b"fake content"

        # Cleanup
        os.remove(result["file_path"])

    @patch("app.shared.file_saver.S3Service")
    def test_save_file_uploads_to_s3(self, mock_s3_class):
        """save_file should upload to S3 for task subdirs."""
        from app.shared.file_saver import save_file

        mock_s3 = MagicMock()
        mock_s3.upload_file.return_value = True
        mock_s3_class.return_value = mock_s3

        upload_file = self._make_upload_file("lecture.pdf")
        result = save_file(
            upload_file,
            subdir="task/26-01-19-15-30",
            user="testuser",
            custom_filename="lecture.pdf",
        )

        assert result["s3_key"] == "users/testuser/tasks/26-01-19-15-30/lecture.pdf"
        assert result["s3_uploaded"] is True
        assert result["file_path"].startswith(tempfile.gettempdir())
        with open(result["file_path"], "rb") as f:
            assert f.read() == b"fake content"
        mock_s3.upload_file.assert_called_once_with(result["file_path"], result["s3_key"])

        os.remove(result["file_path"])

    @patch("app.shared.file_saver.S3Service")
    def test_save_file_sanitizes_path_separators_in_filename(self, mock_s3_class):
        """A client filename with separators becomes one safe path segment for temp suffix and S3 key."""
        from app.shared.file_saver import save_file

        mock_s3 = MagicMock()
        mock_s3.upload_file.return_value = True
        mock_s3_class.return_value = mock_s3

        for custom in (None, "dir/..\\evil.pdf"):
            upload_file = self._make_upload_file("dir/..\\evil.pdf")
            result = save_file(upload_file, subdir="task/26-01-19-15-30", user="testuser", custom_filename=custom)

            assert "/" not in result["filename"]
            assert "\\" not in result["filename"]
            assert ".." not in result["filename"]
            assert result["s3_key"].count("/") == 4
            assert os.path.exists(result["file_path"])
            os.remove(result["file_path"])

    @patch("app.shared.file_saver.S3Service")
    def test_save_file_s3_upload_failure(self, mock_s3_class):
        """save_file should set s3_uploaded=False on S3 failure."""
        from app.shared.file_saver import save_file

        mock_s3 = MagicMock()
        mock_s3.upload_file.return_value = False
        mock_s3_class.return_value = mock_s3

        upload_file = self._make_upload_file()
        result = save_file(upload_file, subdir="task/26-01-19-15-30", user="testuser")

        assert result["s3_uploaded"] is False
        assert result["s3_key"] is not None

        os.remove(result["file_path"])

    @patch("app.shared.file_saver.S3Service")
    def test_save_file_s3_exception(self, mock_s3_class):
        """save_file should handle S3 exceptions gracefully."""
        from app.shared.file_saver import save_file

        mock_s3_class.return_value.upload_file.side_effect = Exception("S3 connection refused")

        upload_file = self._make_upload_file()
        result = save_file(upload_file, subdir="task/26-01-19-15-30", user="testuser")

        assert result["s3_uploaded"] is False
        assert result["success"] is True  # File was saved locally

        os.remove(result["file_path"])

    def test_save_file_no_s3_for_non_task_subdir(self):
        """save_file should not attempt S3 upload for non-task subdirs."""
        from app.shared.file_saver import save_file

        upload_file = self._make_upload_file()
        result = save_file(upload_file, subdir="notes/lecture", user="testuser")

        assert result["s3_key"] is None
        assert result["s3_uploaded"] is False

        os.remove(result["file_path"])

    def test_save_file_no_s3_without_user(self):
        """save_file should not attempt S3 upload without a user."""
        from app.shared.file_saver import save_file

        upload_file = self._make_upload_file()
        result = save_file(upload_file, subdir="task/26-01-19-15-30")

        assert result["s3_key"] is None
        assert result["s3_uploaded"] is False

        os.remove(result["file_path"])

    @patch("app.shared.file_saver.S3Service")
    def test_save_file_custom_filename(self, mock_s3_class):
        """save_file should use custom_filename when provided."""
        from app.shared.file_saver import save_file

        mock_s3_class.return_value.upload_file.return_value = True
        upload_file = self._make_upload_file("original.pdf")

        result = save_file(
            upload_file,
            subdir="task/26-01-19-15-30",
            user="testuser",
            custom_filename="custom.pdf",
        )

        assert result["filename"] == "custom.pdf"
        assert result["original_filename"] == "original.pdf"
        assert result["s3_key"] == "users/testuser/tasks/26-01-19-15-30/custom.pdf"

        os.remove(result["file_path"])

    @patch("app.shared.file_saver.S3Service")
    def test_save_file_returns_all_fields(self, mock_s3_class):
        """save_file return dict should include all expected fields."""
        from app.shared.file_saver import save_file

        mock_s3_class.return_value.upload_file.return_value = True
        upload_file = self._make_upload_file("test.pdf", b"x" * 100)

        result = save_file(upload_file, subdir="task/26-01-19-15-30", user="testuser")

        expected_keys = {
            "success",
            "filename",
            "original_filename",
            "file_path",
            "file_size",
            "file_type",
            "subdir",
            "s3_key",
            "s3_uploaded",
        }
        assert set(result.keys()) == expected_keys
        assert result["file_size"] == 100
        assert result["file_type"] == ".pdf"
        assert result["subdir"] == "task/26-01-19-15-30"

        os.remove(result["file_path"])


class TestBuildS3KeyFromSubdir:
    def test_task_subdir_produces_key(self):
        from app.shared.file_saver import _build_s3_key_from_subdir

        key = _build_s3_key_from_subdir("alice", "task/26-01-19-15-30", "lecture.pdf")
        assert key == "users/alice/tasks/26-01-19-15-30/lecture.pdf"

    def test_non_task_subdir_returns_none(self):
        from app.shared.file_saver import _build_s3_key_from_subdir

        key = _build_s3_key_from_subdir("alice", "notes/intro", "book.pdf")
        assert key is None

    def test_no_user_returns_none(self):
        from app.shared.file_saver import _build_s3_key_from_subdir

        key = _build_s3_key_from_subdir("", "task/26-01-19-15-30", "file.pdf")
        assert key is None

    def test_none_user_returns_none(self):
        from app.shared.file_saver import _build_s3_key_from_subdir

        key = _build_s3_key_from_subdir(None, "task/26-01-19-15-30", "file.pdf")
        assert key is None


class TestCleanupTempFile:
    """Tests for cleanup_temp_file utility."""

    def test_removes_temp_file(self):
        from app.shared.file_saver import cleanup_temp_file

        fd, path = tempfile.mkstemp()
        os.close(fd)
        assert os.path.exists(path)

        cleanup_temp_file(path)
        assert not os.path.exists(path)

    def test_ignores_non_temp_path(self):
        from app.shared.file_saver import cleanup_temp_file

        # Should not attempt to delete a file outside temp dir
        cleanup_temp_file("/usr/local/fake_file.txt")

    def test_ignores_empty_path(self):
        from app.shared.file_saver import cleanup_temp_file

        cleanup_temp_file("")
        cleanup_temp_file(None)

    def test_ignores_missing_temp_file(self):
        from app.shared.file_saver import cleanup_temp_file

        # File that doesn't exist in temp dir
        fake_path = os.path.join(tempfile.gettempdir(), "nonexistent_file_12345.txt")
        cleanup_temp_file(fake_path)

        # No error raised

        # No error raised
