"""encode_image_to_base64 reads images through UniversalFileHandler."""

from unittest.mock import MagicMock, mock_open, patch

import pytest


class TestEncodeImageToBase64:
    def test_calls_ensure_file(self):
        """Should call ensure_file before reading the image."""
        mock_ufh = MagicMock()
        mock_ufh.ensure_file.return_value = True

        with (
            patch("app.shared.path_helper.UniversalFileHandler", mock_ufh),
            patch("builtins.open", mock_open(read_data=b"fake-image-data")),
        ):
            from app.llm.base_service import encode_image_to_base64

            result = encode_image_to_base64("/data/users/u1/tasks/t1/frame.jpg")

            mock_ufh.ensure_file.assert_called_with("/data/users/u1/tasks/t1/frame.jpg", strict=True)
            assert result is not None
            assert result.startswith("data:image/jpeg;base64,")

    def test_raises_when_file_not_found(self):
        """A confirmed-absent image raises, so no model call goes out without it."""
        mock_ufh = MagicMock()
        mock_ufh.ensure_file.return_value = False

        with patch("app.shared.path_helper.UniversalFileHandler", mock_ufh):
            from app.llm.base_service import encode_image_to_base64

            with pytest.raises(FileNotFoundError):
                encode_image_to_base64("/data/missing/file.jpg")

            mock_ufh.ensure_file.assert_called_with("/data/missing/file.jpg", strict=True)

    def test_returns_correct_mime_for_png(self):
        """Should detect PNG mime type from extension."""
        mock_ufh = MagicMock()
        mock_ufh.ensure_file.return_value = True

        with (
            patch("app.shared.path_helper.UniversalFileHandler", mock_ufh),
            patch("builtins.open", mock_open(read_data=b"fake-png")),
        ):
            from app.llm.base_service import encode_image_to_base64

            result = encode_image_to_base64("/data/image.png")

            assert result.startswith("data:image/png;base64,")


def test_missing_image_raises_before_a_model_call():
    mock_ufh = MagicMock()
    mock_ufh.ensure_file.return_value = False

    with patch("app.shared.path_helper.UniversalFileHandler", mock_ufh):
        from app.llm.base_service import encode_image_to_base64

        with pytest.raises(FileNotFoundError):
            encode_image_to_base64("/data/missing/file.jpg")

        mock_ufh.ensure_file.assert_called_with("/data/missing/file.jpg", strict=True)
