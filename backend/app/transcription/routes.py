"""
STT (Speech-to-Text) API endpoints.

Provides speech-to-text transcription using the configured service.

Endpoints:
- POST /api/stt/transcribe - Transcribe audio file
- GET/PUT /api/stt/settings - Read or save the self-hosted transcription setup
- POST /api/stt/settings/test - Send the bundled short clip with a saved or draft selection
"""

import os
import tempfile
from datetime import datetime

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.errors import capture_error
from app.gateway.billing import CallAttribution
from app.gateway.endpoints import resolve_stt_endpoint
from app.gateway.errors import BillingBlockedError, EndpointNotConfiguredError, SttNotReadyError
from app.shared.logger import get_logger
from app.transcription import endpoint_stt_service, stt_service
from app.transcription.settings_service import (
    TranscriptionSettings,
    TranscriptionSettingsConflict,
    read_settings,
    save_settings,
)

logger = get_logger(__name__)

router = APIRouter(prefix="/stt", tags=["stt"])

# Supported audio formats
SUPPORTED_AUDIO_FORMATS = {
    "audio/mpeg",
    "audio/mp3",
    "audio/wav",
    "audio/x-wav",
    "audio/wave",
    "audio/webm",
    "audio/ogg",
    "audio/flac",
    "audio/m4a",
    "audio/mp4",
    "video/mp4",  # Allow video files (audio will be extracted)
    "video/webm",
}

SUPPORTED_EXTENSIONS = {".mp3", ".wav", ".webm", ".ogg", ".flac", ".m4a", ".mp4"}


HOSTED_TRANSCRIPTION_DETAIL = "Transcription is managed by the server in the hosted edition"
MAX_ENDPOINT_ID_LENGTH = 64
MAX_MODEL_LENGTH = 256
MAX_LANGUAGE_LENGTH = 16


class TranscriptionResponse(BaseModel):
    """Response model for transcription endpoint."""

    transcription: str
    filename: str


class TranscriptionSettingsRequest(BaseModel):
    base_updated_at: datetime | None
    endpoint_id: str = Field(..., min_length=1, max_length=MAX_ENDPOINT_ID_LENGTH)
    model: str = Field(..., min_length=1, max_length=MAX_MODEL_LENGTH)
    language: str = Field("", max_length=MAX_LANGUAGE_LENGTH)
    chunk_seconds: int | None = None
    parallel: int | None = None


class TranscriptionTestRequest(BaseModel):
    endpoint_id: str = Field(..., min_length=1, max_length=MAX_ENDPOINT_ID_LENGTH)
    model: str = Field(..., min_length=1, max_length=MAX_MODEL_LENGTH)
    language: str = Field("", max_length=MAX_LANGUAGE_LENGTH)


class TranscriptionSettingsView(BaseModel):
    endpoint_id: str
    model: str
    language: str
    chunk_seconds: int | None
    parallel: int | None
    timestamps: str | None
    updated_at: str


class TranscriptionIssue(BaseModel):
    code: str
    message: str


class TranscriptionSettingsResponse(BaseModel):
    settings: TranscriptionSettingsView | None
    issue: TranscriptionIssue | None


class TranscriptionTestResponse(BaseModel):
    success: bool
    message: str
    latency_ms: int
    text: str
    timestamps: str | None


def _require_local_transcription() -> None:
    if settings.is_hosted_mode:
        raise HTTPException(status_code=403, detail=HOSTED_TRANSCRIPTION_DETAIL)


def _settings_response(
    clerk_user_id: str, stored: TranscriptionSettings | None
) -> TranscriptionSettingsResponse:
    issue = None
    try:
        resolve_stt_endpoint(
            clerk_user_id,
            endpoint_id=stored.endpoint_id if stored else None,
            model=stored.model if stored else None,
        )
    except SttNotReadyError as exc:
        issue = TranscriptionIssue(code=exc.reason, message=str(exc))
    except EndpointNotConfiguredError as exc:
        issue = TranscriptionIssue(code="not_configured", message=str(exc))
    view = None
    if stored is not None:
        assert stored.updated_at is not None
        view = TranscriptionSettingsView(
            endpoint_id=stored.endpoint_id,
            model=stored.model,
            language=stored.language,
            chunk_seconds=stored.chunk_seconds,
            parallel=stored.parallel,
            timestamps=stored.timestamps,
            updated_at=stored.updated_at.isoformat(timespec="microseconds") + "Z",
        )
    return TranscriptionSettingsResponse(settings=view, issue=issue)


@router.get("/settings", response_model=TranscriptionSettingsResponse)
def get_transcription_settings(current_user: CurrentUser = Depends(get_current_user)):
    """Return the saved transcription setup and whether it can transcribe right now."""
    _require_local_transcription()
    return _settings_response(current_user.clerk_user_id, read_settings(current_user.clerk_user_id))


@router.put("/settings", response_model=TranscriptionSettingsResponse)
def put_transcription_settings(
    request: TranscriptionSettingsRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Save the self-hosted transcription connection, model, language and chunking."""
    _require_local_transcription()
    try:
        stored = save_settings(
            current_user.clerk_user_id,
            TranscriptionSettings(
                endpoint_id=request.endpoint_id,
                model=request.model,
                language=request.language,
                chunk_seconds=request.chunk_seconds,
                parallel=request.parallel,
            ),
            base_updated_at=request.base_updated_at,
        )
    except TranscriptionSettingsConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _settings_response(current_user.clerk_user_id, stored)


@router.post("/settings/test", response_model=TranscriptionTestResponse)
def test_transcription_settings(
    request: TranscriptionTestRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Transcribe the bundled short clip with a saved or draft selection without saving settings."""
    _require_local_transcription()
    try:
        result = endpoint_stt_service.test_connection(
            current_user.clerk_user_id,
            request.endpoint_id,
            request.model,
            request.language,
        )
    except SttNotReadyError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return TranscriptionTestResponse(
        success=result.success,
        message=result.message,
        latency_ms=result.latency_ms,
        text=result.text,
        timestamps=result.timestamps,
    )


def _validate_audio_file(file: UploadFile) -> None:
    """Validate uploaded audio file."""
    # Check content type
    content_type = file.content_type or ""
    if content_type and content_type not in SUPPORTED_AUDIO_FORMATS:
        # Also check by extension as fallback
        ext = os.path.splitext(file.filename or "")[1].lower()
        if ext not in SUPPORTED_EXTENSIONS:
            raise HTTPException(
                status_code=400,
                detail={
                    "error": f"Unsupported audio format: {content_type}. "
                    f"Supported formats: {', '.join(SUPPORTED_EXTENSIONS)}"
                },
            )


@router.post("/transcribe", response_model=TranscriptionResponse)
async def transcribe_audio(
    file: UploadFile = File(...),
    current_user: CurrentUser = Depends(get_current_user),
) -> TranscriptionResponse:
    """
    Transcribe audio file to VTT format using the configured STT service.

    Args:
        file: Audio file to transcribe (MP3, WAV, etc.)
        current_user: Authenticated account

    Returns:
        TranscriptionResponse with VTT content
    """
    logger.info(
        "STT transcription requested",
        extra={
            "event_domain": "transcription",
            "event_action": "transcribe",
            "event_outcome": "unknown",
            "fields": {"clerk_user_id": current_user.clerk_user_id, "filename": file.filename},
        },
    )

    # Validate input
    _validate_audio_file(file)

    # Save uploaded file to temp location
    ext = os.path.splitext(file.filename or "audio.mp3")[1].lower()
    if not ext:
        ext = ".mp3"

    try:
        with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as tmp:
            content = await file.read()
            tmp.write(content)
            temp_path = tmp.name

        transcript = await run_in_threadpool(
            stt_service.transcribe_audio,
            temp_path,
            current_user.clerk_user_id,
            attribution=CallAttribution("transcription"),
        )

        logger.info(
            "STT transcription completed",
            extra={
                "event_domain": "transcription",
                "event_action": "transcribe",
                "event_outcome": "success",
                "fields": {"clerk_user_id": current_user.clerk_user_id},
            },
        )

        return TranscriptionResponse(
            transcription=transcript.vtt,
            filename=file.filename or "audio",
        )

    except BillingBlockedError:
        # The application's gateway error handler answers 402.
        raise

    except ValueError as e:
        logger.error(
            "STT input validation failed",
            exc_info=True,
            extra={
                "event_domain": "transcription",
                "event_action": "transcribe_validate",
                "event_outcome": "failure",
            },
        )
        raise HTTPException(status_code=400, detail={"error": str(e)}) from e

    except Exception as e:
        capture_error(e, context="stt-transcription")
        logger.exception(
            "STT transcription failed",
            extra={
                "event_domain": "transcription",
                "event_action": "transcribe",
                "event_outcome": "failure",
            },
        )
        raise HTTPException(
            status_code=500,
            detail={"error": f"Transcription failed: {str(e)}"},
        ) from e

    finally:
        # Cleanup temp file
        if "temp_path" in locals() and os.path.exists(temp_path):
            try:
                os.unlink(temp_path)
            except Exception:
                pass
