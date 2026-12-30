"""Chunked speech-to-text splitting, per-chunk result reuse and saving.

Each chunk result is stored in the note task folder as soon as its paid call
returns, keyed by the recording, model settings and chunk position, so a retry
only calls chunks that still lack a result. All saved chunks are read before the
first paid call, so an unreadable store stops the run before it spends money.
"""

import asyncio
import concurrent.futures
import csv
import json
import math
import os
import subprocess
import tempfile
import threading
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, TypeGuard, cast

from app.kernel.artifacts import ARTIFACTS_DIR
from app.shared.logger import get_logger
from app.shared.path_helper import StorageWriteError, UniversalFileHandler
from app.shared.stage_inputs import input_sha256

logger = get_logger(__name__)

CHUNK_RESULTS_DIR = f"{ARTIFACTS_DIR}/transcript_chunks"
MAX_TIMESTAMP_SECONDS = 360_000
MIN_SPLITTABLE_SECONDS = 10


class ChunkTooLargeError(RuntimeError):
    """The upstream service refused a chunk as too large, so it must be split and retried."""


@dataclass(frozen=True)
class AudioChunk:
    index: int
    path: str
    start: float
    end: float
    part: str = ""


@dataclass(frozen=True)
class SpeechSegment:
    start: float
    end: float
    text: str


@dataclass(frozen=True)
class ChunkTranscript:
    text: str = ""
    segments: tuple[SpeechSegment, ...] = ()
    coarse_seconds: float = 0.0


@dataclass(frozen=True)
class Transcript:
    vtt: str
    coarse_seconds: int | None = None


@dataclass(frozen=True)
class SavedChunks:
    """`replaces` identifies the saved transcript this run will replace.

    Saving a new transcript changes that identity, invalidating chunks left
    on other machines or by failed cleanup.
    """

    task_folder: str
    audio_sha256: str
    replaces: str = ""


def split_audio(
    audio_path: str, output_dir: str, chunk_seconds: int, *, bitrate: str, min_seconds: float = 0.0
) -> list[AudioChunk]:
    """Split audio into 16 kHz mono MP3 chunks with offsets relative to the recording."""
    os.makedirs(output_dir, exist_ok=True)  # local-ok: temporary STT chunk directory
    pattern = os.path.join(output_dir, "chunk_%05d.mp3")
    manifest = os.path.join(output_dir, "segments.csv")
    cmd = [
        "ffmpeg", "-nostdin", "-v", "error", "-i", audio_path,
        "-vn", "-ac", "1", "-ar", "16000", "-b:a", bitrate,
        "-f", "segment", "-segment_time", str(chunk_seconds), "-reset_timestamps", "1",
        "-segment_list", manifest, "-segment_list_type", "csv",
        "-y", pattern,
    ]  # fmt: skip
    try:
        subprocess.run(cmd, check=True, capture_output=True)
    except subprocess.CalledProcessError as exc:
        logger.error("Failed to split audio: %s", exc.stderr.decode(errors="ignore"))
        raise RuntimeError("Failed to split audio file for transcription") from exc

    chunks: list[AudioChunk] = []
    offset = 0.0
    with open(manifest, encoding="utf-8", newline="") as stream:  # local-ok: temporary ffmpeg segment list
        entries = list(csv.reader(stream))
    for index, (name, start, end) in enumerate(entries):
        path = os.path.join(output_dir, name)
        last = index == len(entries) - 1
        duration = _duration(path)
        if duration is None:
            # A tail of just one or two MP3 frames carries no recognizable speech.
            if last and float(end) - float(start) < max(min_seconds, 0.1):
                continue
            raise RuntimeError(f"Could not measure audio chunk {name}")
        if last and duration < min_seconds:
            continue
        chunk = AudioChunk(index=len(chunks), path=path, start=offset, end=offset + duration)
        chunks.append(chunk)
        offset = chunk.end
    if not chunks:
        raise RuntimeError("Audio splitting did not produce any chunks")
    return chunks


def transcribe_chunks(
    chunks: Sequence[AudioChunk],
    call: Callable[[AudioChunk, Callable[[], bool]], ChunkTranscript],
    *,
    inputs: Mapping[str, Any],
    parallel: int = 1,
    saved: SavedChunks | None = None,
    should_stop: Callable[[], bool] | None = None,
) -> list[ChunkTranscript]:
    """Transcribe chunks, reusing saved results and saving each new result before continuing."""
    results: list[ChunkTranscript | None] = [None] * len(chunks)
    if saved is not None:
        for position, chunk in enumerate(chunks):
            if should_stop and should_stop():
                raise asyncio.CancelledError
            path = _chunk_file_path(saved.task_folder, chunk.index, chunk.part)
            results[position] = _load_chunk(path, _chunk_input_sha(saved, chunk, inputs))
    reused = sum(result is not None for result in results)
    logger.info("Transcribing %d audio chunks (%d reused from saved results)", len(chunks), reused)

    pending = [(position, chunk) for position, chunk in enumerate(chunks) if results[position] is None]
    # With every chunk reused, no paid worker will check for cancellation during the last read.
    if not pending and should_stop and should_stop():
        raise asyncio.CancelledError

    failures: list[tuple[int, BaseException]] = []
    lock = threading.Lock()

    def stopped() -> bool:
        with lock:
            if failures:
                return True
        return bool(should_stop and should_stop())

    def save(chunk: AudioChunk, transcript: ChunkTranscript) -> None:
        if saved is None:
            return
        path = _chunk_file_path(saved.task_folder, chunk.index, chunk.part)
        payload = _serialize_chunk(transcript, _chunk_input_sha(saved, chunk, inputs))
        UniversalFileHandler.write_checkpoint(path, payload)

    def transcribe_one(chunk: AudioChunk, stopped: Callable[[], bool]) -> ChunkTranscript | None:
        if stopped():
            return None
        if saved is not None and chunk.part:
            path = _chunk_file_path(saved.task_folder, chunk.index, chunk.part)
            existing = _load_chunk(path, _chunk_input_sha(saved, chunk, inputs))
            if existing is not None:
                return existing
        try:
            transcript = call(chunk, stopped)
        except ChunkTooLargeError as exc:
            if chunk.end - chunk.start < MIN_SPLITTABLE_SECONDS:
                raise
            joined = transcribe_split(chunk, stopped, exc)
            if joined is None:
                return None
            transcript = joined
        if not valid_timestamps(transcript):
            raise RuntimeError(f"Invalid timestamps for audio chunk {chunk.index}")
        save(chunk, transcript)
        return transcript

    def transcribe_split(
        parent: AudioChunk, stopped: Callable[[], bool], error: ChunkTooLargeError
    ) -> ChunkTranscript | None:
        chunk_seconds = math.ceil((parent.end - parent.start) / 2)
        with tempfile.TemporaryDirectory(prefix="transcript_split_") as tmpdir:
            pieces = split_audio(parent.path, tmpdir, chunk_seconds, bitrate="32k")
            if len(pieces) < 2:
                raise error
            children = [
                AudioChunk(
                    index=parent.index,
                    path=piece.path,
                    start=piece.start,
                    end=piece.end,
                    part=f"{parent.part}{position}",
                )
                for position, piece in enumerate(pieces)
            ]
            results: list[tuple[AudioChunk, ChunkTranscript]] = []
            for child in children:
                if stopped():
                    return None
                transcript = transcribe_one(child, stopped)
                if transcript is None:
                    return None
                results.append((child, transcript))
        return _merge_child_transcripts(results)

    def run_one(position: int, chunk: AudioChunk) -> None:
        try:
            transcript = transcribe_one(chunk, stopped)
            if transcript is not None:
                results[position] = transcript
        except BaseException as exc:
            with lock:
                failures.append((chunk.index, exc))

    if pending:
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, parallel)) as pool:
            for position, chunk in pending:
                pool.submit(run_one, position, chunk)

    if failures:
        primary = next((i for i, (_, exc) in enumerate(failures) if isinstance(exc, StorageWriteError)), 0)
        for i, (index, exc) in enumerate(failures):
            if i != primary:
                logger.warning("Audio chunk %d also failed: %s", index, exc)
        raise failures[primary][1]
    if any(result is None for result in results):
        raise asyncio.CancelledError()
    return cast(list[ChunkTranscript], results)


def _merge_child_transcripts(results: Sequence[tuple[AudioChunk, ChunkTranscript]]) -> ChunkTranscript:
    texts: list[str] = []
    segments: list[SpeechSegment] = []
    coarse_seconds = 0.0
    for child, transcript in results:
        if transcript.text.strip():
            texts.append(transcript.text.strip())
        usable = tuple(segment for segment in transcript.segments if segment.text.strip())
        child_coarse = transcript.coarse_seconds
        if not usable and transcript.text.strip():
            child_coarse = max(child_coarse, child.end - child.start)
            usable = (SpeechSegment(start=0.0, end=child.end - child.start, text=transcript.text),)
        coarse_seconds = max(coarse_seconds, child_coarse)
        for segment in usable:
            segments.append(
                SpeechSegment(
                    start=child.start + segment.start,
                    end=child.start + segment.end,
                    text=segment.text,
                )
            )
    return ChunkTranscript(text=" ".join(texts), segments=tuple(segments), coarse_seconds=coarse_seconds)


def clear_saved_chunks(task_folder: str) -> None:
    """Delete saved chunk results after the whole transcript has been stored."""
    dir_path = _chunk_dir(task_folder)
    try:
        files = UniversalFileHandler.list_files(dir_path, "chunk_*.json", strict=True)
    except Exception as exc:
        logger.warning("Could not list saved transcript chunks in %s: %s", dir_path, exc)
        files = []
    for path in files:
        try:
            if not UniversalFileHandler.remove(path, strict=True):
                logger.warning("Could not remove saved transcript chunk %s", path)
        except Exception as exc:
            logger.warning("Could not remove saved transcript chunk %s: %s", path, exc)
    try:
        os.rmdir(dir_path)  # local-ok: remove the empty local chunk directory
    except OSError:
        pass


def _chunk_dir(task_folder: str) -> str:
    return os.path.join(task_folder, CHUNK_RESULTS_DIR)


def _chunk_file_path(task_folder: str, index: int, part: str = "") -> str:
    suffix = f"-{part}" if part else ""
    return os.path.join(_chunk_dir(task_folder), f"chunk_{index:05d}{suffix}.json")


def _chunk_input_sha(saved: SavedChunks, chunk: AudioChunk, inputs: Mapping[str, Any]) -> str:
    identity: dict[str, Any] = {
        "audio": saved.audio_sha256,
        "replaces": saved.replaces,
        "index": chunk.index,
        "start": chunk.start,
        "end": chunk.end,
        **inputs,
    }
    if chunk.part:
        identity["part"] = chunk.part
    return input_sha256(**identity)


def valid_timestamps(transcript: ChunkTranscript) -> bool:
    return all(
        _is_number(value) and 0 <= value <= MAX_TIMESTAMP_SECONDS
        for segment in transcript.segments
        for value in (segment.start, segment.end)
    )


def _result_payload(transcript: ChunkTranscript) -> dict[str, Any]:
    return {
        "text": transcript.text,
        "segments": [
            {"start": float(segment.start), "end": float(segment.end), "text": segment.text}
            for segment in transcript.segments
        ],
        "coarse_seconds": float(transcript.coarse_seconds),
    }


def _legacy_result_payload(transcript: ChunkTranscript) -> dict[str, Any]:
    return {
        "text": transcript.text,
        "segments": [
            {"start": float(segment.start), "end": float(segment.end), "text": segment.text}
            for segment in transcript.segments
        ],
    }


def _serialize_chunk(transcript: ChunkTranscript, input_hash: str) -> str:
    result = _result_payload(transcript)
    return json.dumps(
        {
            "input_sha256": input_hash,
            "result": result,
            "result_sha256": input_sha256(result=result),
        },
        ensure_ascii=False,
        allow_nan=False,
    )


def _load_chunk(path: str, expected_input_hash: str) -> ChunkTranscript | None:
    def accept(contents: list[str]) -> ChunkTranscript | None:
        try:
            payload = json.loads(contents[0])
        except ValueError:
            return None
        if not isinstance(payload, dict) or payload.get("input_sha256") != expected_input_hash:
            return None
        result = payload.get("result")
        if not isinstance(result, dict):
            return None
        text = result.get("text")
        raw_segments = result.get("segments")
        if not isinstance(text, str) or not isinstance(raw_segments, list):
            return None
        segments: list[SpeechSegment] = []
        for item in raw_segments:
            if not isinstance(item, dict):
                return None
            start = item.get("start")
            end = item.get("end")
            segment_text = item.get("text")
            if not _is_number(start) or not _is_number(end) or not isinstance(segment_text, str):
                return None
            try:
                segments.append(SpeechSegment(start=float(start), end=float(end), text=segment_text))
            except OverflowError:
                return None
        raw_coarse = result.get("coarse_seconds", 0.0)
        if not _is_number(raw_coarse):
            return None
        try:
            coarse_seconds = float(raw_coarse)
        except OverflowError:
            return None
        if not math.isfinite(coarse_seconds) or coarse_seconds < 0:
            return None
        transcript = ChunkTranscript(text=text, segments=tuple(segments), coarse_seconds=coarse_seconds)
        if not valid_timestamps(transcript):
            return None
        stored_hash = payload.get("result_sha256")
        if stored_hash != input_sha256(result=_result_payload(transcript)) and not (
            coarse_seconds == 0.0
            and stored_hash == input_sha256(result=_legacy_result_payload(transcript))
        ):
            return None
        return transcript

    return UniversalFileHandler.load_checkpoint((path,), accept)


def _is_number(value: Any) -> TypeGuard[int | float]:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _duration(path: str) -> float | None:
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
        capture_output=True,
        text=True,
    )
    try:
        duration = float(probe.stdout.strip())
    except ValueError:
        return None
    return duration if probe.returncode == 0 and math.isfinite(duration) and duration > 0 else None
