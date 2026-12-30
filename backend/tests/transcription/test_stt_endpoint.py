"""Tests for the /api/stt endpoint."""

import os
import tempfile
from unittest.mock import patch

from app.gateway.billing import CallAttribution
from app.gateway.errors import InsufficientBalanceError
from app.transcription.chunks import Transcript


class TestSTTEndpoint:
    """Test suite for /api/stt endpoint."""

    def test_stt_endpoint_requires_authentication(self, client):
        """Test that STT endpoint requires authentication."""
        with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as f:
            f.write(b"fake audio data")
            temp_path = f.name

        try:
            with open(temp_path, "rb") as audio_file:
                response = client.post(
                    "/api/stt/transcribe",
                    files={"file": ("test.mp3", audio_file, "audio/mpeg")},
                )

            assert response.status_code == 401
        finally:
            os.unlink(temp_path)

    def test_stt_endpoint_transcription(self, authenticated_client):
        """Test STT endpoint transcription."""
        with patch("app.transcription.routes.stt_service.transcribe_audio") as mock_transcribe:
            mock_transcribe.return_value = Transcript("WEBVTT\n\nTest transcription")

            with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as f:
                f.write(b"fake audio data")
                temp_path = f.name

            try:
                with open(temp_path, "rb") as audio_file:
                    response = authenticated_client.post(
                        "/api/stt/transcribe",
                        files={"file": ("test.mp3", audio_file, "audio/mpeg")},
                    )

                assert response.status_code == 200
                mock_transcribe.assert_called_once()
                call = mock_transcribe.call_args
                assert call.kwargs["attribution"] == CallAttribution("transcription")
            finally:
                os.unlink(temp_path)

    def test_stt_endpoint_returns_vtt_content(self, authenticated_client):
        """Test that STT endpoint returns VTT content."""
        expected_vtt = """WEBVTT

1
00:00:00.000 --> 00:00:05.000
Hello, this is a test transcription.
"""

        with patch("app.transcription.routes.stt_service.transcribe_audio") as mock_transcribe:
            mock_transcribe.return_value = Transcript(expected_vtt)

            with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as f:
                f.write(b"fake audio data")
                temp_path = f.name

            try:
                with open(temp_path, "rb") as audio_file:
                    response = authenticated_client.post(
                        "/api/stt/transcribe",
                        files={"file": ("test.mp3", audio_file, "audio/mpeg")},
                    )

                assert response.status_code == 200
                data = response.json()
                assert "transcription" in data
                assert "WEBVTT" in data["transcription"]
            finally:
                os.unlink(temp_path)

    def test_stt_endpoint_no_file(self, authenticated_client):
        """Test STT endpoint without file."""
        response = authenticated_client.post("/api/stt/transcribe")

        assert response.status_code == 422  # Validation error

    def test_stt_endpoint_unsupported_format(self, authenticated_client):
        """Test STT endpoint with unsupported file format."""
        with tempfile.NamedTemporaryFile(suffix=".txt", delete=False) as f:
            f.write(b"not audio data")
            temp_path = f.name

        try:
            with open(temp_path, "rb") as audio_file:
                response = authenticated_client.post(
                    "/api/stt/transcribe",
                    files={"file": ("test.txt", audio_file, "text/plain")},
                )

            assert response.status_code == 400
        finally:
            os.unlink(temp_path)

    def test_stt_endpoint_transcription_error(self, authenticated_client):
        """Test STT endpoint handles transcription errors."""
        with patch("app.transcription.routes.stt_service.transcribe_audio") as mock_transcribe:
            mock_transcribe.side_effect = Exception("Transcription failed")

            with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as f:
                f.write(b"fake audio data")
                temp_path = f.name

            try:
                with open(temp_path, "rb") as audio_file:
                    response = authenticated_client.post(
                        "/api/stt/transcribe",
                        files={"file": ("test.mp3", audio_file, "audio/mpeg")},
                    )

                assert response.status_code == 500
                data = response.json()
                # Response could have "error", "detail", or "message" depending on exception handler
                assert "error" in data or "detail" in data or "message" in data
            finally:
                os.unlink(temp_path)


    def test_stt_endpoint_answers_402_for_a_negative_balance(self, authenticated_client):
        with patch("app.transcription.routes.stt_service.transcribe_audio") as mock_transcribe:
            mock_transcribe.side_effect = InsufficientBalanceError(
                "Insufficient token balance for this request"
            )

            response = authenticated_client.post(
                "/api/stt/transcribe",
                files={"file": ("test.mp3", b"fake audio data", "audio/mpeg")},
            )

        assert response.status_code == 402
