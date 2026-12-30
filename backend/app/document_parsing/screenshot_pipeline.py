"""Screenshot pipeline: sample frames from a recording, drop repeats, describe the rest.

Two stages with the same split the two-stage Lambda deployment uses:

- ``extract_screenshots`` is the CPU stage (ffmpeg). It reuses stored frames only
  when their completion marker names the same video content and sampling interval,
  and registers the all-frames list.
- ``describe_screenshots`` is the I/O stage: perceptual-hash dedup against the
  last kept frame registers the selected list and frame heads, then the vision
  model describes only the kept frames.
"""

import os
from collections.abc import Callable
from dataclasses import dataclass, field

from app.document_parsing.helpers import VIDEO_EXTENSIONS, frame_splitter
from app.document_parsing.sidenote_handler import (
    _task_folder_for_image_folder,
    dedup_frames,
    generate_picture_descriptions_for_folder,
)
from app.document_parsing.task_service import TaskManager
from app.kernel.artifact_legacy import record_frame_lists, record_recording_duration
from app.kernel.artifacts import Artifact, best_effort_record
from app.media_processing.frame_extractor import staged_frames
from app.media_processing.image_comparator import DEFAULT_SIMILARITY_THRESHOLD
from app.shared.logger import get_logger
from app.shared.path_helper import StorageWriteError, UniversalFileHandler
from app.shared.stage_inputs import (
    clear_stage_marker,
    file_sha256,
    input_sha256,
    mark_stage_current,
    stage_is_current,
)

logger = get_logger(__name__)

DEFAULT_FRAME_INTERVAL_SECONDS = 30
FRAMES_MARKER = "frames.input.json"


@dataclass(frozen=True)
class ScreenshotSpec:
    """The screenshot pipeline's parameters; the only place their defaults are defined."""

    frame_interval_seconds: int = DEFAULT_FRAME_INTERVAL_SECONDS
    similarity_threshold: int = DEFAULT_SIMILARITY_THRESHOLD

    def __post_init__(self) -> None:
        if self.frame_interval_seconds < 1:
            raise ValueError("frame_interval_seconds must be at least 1")
        if self.similarity_threshold < 0:
            raise ValueError("similarity_threshold must not be negative")


@dataclass
class ScreenshotResult:
    frame_dir: str | None = None  # set when frames were available to describe
    total_tokens: int = 0
    failed_images: list[dict[str, str]] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def extract_screenshots(
    video_path: str,
    frame_dir: str,
    spec: ScreenshotSpec,
    *,
    strict_record: bool = False,
) -> tuple[list[str], bool]:
    """CPU stage: leave ``frame_dir`` holding the sampled frames, stored for later stages.

    Frames are reused only for the same video content and sampling interval. Audio-only
    inputs have no frames to sample and are left untouched. Extraction finishes before the
    marker, earlier frames or descriptions are touched; raises when ffmpeg fails or a frame
    cannot be stored. Returns the frame paths and whether stored frames were reused. The
    all-frames list is registered best-effort, or raises when ``strict_record`` is set.
    """
    if os.path.splitext(video_path)[1].lower() not in VIDEO_EXTENSIONS:
        logger.info(f"Skipping screenshots: {video_path} is not a video")
        return [], False

    marker_path = os.path.join(frame_dir, FRAMES_MARKER)
    input_sha = input_sha256(
        video=file_sha256(video_path), interval_seconds=spec.frame_interval_seconds
    )
    frames: list[str] = []
    reused = False
    if stage_is_current(marker_path, input_sha):
        existing_frames = UniversalFileHandler.list_files(frame_dir, "frame_*.jpg", strict=True)
        if existing_frames and all(
            UniversalFileHandler.ensure_file(path, strict=True) for path in existing_frames
        ):
            logger.info(f"[CHECKPOINT] Restored {len(existing_frames)} frames, skipping extraction")
            frames = sorted(existing_frames)
            reused = True
    if not reused:
        frames = _publish_frames(video_path, frame_dir, marker_path, input_sha, spec.frame_interval_seconds)

    task_folder = _task_folder_for_image_folder(frame_dir)
    best_effort_record(
        "source.recording", lambda: record_recording_duration(task_folder, video_path), task_folder=task_folder
    )

    def record() -> tuple[Artifact | None, Artifact | None]:
        return record_frame_lists(task_folder, all_frames=frames)

    if strict_record:
        record()
    else:
        best_effort_record("recording.frames", record, task_folder=task_folder)
    return frames, reused


def _publish_frames(
    video_path: str,
    frame_dir: str,
    marker_path: str,
    input_sha: str,
    interval_seconds: int,
) -> list[str]:
    with staged_frames(video_path, frame_dir, interval_seconds) as staged:
        old_frames = UniversalFileHandler.list_files(frame_dir, "frame_*.jpg", strict=True)
        new_names = {os.path.basename(path) for path in staged}
        clear_stage_marker(marker_path)
        os.makedirs(frame_dir, exist_ok=True)
        placed: list[str] = []
        for staged_path in staged:
            frame_path = os.path.join(frame_dir, os.path.basename(staged_path))
            os.replace(staged_path, frame_path)
            placed.append(frame_path)
        for frame_path in placed:
            if not UniversalFileHandler.upload_file(frame_path):
                raise StorageWriteError(f"Could not save {os.path.basename(frame_path)}; try again later")
        for old_path in old_frames:
            if os.path.basename(old_path) not in new_names:
                if not UniversalFileHandler.remove(old_path, strict=True):
                    raise StorageWriteError(f"Could not remove {os.path.basename(old_path)}; try again later")
        mark_stage_current(marker_path, input_sha)
    return sorted(placed)


def describe_screenshots(
    frame_dir: str,
    spec: ScreenshotSpec,
    *,
    model: str,
    provider: str,
    task_id: str,
    clerk_user_id: str,
    task_mgr: TaskManager,
    username: str | None,
    progress_start: int,
    progress_end: int,
    should_cancel: Callable[[], bool] | None = None,
) -> ScreenshotResult:
    """I/O stage: dedup the frames in ``frame_dir`` and describe the kept ones."""
    if not UniversalFileHandler.has_any_files(frame_dir, strict=True):
        return ScreenshotResult()

    _selected, selected_files, warnings = dedup_frames(frame_dir, spec.similarity_threshold, task_id)
    _folder, tokens, failed_images, _artifact = generate_picture_descriptions_for_folder(
        image_folder=frame_dir,
        splitter=frame_splitter,
        model=model,
        provider=provider,
        task_id=task_id,
        clerk_user_id=clerk_user_id,
        task_mgr=task_mgr,
        username=username,
        selected_files=selected_files,
        progress_start=progress_start,
        progress_end=progress_end,
        should_cancel=should_cancel,
    )
    logger.info(f"[TASK {task_id}] Frame descriptions completed, total_tokens={tokens}")
    return ScreenshotResult(frame_dir=frame_dir, total_tokens=tokens, failed_images=failed_images, warnings=warnings)
