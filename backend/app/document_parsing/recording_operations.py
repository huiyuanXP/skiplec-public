"""Recording steps share the upload pipeline's frame and transcript checkpoints."""

import os
from typing import Any

from pydantic import Field

from app.document_parsing import transcript_pipeline
from app.document_parsing.helpers import VIDEO_EXTENSIONS, check_negative_balance, frame_splitter
from app.document_parsing.image_descriptions import Selection, image_options, image_progress
from app.document_parsing.recording_recipes import (
    RecordingInputs,
    run_screenshots,
    run_transcript,
    transcript_options,
)
from app.document_parsing.source_jobs import (
    SourceFile,
    SourceInput,
    SourceJob,
    Sources,
    check_paid_vision,
    source_job,
    step_result,
)
from app.document_parsing.task_specs import ScreenshotSpec, SimilaritySpec, TranscriptSpec
from app.gateway.endpoints import resolve_stt_endpoint
from app.gateway.errors import GatewayError
from app.kernel import operations as ops
from app.kernel.artifact_legacy import retire_artifact_head
from app.kernel.artifacts import Artifact, get_artifact_store, stale_artifacts, workspace_for_task_folder
from app.kernel.recipe_runner import RunOptions
from app.shared.path_helper import UniversalFileHandler
from app.shared.stage_inputs import file_sha256
from app.transcription.settings_service import TranscriptionSelection
from app.transcription.stt_service import current_transcription_selection


class ExtractFrames(SourceInput):
    interval_seconds: int = Field(default=ScreenshotSpec().frame_interval_seconds, ge=1, strict=True)


class DedupFrames(SimilaritySpec, SourceInput):
    pass


class DescribeFrames(SourceInput):
    model: str = Field(min_length=1, pattern=r"\S")
    provider: str = ""


def _media(sources: Sources, *, video: bool = False) -> SourceFile:
    files = sources.files("media")
    if not files:
        raise ops.conflict("Upload a recording first")
    if video and os.path.splitext(files[0].path)[1].lower() not in VIDEO_EXTENSIONS:
        raise ops.conflict("Upload a video recording first to extract frames")
    return files[0]


def _registered(artifact: Artifact | None, kind: str) -> Artifact:
    if artifact is None:
        raise RuntimeError(f"Could not register {kind}. Retry this step.")
    return artifact


def _check_video(request: SourceInput, call: ops.OperationCall) -> None:
    _media(Sources.from_call(call), video=True)


@source_job(
    "recording.extract_frames",
    description=(
        "Sample video frames for a task_id from source.list. Changing interval_seconds replaces the existing "
        "frame images. Poll job.get for recording.frames/all, then run recording.dedup_frames."
    ),
    input=ExtractFrames,
    family="frames",
    check=_check_video,
)
def extract_frames(job: SourceJob) -> dict:
    video = _media(job.sources, video=True)
    folder = job.sources.folder
    job.progress("extracting_frames", 5)
    params = ScreenshotSpec(frame_interval_seconds=job.params["interval_seconds"])
    _, reused = run_screenshots(
        RecordingInputs(video.path, params, strict=True),
        RunOptions(task_id=job.task.id, clerk_user_id=job.sources.user_id, should_stop=job.should_stop),
        until="extract",
    )
    head = get_artifact_store().head(video.artifact.workspace, "recording.frames", "all")
    if not reused:
        # Two intervals can produce the same list of names for a short clip.
        retire_artifact_head(folder, "recording.frames", "selected", producer="recipe:recording")
    return step_result([_registered(head, "recording.frames/all")], reused)


def _frames(sources: Sources, key: str) -> tuple[str, list[str]]:
    video = _media(sources, video=True)
    store = get_artifact_store()
    head = store.head(video.artifact.workspace, "recording.frames", key)
    step = "extract_frames" if key == "all" else "dedup_frames"
    message = f"Run recording.{step} first for the current recording"
    if not head or (head.kind, key) in stale_artifacts(sources.folder, "recording.frames"):
        raise ops.conflict(message)
    lineage = head.input_lineage
    inputs = lineage.get("inputs", []) if isinstance(lineage, dict) else lineage or []
    if not any(ref.get("kind") == "source.recording" and ref.get("key") == video.artifact.key for ref in inputs):
        raise ops.conflict(message)
    payload = store.read_json(head, migrate=False)
    if not payload or not payload["frames"]:
        raise ops.conflict(message)
    directory = os.path.join(sources.folder, "frames")
    names = {os.path.basename(path) for path in UniversalFileHandler.list_files(directory, strict=True)}
    if not names.issuperset(payload["frames"]):
        raise ops.conflict("Run recording.extract_frames first to restore the missing frames")
    return video.path, payload["frames"]


def _check_all(request: SourceInput, call: ops.OperationCall) -> None:
    _frames(Sources.from_call(call), "all")


@source_job(
    "recording.dedup_frames",
    description=(
        "Select distinct frames after recording.extract_frames. Poll job.get for recording.frames/selected "
        "and the selected recording.frame artifacts, then run recording.describe_frames."
    ),
    input=DedupFrames,
    family="frames",
    check=_check_all,
)
def select_frames(job: SourceJob) -> dict:
    media, paths = _frames(job.sources, "all")
    job.progress("deduplicating_frames", 5)
    folder = job.sources.folder
    store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)
    previous = store.head(workspace, "recording.frames", "selected")
    params = ScreenshotSpec(similarity_threshold=job.params["similarity_threshold"])
    selected = run_screenshots(
        RecordingInputs(media, params, strict=True),
        RunOptions(task_id=job.task.id, clerk_user_id=job.sources.user_id, should_stop=job.should_stop),
        given={"extract": (paths, True)},
        until="select",
    )
    names = selected.names
    head = _registered(selected.artifact, "recording.frames/selected")
    frames = {frame.key: frame for frame in store.list_heads(head.workspace, kind="recording.frame")}
    retired = frames.keys() - set(names)
    for key in sorted(retired):
        retire_artifact_head(folder, "recording.frame", key, producer="recipe:recording")
    reused = previous is not None and previous.id == head.id and not retired
    return step_result([head, *(frames[name] for name in names)], reused, warnings=selected.warnings)


def _check_selected(request: DescribeFrames, call: ops.OperationCall) -> None:
    _frames(Sources.from_call(call), "selected")
    request.provider = check_paid_vision(call, request.model, request.provider, "lecture_parsing")


@source_job(
    "recording.describe_frames",
    description=(
        "Describe selected images after recording.dedup_frames. Poll job.get for recording.page_analysis "
        "and failed_images. Retry to describe missing images while keeping completed descriptions."
    ),
    input=DescribeFrames,
    family="frames",
    check=_check_selected,
)
def describe_frames(job: SourceJob) -> dict:
    media, names = _frames(job.sources, "selected")
    job.progress("analyzing_frames", 5)
    inputs = RecordingInputs(media, ScreenshotSpec(), strict=True)
    options = image_options(
        model=job.params["model"],
        provider=job.params["provider"],
        task_id=job.task.id,
        clerk_user_id=job.sources.user_id,
        should_stop=job.should_stop,
        on_progress=image_progress(5, 95, lambda percent: job.progress("analyzing_frames", percent)),
    )
    result = run_screenshots(inputs, options, given={"select": Selection(inputs.frame_dir, frame_splitter, names)})
    return step_result(
        [_registered(result.artifact, "recording.page_analysis")],
        result.reused,
        result.total_tokens,
        failed_images=result.failed_images,
        warnings=result.warnings,
    )


def _speech_options(job: SourceJob) -> RunOptions:
    return transcript_options(clerk_user_id=job.sources.user_id, task_id=job.task.id, should_stop=job.should_stop)


def _check_media(request: SourceInput, call: ops.OperationCall) -> None:
    _media(Sources.from_call(call))


@source_job(
    "recording.extract_audio",
    description=(
        "Prepare audio for a recording task_id from source.list. Poll job.get for recording.audio, "
        "then run recording.transcribe. Audio recordings can go directly to transcription."
    ),
    input=SourceInput,
    family="transcript",
    check=_check_media,
)
def extract_audio(job: SourceJob) -> dict:
    media = _media(job.sources)
    job.progress("extracting_audio", 5)
    inputs = RecordingInputs(media.path, TranscriptSpec(), strict=True)
    path, reused = run_transcript(inputs, _speech_options(job), until="extract_audio")
    head = get_artifact_store().head(media.artifact.workspace, "recording.audio", os.path.basename(path))
    return step_result([_registered(head, "recording.audio")], reused)


def _prepared_recording(sources: Sources) -> str:
    media = _media(sources)
    if transcript_pipeline._is_audio(media.path):
        return media.path
    sha = (media.artifact.content_ref or {}).get("sha256") or file_sha256(media.path)
    audio = transcript_pipeline._stored_audio(media.path, sha)
    if audio:
        head = get_artifact_store().head(media.artifact.workspace, "recording.audio", os.path.basename(audio))
        if head and (head.kind, head.key) not in stale_artifacts(sources.folder, "recording.audio"):
            return media.path
    raise ops.conflict("Run recording.extract_audio first for the current recording")


def _check_transcription(request: SourceInput, call: ops.OperationCall) -> dict[str, Any] | None:
    _prepared_recording(Sources.from_call(call))
    user_id = call.caller.user.clerk_user_id
    check_negative_balance(user_id)
    try:
        resolve_stt_endpoint(user_id)
    except GatewayError as exc:
        raise ops.OperationError(exc.code, exc.status_code, exc.message) from exc
    selection = current_transcription_selection(user_id)
    return {"transcription": selection.to_dict() if selection is not None else None}


def _transcript_step(job: SourceJob, inputs: RecordingInputs) -> dict:
    result = run_transcript(inputs, _speech_options(job), given={"extract_audio": None})
    return step_result([_registered(result.artifact, "recording.transcript")], result.reused)


@source_job(
    "recording.transcribe",
    description=(
        "Transcribe an audio recording or a video prepared by recording.extract_audio. Reuses the current "
        "transcript and saved speech-to-text chunks. Poll job.get for recording.transcript."
    ),
    input=SourceInput,
    family="transcript",
    check=_check_transcription,
)
def transcribe(job: SourceJob) -> dict:
    media = _prepared_recording(job.sources)
    job.progress("transcribing", 5)
    selection = TranscriptionSelection.from_dict(job.params.get("transcription"))
    inputs = RecordingInputs(media, TranscriptSpec(transcription=selection), strict=True)
    return _transcript_step(job, inputs)


def _subtitle(sources: Sources) -> str:
    files = sources.files("subtitle")
    if not files:
        raise ops.conflict("Upload a subtitle file first")
    return files[0].path


def _check_subtitle(request: SourceInput, call: ops.OperationCall) -> None:
    _subtitle(Sources.from_call(call))


@source_job(
    "recording.import_subtitles",
    description=(
        "Use the uploaded subtitle file as the transcript for a task_id from source.list. "
        "Poll job.get for recording.transcript, then run note.build_source_index."
    ),
    input=SourceInput,
    family="transcript",
    check=_check_subtitle,
)
def import_subtitles(job: SourceJob) -> dict:
    subtitle = _subtitle(job.sources)
    job.progress("importing_subtitles", 5)
    # Subtitles supply both the destination folder and the text, even for notes with no media.
    inputs = RecordingInputs(subtitle, TranscriptSpec(), subtitle_path=subtitle, strict=True)
    return _transcript_step(job, inputs)
