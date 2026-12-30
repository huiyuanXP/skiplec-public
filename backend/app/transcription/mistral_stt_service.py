"""
Mistral STT (Speech-to-Text) Service.

Uses Mistral's audio transcription API (voxtral-mini) with retry-on-429,
automatic fallback to a second model, and a single-cue WebVTT result.
Files up to 25 MiB are sent whole; larger files are split into 600 s chunks
and reassembled, with successful chunks saved for reuse.
"""

import os
import tempfile
import time
from collections.abc import Callable

from app.core.config import settings
from app.gateway.billing import CallAttribution
from app.gateway.core import transcribe_audio as gateway_transcribe_audio
from app.gateway.endpoints import resolve_stt_endpoint
from app.gateway.errors import BillingBlockedError, GatewayError, UpstreamError
from app.shared.logger import get_logger
from app.transcription.chunks import (
    AudioChunk,
    ChunkTranscript,
    SavedChunks,
    Transcript,
    split_audio,
    transcribe_chunks,
)

logger = get_logger(__name__)

MISTRAL_TIMEOUT_SECONDS = 300
MAX_RATE_LIMIT_RETRIES = 3
RATE_LIMIT_BACKOFF_BASE = 10  # seconds
MAX_CHUNK_SIZE_BYTES = 25 * 1024 * 1024
CHUNK_SECONDS = 600


def _check_retry(stopped: Callable[[], bool], model: str, error: GatewayError) -> None:
    if stopped():
        reason = error.message
        if isinstance(error, UpstreamError) and error.upstream_status:
            reason = f"HTTP {error.upstream_status}: {reason}"
        raise RuntimeError(f"Mistral STT {model} failed: {reason}. Run stopped before retry") from error


def _transcribe_with_model(
    clerk_user_id: str,
    audio_path: str,
    model: str,
    attribution: CallAttribution,
    stopped: Callable[[], bool],
) -> str:
    """Call the gateway Mistral audio transcriptions endpoint with file upload."""
    filename = os.path.basename(audio_path)
    logger.info("Mistral STT: sending file=%s model=%s", filename, model)

    attempt = 0
    while True:
        try:
            result = gateway_transcribe_audio(
                clerk_user_id,
                audio_path,
                attribution=attribution,
                model=model,
            )
            break
        except UpstreamError as exc:
            if exc.upstream_status != 429 or attempt >= MAX_RATE_LIMIT_RETRIES:
                raise
            _check_retry(stopped, model, exc)
            wait = RATE_LIMIT_BACKOFF_BASE * (2 ** attempt)
            attempt += 1
            logger.warning(
                "Mistral STT rate limited (429): model=%s attempt=%d/%d, retrying in %ds",
                model,
                attempt,
                MAX_RATE_LIMIT_RETRIES,
                wait,
            )
            time.sleep(wait)
            _check_retry(stopped, model, exc)

    text = result.get("text")
    if not isinstance(text, str):
        raise UpstreamError("Mistral upstream returned no transcription text")
    usage = result.get("usage", {})
    language = result.get("language")
    logger.info(
        "Mistral STT success: model=%s language=%s audio_seconds=%s tokens=%s call_id=%s",
        model,
        language,
        usage.get("prompt_audio_seconds"),
        usage.get("total_tokens"),
        result.get("call_id"),
    )
    return text


def _transcribe_chunk(
    clerk_user_id: str,
    audio_path: str,
    primary_model: str,
    fallback_model: str,
    attribution: CallAttribution,
    stopped: Callable[[], bool],
) -> ChunkTranscript:
    try:
        text = _transcribe_with_model(clerk_user_id, audio_path, primary_model, attribution, stopped)
    except BillingBlockedError:
        raise
    except GatewayError as exc:
        _check_retry(stopped, primary_model, exc)
        logger.warning(
            "Mistral STT: primary model %s failed (%s), retrying with fallback %s",
            primary_model,
            exc,
            fallback_model,
        )
        try:
            text = _transcribe_with_model(clerk_user_id, audio_path, fallback_model, attribution, stopped)
        except BillingBlockedError:
            raise
        except GatewayError as fallback_error:
            raise RuntimeError(
                f"Mistral STT failed with both models: {primary_model}, {fallback_model}: {exc}; {fallback_error}"
            ) from fallback_error
    return ChunkTranscript(text=text)


def transcribe_with_mistral(
    audio_path: str,
    clerk_user_id: str,
    *,
    attribution: CallAttribution,
    saved: SavedChunks | None = None,
    should_stop: Callable[[], bool] | None = None,
) -> Transcript:
    """Transcribe an audio file with Voxtral fallback and return one-cue WebVTT."""
    if not settings.MISTRAL_API_KEY:
        raise ValueError("MISTRAL_API_KEY is not configured")
    resolve_stt_endpoint(clerk_user_id)
    primary_model = settings.MISTRAL_STT_MODEL
    fallback_model = settings.MISTRAL_STT_FALLBACK_MODEL
    file_size = os.path.getsize(audio_path)

    logger.info(
        "Mistral STT: file=%s size=%d primary=%s fallback=%s",
        audio_path,
        file_size,
        primary_model,
        fallback_model,
    )

    with tempfile.TemporaryDirectory(prefix="mistral_chunks_") as tmpdir:
        if file_size <= MAX_CHUNK_SIZE_BYTES:
            chunks = [AudioChunk(index=0, path=audio_path, start=0.0, end=0.0)]
            chunk_seconds = None
            bitrate = None
        else:
            logger.info(
                "Mistral STT: audio exceeds %d bytes, splitting into %d s chunks",
                MAX_CHUNK_SIZE_BYTES,
                CHUNK_SECONDS,
            )
            chunks = split_audio(audio_path, tmpdir, CHUNK_SECONDS, bitrate="128k")
            chunk_seconds = CHUNK_SECONDS
            bitrate = "128k"

        transcripts = transcribe_chunks(
            chunks,
            lambda chunk, stopped: _transcribe_chunk(
                clerk_user_id,
                chunk.path,
                primary_model,
                fallback_model,
                attribution,
                stopped,
            ),
            inputs={
                "provider": "mistral",
                "models": [primary_model, fallback_model],
                "language": None,
                "chunk_seconds": chunk_seconds,
                "bitrate": bitrate,
            },
            parallel=1,
            saved=saved,
            should_stop=should_stop,
        )

    texts = [transcript.text.strip() for transcript in transcripts if transcript.text.strip()]
    return Transcript(_text_to_vtt("\n\n".join(texts)))


def _text_to_vtt(text: str) -> str:
    """Wrap plain transcription text in minimal VTT format."""
    if not text or not text.strip():
        return "WEBVTT\n\n"

    lines = [
        "WEBVTT",
        "",
        "1",
        "00:00:00.000 --> 23:59:59.999",
        text.strip(),
        "",
    ]
    return "\n".join(lines)
