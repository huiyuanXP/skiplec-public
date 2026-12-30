"""Transcript pipeline: a recording's speech or subtitle file becomes ``transcription.vtt|txt``.

Two stages with the same split the two-stage Lambda deployment uses:

- ``prepare_transcript`` and ``extract_audio`` are the CPU stage: ffmpeg converts
  video to MP3, which is reused only when its marker names the current video
  content, and the audio is registered as ``recording.audio``.
- ``transcribe`` is the I/O stage and selects ``transcribe_speech`` for STT or
  ``import_subtitles`` for a subtitle file's text. A stored transcription is reused
  only when its metadata names the current input. Paid STT chunk results live in
  the note folder until the transcript is committed.
"""

import asyncio
import hashlib
import os
import subprocess
import tempfile
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from uuid import uuid4

from app.document_parsing._task_state import running_subprocesses
from app.document_parsing.helpers import AUDIO_EXTENSIONS, read_subtitle_file
from app.document_parsing.task_service import TaskStoreUnavailableError, task_manager
from app.gateway.billing import CallAttribution
from app.kernel.artifact_legacy import record_recording_audio, record_recording_duration
from app.kernel.artifacts import (
    Artifact,
    best_effort_record,
    get_artifact_store,
    head_inputs,
    pin_source_references,
    workspace_for_task_folder,
)
from app.kernel.pending_outputs import Output, register_outputs
from app.kernel.projection_locks import paid_stage_lock
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler
from app.shared.stage_inputs import (
    clear_stage_marker,
    file_sha256,
    input_sha256,
    mark_stage_current,
    stage_is_current,
)
from app.shared.structured_logging import MEDIA_DIAGNOSTIC_LIMIT, media_diagnostic_tail
from app.shared.task_folders import MEDIA_STAGING_PREFIX, note_folder
from app.transcription.chunks import SavedChunks, clear_saved_chunks
from app.transcription.settings_service import TranscriptionSelection
from app.transcription.stt_service import transcribe_audio

logger = get_logger(__name__)

TRANSCRIPTION_VTT = "transcription.vtt"
TRANSCRIPTION_TXT = "transcription.txt"
TRANSCRIPTION_META = "transcript.input.json"


@dataclass(frozen=True)
class TranscriptSpec:
    """The transcript pipeline's input: a subtitle file replaces speech-to-text."""

    subtitle_path: str | None = None


@dataclass(frozen=True)
class TranscriptResult:
    transcription_path: str
    artifact: Artifact | None = None
    reused: bool = field(default=False, compare=False)


def _record_duration(base_dir: str, media_path: str) -> None:
    best_effort_record(
        "source.recording", lambda: record_recording_duration(base_dir, media_path), task_folder=base_dir
    )


async def extract_audio(
    task_id: str,
    media_path: str,
    *,
    strict_record: bool = False,
) -> tuple[str, bool]:
    """Make audio available for STT, reuse the current conversion, and register recording.audio."""
    base_dir = os.path.dirname(media_path)
    if _is_audio(media_path):
        audio_path = media_path
        reused = True
    else:
        source_sha = await asyncio.to_thread(file_sha256, media_path)
        mp3_path = _mp3_path(media_path)
        marker_path = _mp3_marker(mp3_path)
        video_sha = input_sha256(video=source_sha)
        if stage_is_current(marker_path, video_sha) and UniversalFileHandler.ensure_file(mp3_path, strict=True):
            logger.info(f"[CHECKPOINT] MP3 for {media_path} already exists, skipping conversion")
            audio_path = mp3_path
            reused = True
        else:
            # A separately uploaded recording can share the video's stem.
            await asyncio.to_thread(
                pin_source_references, workspace_for_task_folder(base_dir), os.path.basename(mp3_path)
            )
            audio_path = await convert_to_mp3(task_id, media_path)
            clear_stage_marker(marker_path)
            if not UniversalFileHandler.upload_file(audio_path):
                raise StorageWriteError(f"Could not save {os.path.basename(audio_path)}; try again later")
            mark_stage_current(marker_path, video_sha)
            logger.info(f"[TASK {task_id}] MP3 converted and stored for transcription")
            reused = False

    await asyncio.to_thread(_record_duration, base_dir, media_path)

    def record() -> Artifact:
        lineage = head_inputs(base_dir, ("source.recording", os.path.basename(media_path)))
        return record_recording_audio(base_dir, audio_path, input_lineage=lineage)

    if strict_record:
        record()
    else:
        best_effort_record("recording.audio", record, task_folder=base_dir)
    return audio_path, reused


async def prepare_transcript(task_id: str, media_path: str, spec: TranscriptSpec) -> None:
    """CPU stage: make audio available for STT when the transcript is not already settled."""
    if spec.subtitle_path:
        return
    source_sha = await asyncio.to_thread(file_sha256, media_path)

    stored = await asyncio.to_thread(_stored_transcription, media_path, input_sha256(source=source_sha), task_id)
    if stored:
        return
    await extract_audio(task_id, media_path)


async def transcribe(
    task_id: str,
    media_path: str,
    spec: TranscriptSpec,
    *,
    clerk_user_id: str,
    selection: TranscriptionSelection | None = None,
) -> TranscriptResult:
    """I/O stage: produce the transcription file next to the recording."""
    if spec.subtitle_path:
        return await import_subtitles(task_id, media_path, spec.subtitle_path, clerk_user_id=clerk_user_id)
    return await transcribe_speech(task_id, media_path, clerk_user_id=clerk_user_id, selection=selection)


async def transcribe_speech(
    task_id: str,
    media_path: str,
    *,
    clerk_user_id: str,
    selection: TranscriptionSelection | None = None,
) -> TranscriptResult:
    """Speech-to-text stage for one prepared recording."""
    return await asyncio.to_thread(
        _transcribe_recording,
        task_id,
        media_path,
        media_path,
        clerk_user_id=clerk_user_id,
        subtitle_path=None,
        selection=selection,
    )


async def import_subtitles(
    task_id: str, media_path: str, subtitle_path: str, *, clerk_user_id: str
) -> TranscriptResult:
    """Import a subtitle file as the recording's transcript."""
    return await asyncio.to_thread(
        _transcribe_recording,
        task_id,
        media_path,
        subtitle_path,
        clerk_user_id=clerk_user_id,
        subtitle_path=subtitle_path,
        selection=None,
    )


def _task_deleted(task_id: str) -> bool:
    """Whether the note is gone, so no further audio is paid for; an outage keeps the paid run going."""
    try:
        return task_manager.get_task(task_id, strict=True) is None
    except TaskStoreUnavailableError:
        return False


def _record_transcript(base_dir: str, transcription_path: str) -> Artifact | None:
    """Register the transcript with the same lineage and reuse rules as legacy transcripts."""
    content = (
        UniversalFileHandler.read_stored(transcription_path)
        if UniversalFileHandler._get_s3_key_from_path(transcription_path)
        else UniversalFileHandler.read_local_copy(transcription_path)
    )
    if content is None:
        raise StorageReadError(f"Could not read {os.path.basename(transcription_path)} for transcript registration")
    filename = os.path.basename(transcription_path)
    extension = os.path.splitext(filename)[1].lower().lstrip(".")
    source = "source.recording"
    if filename.lower() == "transcription.txt":
        # The index may be down here; the pending record below still has to be written.
        subtitle = best_effort_record(
            "source.subtitle", lambda: head_inputs(base_dir, ("source.subtitle", "*")), task_folder=base_dir
        )
        if subtitle is None or subtitle["inputs"]:
            source = "source.subtitle"
    return register_outputs(
        base_dir,
        Output(
            "recording.transcript",
            "transcript",
            {"format": extension, "content": content},
            producer="recipe:transcription",
            inputs=((source, "*"),),
        ),
    )[0]


def _commit_transcript(
    base_dir: str,
    folder: str,
    transcription_path: str,
    *,
    write: Callable[[], None] | None = None,
    reused: bool,
) -> TranscriptResult:
    if write is not None:
        write()
    artifact = _record_transcript(base_dir, transcription_path)
    if base_dir == folder:
        clear_saved_chunks(base_dir)
    return TranscriptResult(transcription_path, artifact=artifact, reused=reused)


def _transcribe_recording(
    task_id: str,
    media_path: str,
    input_path: str,
    *,
    clerk_user_id: str,
    subtitle_path: str | None,
    selection: TranscriptionSelection | None,
) -> TranscriptResult:
    base_dir = os.path.dirname(media_path)
    source_sha = file_sha256(input_path)
    input_sha = input_sha256(source=source_sha)
    folder = note_folder(base_dir)

    def should_stop() -> bool:
        return task_manager.should_stop(task_id) or _task_deleted(task_id)

    # One executor at a time pays for this note's transcription.
    with paid_stage_lock("recording.transcript", folder, should_stop=should_stop):
        _record_duration(base_dir, media_path)
        stored = _stored_transcription(media_path, input_sha, task_id)
        if stored:
            logger.info(f"[CHECKPOINT] Transcription {stored} already exists, skipping")
            return _commit_transcript(base_dir, folder, stored, reused=True)
        if subtitle_path is not None:
            content = read_subtitle_file(subtitle_path)
            transcription_path = os.path.join(base_dir, TRANSCRIPTION_TXT)
            result = _commit_transcript(
                base_dir,
                folder,
                transcription_path,
                write=lambda: _write_transcription(base_dir, TRANSCRIPTION_TXT, content, input_sha, task_id),
                reused=False,
            )
            logger.info(f"[TASK {task_id}] Subtitle file stored as transcription")
            return result
        audio_path = _stored_audio(media_path, source_sha)
        if not audio_path:
            raise RuntimeError(
                f"Audio for {media_path} is missing; the CPU stage must prepare it. task={task_id}"
            )
        if task_manager.get_task(task_id, strict=True) is None:
            raise asyncio.CancelledError
        audio_sha = source_sha if audio_path == media_path else file_sha256(audio_path)
        replaces = _committed_transcript_hash(folder) if base_dir != folder else ""
        transcript = transcribe_audio(
            audio_path,
            clerk_user_id,
            attribution=CallAttribution("recording_parse", task_id=task_id),
            saved=SavedChunks(folder, audio_sha, replaces=replaces),
            should_stop=should_stop,
            selection=selection,
        )
        transcription_path = os.path.join(base_dir, TRANSCRIPTION_VTT)
        result = _commit_transcript(
            base_dir,
            folder,
            transcription_path,
            write=lambda: _write_transcription(
                base_dir,
                TRANSCRIPTION_VTT,
                transcript.vtt,
                input_sha,
                task_id,
                coarse_seconds=transcript.coarse_seconds,
            ),
            reused=False,
        )
        logger.info(f"[TASK {task_id}] Audio transcription completed and stored")
        return result


def _committed_transcript_hash(folder: str) -> str:
    meta = UniversalFileHandler.read_stored(os.path.join(folder, TRANSCRIPTION_META))
    return hashlib.sha256(meta.encode("utf-8")).hexdigest() if meta is not None else ""


def _write_transcription(
    base_dir: str,
    filename: str,
    content: str,
    input_sha: str,
    task_id: str | None = None,
    *,
    coarse_seconds: int | None = None,
) -> None:
    body_path = os.path.join(base_dir, filename)
    meta_path = os.path.join(base_dir, TRANSCRIPTION_META)
    if filename == TRANSCRIPTION_TXT:
        if not UniversalFileHandler.remove(os.path.join(base_dir, TRANSCRIPTION_VTT), strict=True):
            raise StorageWriteError(f"Could not remove {TRANSCRIPTION_VTT}; try again later")
    # A stepwise commit invalidates any remaining chunk copies even when the text is identical.
    meta: dict[str, Any] = {"input_sha256": input_sha, "file": filename, "run": uuid4().hex, "task_id": task_id}
    if coarse_seconds is not None:
        meta["coarse_seconds"] = coarse_seconds
    UniversalFileHandler.write_checkpoints(UniversalFileHandler.checkpoint_pair(body_path, content, meta_path, meta))
    if filename == TRANSCRIPTION_VTT:
        # A stale .txt does not shadow .vtt, and failed cleanup must not lose the paid transcript.
        UniversalFileHandler.remove(os.path.join(base_dir, TRANSCRIPTION_TXT))


def has_reusable_transcription(task_folder: str, media_path: str, task_id: str) -> bool:
    """Whether a retry can reuse the committed transcript without calling speech-to-text."""
    try:
        input_sha = input_sha256(source=file_sha256(media_path))
    except Exception:
        return _has_complete_transcript(task_folder, task_id)
    return _stored_transcription(media_path, input_sha, task_id) is not None


def _has_complete_transcript(task_folder: str, task_id: str) -> bool:
    meta_path = os.path.join(task_folder, TRANSCRIPTION_META)
    for name in (TRANSCRIPTION_VTT, TRANSCRIPTION_TXT):
        path = os.path.join(task_folder, name)

        def accept(
            _body: str, meta: dict[str, Any], *, name: str = name, task_id: str = task_id
        ) -> bool | None:
            if meta.get("file") != name or not isinstance(meta.get("input_sha256"), str):
                return None
            if meta.get("task_id") != task_id:
                workspace = workspace_for_task_folder(task_folder)
                head = get_artifact_store().head(workspace, "recording.transcript", "transcript")
                report = head.validation_report if head else None
                if ((report or {}).get("acceptance") or {}).get("passed") is False:
                    return None
            return True

        if UniversalFileHandler.load_checkpoint_pair(path, meta_path, accept):
            return True
    return False


def _stored_transcription(media_path: str, input_sha: str, task_id: str) -> str | None:
    base_dir = os.path.dirname(media_path)
    meta_path = os.path.join(base_dir, TRANSCRIPTION_META)
    for name in (TRANSCRIPTION_VTT, TRANSCRIPTION_TXT):
        path = os.path.join(base_dir, name)

        def accept(_body: str, meta: dict[str, Any], *, name: str = name, path: str = path) -> str | None:
            if meta.get("input_sha256") != input_sha or meta.get("file") != name:
                return None
            # Only a new task can pay again for a transcript that failed acceptance.
            if meta.get("task_id") != task_id:
                workspace = workspace_for_task_folder(base_dir)
                head = get_artifact_store().head(workspace, "recording.transcript", "transcript")
                report = head.validation_report if head else None
                if ((report or {}).get("acceptance") or {}).get("passed") is False:
                    return None
            return path

        stored = UniversalFileHandler.load_checkpoint_pair(path, meta_path, accept)
        if stored:
            return stored
    return None


def _is_audio(media_path: str) -> bool:
    return os.path.splitext(media_path)[1].lower() in AUDIO_EXTENSIONS


def _mp3_path(media_path: str) -> str:
    return f"{os.path.splitext(media_path)[0]}.mp3"


def _mp3_marker(mp3_path: str) -> str:
    return f"{mp3_path}.input.json"


def _stored_audio(media_path: str, source_sha: str) -> str | None:
    """The audio STT reads: the recording itself when audio, or its current MP3 conversion."""
    if _is_audio(media_path):
        return media_path
    mp3_path = _mp3_path(media_path)
    marker_path = _mp3_marker(mp3_path)
    video_sha = input_sha256(video=source_sha)
    if stage_is_current(marker_path, video_sha) and UniversalFileHandler.ensure_file(mp3_path, strict=True):
        return mp3_path
    return None


def _extract_ffmpeg_error(stderr_text: str) -> str:
    """Return the human message for an audio conversion failure."""
    if "does not contain any stream" in (stderr_text or ""):
        return "The video has no audio track, so there is nothing to transcribe"
    return (
        "This recording's audio could not be converted. "
        "Choose a file that plays normally and upload it again."
    )


async def convert_to_mp3(task_id: str, file_path: str) -> str:
    """Convert a video file to mp3 audio using ffmpeg."""
    base, _ = os.path.splitext(file_path)
    mp3_path = f"{base}.mp3"
    parent = os.path.dirname(os.path.abspath(file_path))
    os.makedirs(parent, exist_ok=True)
    temp_mp3: str | None
    temp_fd, temp_mp3 = tempfile.mkstemp(prefix=MEDIA_STAGING_PREFIX, suffix=".mp3", dir=parent)
    os.close(temp_fd)
    stderr_file = tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", prefix=MEDIA_STAGING_PREFIX, suffix=".log", dir=parent, delete=False
    )
    stderr_path = stderr_file.name
    process = None

    try:
        cmd = [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-i",
            file_path,
            "-vn",
            "-acodec",
            "libmp3lame",
            "-y",
            temp_mp3,
        ]
        # ffmpeg stderr can exceed the pipe buffer and deadlock a PIPE reader.
        process = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=stderr_file)
        running_subprocesses[task_id] = process

        while process.poll() is None:
            await asyncio.sleep(0.1)

        running_subprocesses.pop(task_id, None)
        stderr_file.close()

        if process.returncode != 0:
            try:
                with open(stderr_path, encoding="utf-8", errors="replace") as stream:
                    stream.seek(0, os.SEEK_END)
                    size = stream.tell()
                    # Include any filename crossing the start of the retained tail.
                    overlap = max(len(os.fsencode(path)) for path in (file_path, temp_mp3))
                    stream.seek(max(0, size - MEDIA_DIAGNOSTIC_LIMIT - overlap))
                    tail = media_diagnostic_tail(stream.read(), file_path, temp_mp3)
            except OSError:
                tail = ""
            logger.error(
                "FFmpeg audio conversion failed",
                extra={
                    "event_domain": "media_processing",
                    "event_action": "convert_to_mp3",
                    "event_outcome": "failure",
                    "fields": {
                        "command": "ffmpeg",
                        "returncode": process.returncode,
                        "stderr": tail,
                    },
                },
            )
            raise RuntimeError(_extract_ffmpeg_error(tail))

        os.replace(temp_mp3, mp3_path)
        temp_mp3 = None
        logger.info(f"Converted {file_path} to {mp3_path}")
        return mp3_path

    except asyncio.CancelledError:
        if process and process.poll() is None:
            process.terminate()
        logger.info(f"ffmpeg conversion for task {task_id} cancelled.")
        raise
    except Exception as exc:
        if process and process.poll() is None:
            process.terminate()
        if not isinstance(exc, RuntimeError):
            logger.error(f"ffmpeg conversion failed: {exc}", exc_info=True)
        raise
    finally:
        running_subprocesses.pop(task_id, None)
        if not stderr_file.closed:
            stderr_file.close()
        for path in (temp_mp3, stderr_path):
            if not path:
                continue
            try:
                os.remove(path)
            except FileNotFoundError:
                pass
