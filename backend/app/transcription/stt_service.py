"""
STT (Speech-to-Text) Service entry point.

The hosted online edition uses Mistral's Voxtral models. The self-hosted edition
calls the user's selected Endpoint. Both return a ``Transcript`` and reuse
chunk results through ``app.transcription.chunks``.
"""

import os
from collections.abc import Callable

from fastapi import HTTPException

from app.core.config import settings
from app.gateway.billing import CallAttribution
from app.gateway.endpoints import STT_NOT_READY_MESSAGE, resolve_stt_endpoint
from app.gateway.errors import SttNotReadyError
from app.shared.logger import get_logger
from app.transcription.chunks import SavedChunks, Transcript
from app.transcription.endpoint_stt_service import transcribe_with_endpoint
from app.transcription.mistral_stt_service import transcribe_with_mistral
from app.transcription.settings_service import TranscriptionSelection, read_settings

logger = get_logger(__name__)


def current_transcription_selection(clerk_user_id: str) -> TranscriptionSelection | None:
    """The self-hosted transcription choice at this moment; hosted mode uses the server setup."""
    if settings.is_hosted_mode:
        return None
    stored = read_settings(clerk_user_id)
    if stored is None:
        return None
    return TranscriptionSelection(
        endpoint_id=stored.endpoint_id,
        model=stored.model,
        language=stored.language,
        chunk_seconds=stored.chunk_seconds,
        parallel=stored.parallel,
    )


def require_transcription(clerk_user_id: str) -> TranscriptionSelection | None:
    """Reject work that needs speech-to-text while it cannot run, and snapshot the choice."""
    if settings.is_hosted_mode:
        return None
    try:
        resolve_stt_endpoint(clerk_user_id)
    except SttNotReadyError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    selection = current_transcription_selection(clerk_user_id)
    if selection is None:
        raise HTTPException(status_code=409, detail=STT_NOT_READY_MESSAGE)
    return selection


def transcribe_audio(
    audio_path: str,
    clerk_user_id: str,
    *,
    attribution: CallAttribution,
    saved: SavedChunks | None = None,
    should_stop: Callable[[], bool] | None = None,
    selection: TranscriptionSelection | None = None,
) -> Transcript:
    """Transcribe an audio file to WebVTT with the configured STT service."""
    if not os.path.exists(audio_path):
        raise FileNotFoundError(f"Audio file not found: {audio_path}")

    mode = "hosted" if settings.is_hosted_mode else "self-hosted"
    try:
        if settings.is_hosted_mode:
            logger.info(
                "STT transcribe: %s (provider=mistral, model=%s)",
                audio_path,
                settings.MISTRAL_STT_MODEL,
            )
            transcript = transcribe_with_mistral(
                audio_path,
                clerk_user_id,
                attribution=attribution,
                saved=saved,
                should_stop=should_stop,
            )
        else:
            transcript = transcribe_with_endpoint(
                audio_path,
                clerk_user_id,
                attribution=attribution,
                saved=saved,
                should_stop=should_stop,
                selection=selection,
            )
    except Exception:
        logger.exception("STT transcription failed: %s (mode=%s)", audio_path, mode)
        raise

    vtt = transcript.vtt
    if not vtt or vtt.strip() == "WEBVTT":
        logger.warning("STT transcription returned no content for %s (mode=%s)", audio_path, mode)
        return Transcript("WEBVTT\n\n", transcript.coarse_seconds)
    return transcript
