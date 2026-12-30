"""Transcribe audio through the user's selected Endpoint.

Audio is re-encoded to 16 kHz mono MP3 and split into chunks from the saved
settings (60 s by default). Each chunk is sent to the Endpoint's
``/audio/transcriptions`` service through the gateway; successful chunks are
saved and reused through ``transcription.chunks``. Segment timestamps are shifted
by the chunk's start offset and written as one WebVTT cue per segment. Services
that only return whole text mark the transcript as coarse.
"""

from __future__ import annotations

import os
import random
import tempfile
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import Any

import webvtt
from webvtt.models import Timestamp

from app.gateway.billing import CallAttribution
from app.gateway.core import transcribe_audio as gateway_transcribe_audio
from app.gateway.endpoints import STT_NOT_READY_MESSAGE, resolve_stt_endpoint
from app.gateway.errors import (
    BillingBlockedError,
    GatewayError,
    SttNotReadyError,
    UpstreamError,
    UpstreamTimeoutError,
)
from app.gateway.vendors import is_mistral_stt_service
from app.llm.url_security import is_private_address
from app.shared.logger import get_logger
from app.transcription.chunks import (
    ChunkTooLargeError,
    ChunkTranscript,
    SavedChunks,
    SpeechSegment,
    Transcript,
    split_audio,
    transcribe_chunks,
    valid_timestamps,
)
from app.transcription.settings_service import (
    DEFAULT_CHUNK_SECONDS,
    TranscriptionSelection,
    read_settings,
    record_timestamps,
)

logger = get_logger(__name__)

REQUEST_TIMEOUT_SECONDS = 300.0
CONNECTION_TEST_TIMEOUT_SECONDS = 60.0
CONNECTION_TEST_AUDIO = os.path.join(os.path.dirname(__file__), "assets", "connection_test.mp3")
CONNECTION_TEST_AUDIO_SECONDS = 11.088
MAX_ATTEMPTS = 8
MAX_CONNECT_ATTEMPTS = 4
MAX_TIMEOUT_ATTEMPTS = 3
MAX_BACKOFF_SECONDS = 60
DEFAULT_PARALLEL_PRIVATE = 1
DEFAULT_PARALLEL_PUBLIC = 3
_FORMAT_STATUS = {400, 415, 422}
_IMMEDIATE_STATUS = {401, 402, 403, 404}
_TOO_LARGE_PHRASES = ("too large", "maximum content size", "file size", "too long", "longer than")
_CREDIT_PHRASES = ("insufficient_quota", "exceeded your current quota", "billing")


class TranscriptionError(RuntimeError):
    """A transcription request failed with a message the user can act on."""


class _UnusableTranscript(Exception):
    pass


@dataclass(frozen=True)
class ConnectionTestResult:
    success: bool
    message: str
    latency_ms: int
    text: str = ""
    timestamps: str | None = None


class _LevelState:
    """The request variant that currently works, shared by all chunks of one run."""

    def __init__(self, count: int) -> None:
        self._last = max(count - 1, 0)
        self._index = 0
        self._lock = threading.Lock()

    @property
    def index(self) -> int:
        with self._lock:
            return self._index

    def rejected(self, index: int) -> None:
        with self._lock:
            self._index = max(self._index, min(index + 1, self._last))

    def succeeded(self, index: int) -> None:
        with self._lock:
            self._index = max(self._index, min(index, self._last))


def _upstream_text(exc: GatewayError) -> str:
    detail = getattr(exc, "detail", None)
    if isinstance(detail, str) and detail.strip():
        return detail
    return exc.message


def _upstream_status(exc: GatewayError) -> int | None:
    status = getattr(exc, "upstream_status", None)
    return status if isinstance(status, int) and not isinstance(status, bool) else None


def _is_credit_failure(exc: GatewayError) -> bool:
    status = _upstream_status(exc)
    if status == 402:
        return True
    if status != 429:
        return False
    description = _upstream_text(exc).lower()
    return any(phrase in description for phrase in _CREDIT_PHRASES)


def _is_too_large(exc: GatewayError) -> bool:
    status = _upstream_status(exc)
    if status == 413:
        return True
    if status != 400:
        return False
    description = _upstream_text(exc).lower()
    return any(phrase in description for phrase in _TOO_LARGE_PHRASES)


def describe_failure(exc: GatewayError, name: str) -> str:
    """Turn a gateway failure into one actionable sentence naming the connection."""
    if isinstance(exc, UpstreamTimeoutError):
        return f"{name} took too long to answer. Try again, or use shorter chunks in the transcription settings."
    upstream_status = _upstream_status(exc)
    if isinstance(exc, UpstreamError):
        status = upstream_status
    else:
        status = upstream_status if upstream_status is not None else getattr(exc, "status_code", None)
    if status in (401, 403):
        return (
            f"{name} rejected the API key (HTTP {status}). Update the key in Settings → Models, then try again."
        )
    if _is_credit_failure(exc):
        return f"{name} has no remaining credit. Top up there, then try again."
    if status == 429:
        return f"{name} is limiting requests (HTTP 429). Wait a while, then try again."
    if status == 404:
        return (
            f"{name} has no transcription service or model at this address (HTTP 404). "
            "Check the connection and model in the transcription settings."
        )
    if status is None:
        return (
            f"Could not reach {name}. Check that the service is running and that its address is reachable "
            "from Skiplec, then try again."
        )
    return (
        f"{name} could not transcribe the audio (HTTP {status}). "
        "Check the connection and model in the transcription settings, then try again."
    )


def transcribe_with_endpoint(
    audio_path: str,
    clerk_user_id: str,
    *,
    attribution: CallAttribution,
    saved: SavedChunks | None = None,
    should_stop: Callable[[], bool] | None = None,
    selection: TranscriptionSelection | None = None,
) -> Transcript:
    """Transcribe an audio file to multi-cue WebVTT with absolute timestamps."""
    if selection is None:
        stored = read_settings(clerk_user_id)
        if stored is None:
            raise SttNotReadyError(STT_NOT_READY_MESSAGE, reason="not_configured")
        selection = TranscriptionSelection(
            endpoint_id=stored.endpoint_id,
            model=stored.model,
            language=stored.language,
            chunk_seconds=stored.chunk_seconds,
            parallel=stored.parallel,
        )
    endpoint = resolve_stt_endpoint(clerk_user_id, endpoint_id=selection.endpoint_id, model=selection.model)
    chunk_seconds = selection.chunk_seconds if selection.chunk_seconds is not None else DEFAULT_CHUNK_SECONDS
    language = selection.language or None
    if selection.parallel is not None:
        parallel = selection.parallel
    else:
        parallel = DEFAULT_PARALLEL_PRIVATE if is_private_address(endpoint.base_url) else DEFAULT_PARALLEL_PUBLIC
    levels = _request_levels(endpoint.base_url, endpoint.model, language)
    level_state = _LevelState(len(levels))

    with tempfile.TemporaryDirectory(prefix="endpoint_chunks_") as tmpdir:
        # The services can hallucinate speech on very short tails.
        chunks = split_audio(audio_path, tmpdir, chunk_seconds, bitrate="32k", min_seconds=0.5)
        logger.info(
            "Endpoint STT: %s -> %d chunks of <= %ds (endpoint=%s model=%s parallel=%d)",
            audio_path,
            len(chunks),
            chunk_seconds,
            endpoint.provider_id,
            endpoint.model,
            parallel,
        )
        results = transcribe_chunks(
            chunks,
            lambda chunk, stopped: _transcribe_chunk(
                clerk_user_id,
                chunk.path,
                chunk.end - chunk.start,
                attribution=attribution,
                endpoint=endpoint,
                name=endpoint.display_name,
                levels=levels,
                level_state=level_state,
                stopped=stopped,
            ),
            inputs={
                "provider": endpoint.provider_id,
                "model": endpoint.model,
                "language": language,
                "chunk_seconds": chunk_seconds,
                "bitrate": "32k",
            },
            parallel=parallel,
            saved=saved,
            should_stop=should_stop,
        )

    captions = []
    coarse_duration = 0.0
    for chunk, transcript in zip(chunks, results, strict=True):
        segments = transcript.segments
        has_text = bool(transcript.text.strip())
        has_segments = any(seg.text.strip() for seg in segments)
        coarse_duration = max(coarse_duration, transcript.coarse_seconds)
        if has_text and not has_segments:
            coarse_duration = max(coarse_duration, chunk.end - chunk.start)
            segments = (SpeechSegment(start=0.0, end=chunk.end - chunk.start, text=transcript.text),)
        for seg in segments:
            text = " ".join(seg.text.split())
            if not text:
                continue
            start = chunk.start + seg.start
            end = max(chunk.start + seg.end, start)
            # The string parser in webvtt-py accepts only two digits for hours.
            caption = webvtt.Caption(text=text)
            caption.start_time = _timestamp(start)
            caption.end_time = _timestamp(end)
            captions.append(caption)
    coarse_seconds = int(round(coarse_duration)) if coarse_duration > 0 else None
    if not captions:
        return Transcript("WEBVTT\n\n", coarse_seconds)
    return Transcript(webvtt.WebVTT(captions=captions).content, coarse_seconds)


def _request_levels(base_url: str, model: str, language: str | None) -> list[dict[str, Any]]:
    if is_mistral_stt_service(base_url, model):
        if language:
            return [
                {"timestamp_granularities": "segment", "language": language},
                {"timestamp_granularities": "segment"},
                {"language": language},
            ]
        return [{"timestamp_granularities": "segment"}, {}]
    base = {"language": language} if language else {}
    return [
        {"response_format": "verbose_json", **base},
        {"response_format": "json", **base},
    ]


def _parse_segment(segment: object) -> SpeechSegment:
    if not isinstance(segment, dict):
        raise ValueError("expected an object")
    text = segment.get("text")
    if not isinstance(text, str):
        raise ValueError("expected string text")
    start, end = segment.get("start"), segment.get("end")
    if start is None or end is None or isinstance(start, bool) or isinstance(end, bool):
        raise ValueError("missing or non-numeric timestamp")
    try:
        return SpeechSegment(start=float(start), end=float(end), text=text)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError("invalid numeric timestamp") from exc


def _normalize_transcript(result: dict, name: str) -> ChunkTranscript:
    text = result.get("text")
    raw_segments = result.get("segments")
    if text is None and raw_segments is None:
        raise _UnusableTranscript("no transcription result")
    if text is not None and not isinstance(text, str):
        raise _UnusableTranscript("non-string transcription text")
    try:
        if raw_segments is not None and not isinstance(raw_segments, list):
            raise ValueError("expected a list of segment objects")
        segments = tuple(_parse_segment(seg) for seg in raw_segments or [])
        transcript = ChunkTranscript(text=text or "", segments=segments)
        if not valid_timestamps(transcript):
            raise ValueError("timestamp outside the supported range")
        if any(seg.text.strip() for seg in segments):
            return transcript
        if not transcript.text.strip() and (text is not None or not segments):
            return ChunkTranscript()
        raise ValueError("no segment text")
    except ValueError as exc:
        if not text or not text.strip():
            raise _UnusableTranscript(str(exc)) from exc
        logger.warning("%s STT using one chunk-long cue for unusable segments: %s", name, exc)
        return ChunkTranscript(text=text)


def _transcribe_chunk(
    clerk_user_id: str,
    path: str,
    audio_seconds: float,
    *,
    attribution: CallAttribution,
    endpoint,
    name: str,
    levels: list[dict[str, Any]],
    level_state: _LevelState,
    stopped: Callable[[], bool],
) -> ChunkTranscript:
    while True:
        level = level_state.index
        params = levels[level]
        attempt = 0
        last_error: GatewayError | None = None
        while True:
            attempt += 1
            retry_after = 0.0
            try:
                result = gateway_transcribe_audio(
                    clerk_user_id,
                    path,
                    attribution=attribution,
                    endpoint_id=endpoint.provider_id,
                    model=endpoint.model,
                    timeout=REQUEST_TIMEOUT_SECONDS,
                    audio_seconds=audio_seconds,
                    **params,
                )
            except (BillingBlockedError, SttNotReadyError):
                raise
            except UpstreamTimeoutError as exc:
                last_error = exc
                limit = MAX_TIMEOUT_ATTEMPTS
            except UpstreamError as exc:
                last_error = exc
                if _is_too_large(exc):
                    raise ChunkTooLargeError(describe_failure(exc, name)) from exc
                status = _upstream_status(exc)
                if status in _FORMAT_STATUS:
                    if level + 1 < len(levels):
                        level_state.rejected(level)
                        break
                    raise TranscriptionError(describe_failure(exc, name)) from exc
                if status in _IMMEDIATE_STATUS or _is_credit_failure(exc):
                    raise TranscriptionError(describe_failure(exc, name)) from exc
                retry_after = exc.retry_after or 0.0
                if status == 429 or status in (408, 409) or (status is not None and 500 <= status < 600):
                    limit = MAX_ATTEMPTS
                elif status is None and exc.message != "STT gateway call failed":
                    limit = MAX_CONNECT_ATTEMPTS
                else:
                    raise TranscriptionError(describe_failure(exc, name)) from exc
            except GatewayError as exc:
                raise TranscriptionError(describe_failure(exc, name)) from exc
            else:
                level_state.succeeded(level)
                logger.info("Endpoint STT chunk transcribed: call_id=%s", result.get("call_id"))
                try:
                    transcript = _normalize_transcript(result, name)
                except _UnusableTranscript as exc:
                    raise TranscriptionError(f"{name} returned an unusable transcript: {exc}") from exc
                if transcript.text.strip() and not any(seg.text.strip() for seg in transcript.segments):
                    transcript = replace(transcript, coarse_seconds=audio_seconds)
                return transcript
            logger.warning(
                "Endpoint STT chunk %s attempt %d/%d failed: %s",
                path,
                attempt,
                limit,
                describe_failure(last_error, name),
            )
            if stopped():
                raise TranscriptionError(describe_failure(last_error, name)) from last_error
            if attempt >= limit:
                raise TranscriptionError(describe_failure(last_error, name)) from last_error
            backoff = min(MAX_BACKOFF_SECONDS, 5 * 2 ** (attempt - 1)) + random.uniform(0, 1)
            time.sleep(max(backoff, retry_after))
            if stopped():
                raise TranscriptionError(describe_failure(last_error, name)) from last_error
        if stopped():
            raise TranscriptionError(describe_failure(last_error, name)) from last_error


def _timestamp(seconds: float) -> Timestamp:
    millis = int(round(seconds * 1000))
    hours, millis = divmod(millis, 3_600_000)
    minutes, millis = divmod(millis, 60_000)
    secs, millis = divmod(millis, 1000)
    return Timestamp(hours, minutes, secs, millis)


def test_connection(clerk_user_id: str, endpoint_id: str, model: str, language: str) -> ConnectionTestResult:
    """Send the short test clip once with the given draft selection and report what came back."""
    endpoint = resolve_stt_endpoint(
        clerk_user_id,
        endpoint_id=endpoint_id.strip(),
        model=model.strip(),
    )
    requested_language = language.strip() or None
    levels = _request_levels(endpoint.base_url, endpoint.model, requested_language)
    name = endpoint.display_name
    attribution = CallAttribution("connection_test")
    started = time.perf_counter()

    for level, params in enumerate(levels):
        try:
            result = gateway_transcribe_audio(
                clerk_user_id,
                CONNECTION_TEST_AUDIO,
                attribution=attribution,
                endpoint_id=endpoint.provider_id,
                model=endpoint.model,
                timeout=CONNECTION_TEST_TIMEOUT_SECONDS,
                audio_seconds=CONNECTION_TEST_AUDIO_SECONDS,
                **params,
            )
        except GatewayError as exc:
            if _upstream_status(exc) in _FORMAT_STATUS and level + 1 < len(levels):
                continue
            latency_ms = int(round((time.perf_counter() - started) * 1000))
            return ConnectionTestResult(False, describe_failure(exc, name), latency_ms)
        latency_ms = int(round((time.perf_counter() - started) * 1000))
        try:
            transcript = _normalize_transcript(result, name)
        except _UnusableTranscript as exc:
            return ConnectionTestResult(
                False, f"{name} returned an unusable transcript: {exc}", latency_ms
            )
        segment_texts = [segment.text.strip() for segment in transcript.segments if segment.text.strip()]
        text = transcript.text.strip() or " ".join(segment_texts)
        if not text:
            return ConnectionTestResult(
                False,
                f"{name} answered but heard no speech in the test audio. Try another model.",
                latency_ms,
            )
        timestamps = "segment" if segment_texts else "text"
        record_timestamps(clerk_user_id, endpoint.provider_id, endpoint.model, timestamps)
        return ConnectionTestResult(True, "Connection successful", latency_ms, text, timestamps)

    raise AssertionError("unreachable")
