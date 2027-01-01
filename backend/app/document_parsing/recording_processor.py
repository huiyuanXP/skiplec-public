"""Run the selected recording recipes and report their combined task status."""

import asyncio
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from functools import partial
from typing import Any

from app.core.errors import capture_error
from app.document_parsing.image_descriptions import image_options, image_progress
from app.document_parsing.recording_recipes import (
    RecordingInputs,
    run_screenshots,
    run_transcript,
    transcript_options,
)
from app.document_parsing.screenshot_failure import classify_screenshot_failure
from app.document_parsing.task_service import TaskStatus, task_manager
from app.document_parsing.task_specs import RecordingSpec
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError

logger = get_logger(__name__)


def _finish_sources(jobs: dict[str, Callable[[], Any]]) -> dict[str, Any]:
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = {name: pool.submit(copy_context().run, job) for name, job in jobs.items()}

    failures = [(name, exc) for name, job in futures.items() if (exc := job.exception()) is not None]
    for _, exc in failures:
        if isinstance(exc, asyncio.CancelledError):
            raise exc
    if len(failures) == 1:
        raise failures[0][1]
    if failures:
        texts = [str(exc).strip() or type(exc).__name__ for _, exc in failures]
        if len(set(texts)) == 1:
            raise RuntimeError(texts[0])
        raise RuntimeError(
            "; ".join(f"{name} failed: {text}" for (name, _), text in zip(failures, texts, strict=True))
        )
    return {name: job.result() for name, job in futures.items()}


def process_recording_task(
    task_id: str,
    file_path: str,
    model: str,
    original_filename: str,
    *,
    spec: RecordingSpec,
    subtitle_file_path: str | None = None,
    provider: str = "",
    defer_completion: bool = False,
    stop_after_cpu: bool = False,
) -> None:
    """Prepare media locally, then finish both sources independently so a retry can reuse either result."""
    try:
        # A redelivered message would pay for the failed images again; only the user retries those.
        task = task_manager.get_task(task_id, strict=True)
        if task is None:
            raise ValueError(f"Task not found: {task_id}")
        if task.status == TaskStatus.COMPLETED:
            logger.info(f"[TASK {task_id}] Recording already completed, nothing to process")
            return
        clerk_user_id = task.clerk_user_id

        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=5, current_step="initializing")
        logger.info(
            f"[TASK {task_id}] Processing recording: {original_filename} | Model: {model} | Provider: {provider}"
        )

        jobs: dict[str, Callable[[], Any]] = {}
        inputs = RecordingInputs(file_path, spec, subtitle_path=subtitle_file_path)
        screenshot_failure = None

        def should_stop() -> bool:
            return task_manager.should_stop(task_id)

        def report_progress(percent: int) -> None:
            task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=percent)

        if spec.screenshot_enabled:
            task_manager.update_task_status(
                task_id, TaskStatus.PROCESSING, progress=5, current_step="extracting_frames"
            )
            vision = image_options(
                clerk_user_id=clerk_user_id,
                task_id=task_id,
                model=model,
                provider=provider,
                should_stop=should_stop,
                on_progress=image_progress(40, 85, report_progress),
            )
            try:
                frames = run_screenshots(inputs, vision, until="extract")
            except (StorageReadError, StorageWriteError):
                raise
            except Exception as exc:
                if not spec.transcript_enabled:
                    raise
                logger.warning(f"[TASK {task_id}] Frame extraction failed, continuing with the transcript: {exc}")
                screenshot_failure = classify_screenshot_failure(exc)
            else:
                jobs["screenshots"] = partial(run_screenshots, inputs, vision, given={"extract": frames})
        if spec.transcript_enabled:
            speech = transcript_options(clerk_user_id=clerk_user_id, task_id=task_id, should_stop=should_stop)
            audio = run_transcript(inputs, speech, until="extract_audio")
            jobs["transcript"] = partial(run_transcript, inputs, speech, given={"extract_audio": audio})

        if stop_after_cpu:
            logger.info(f"[TASK {task_id}] CPU phase (recording) complete, handing over to the I/O phase")
            task_manager.update_task_status(
                task_id, TaskStatus.PROCESSING, progress=40, current_step="cpu_done_awaiting_io"
            )
            return

        current_step = "transcribing_and_analyzing"
        if "transcript" not in jobs:
            current_step = "analyzing_frames"
        elif "screenshots" not in jobs:
            current_step = "transcribing"
        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=40, current_step=current_step)

        outcomes = _finish_sources(jobs)
        screenshots = outcomes.get("screenshots")
        transcript = outcomes.get("transcript")

        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=95, current_step="finalizing")
        logger.info(f"[TASK {task_id}] Recording pipelines completed")

        result: dict[str, object] = {
            "message": "Recording file parsed successfully",
            "model": model,
            "file": original_filename,
            "original_filename": original_filename,
            "status": "success",
            "transcription_path": transcript.transcription_path if transcript else None,
            "total_tokens": screenshots.total_tokens if screenshots else 0,
            # Stored results are merged key by key, so retries must also clear earlier failures and warnings.
            "failed_images": screenshots.failed_images if screenshots else [],
            "screenshot_failure": screenshot_failure.model_dump() if screenshot_failure else None,
            "warnings": screenshots.warnings if screenshots else [],
        }
        if screenshots and screenshots.folder:
            result["frame_dir"] = screenshots.folder

        if defer_completion:
            # Store result but keep PROCESSING status; caller will set COMPLETED after S3 upload
            task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=99, result=result)
            logger.info(f"[TASK {task_id}] Recording processing done, deferring COMPLETED status for S3 upload")
        else:
            task_manager.update_task_status(task_id, TaskStatus.COMPLETED, progress=100, result=result)

    except asyncio.CancelledError:
        task_manager.update_task_status(task_id, TaskStatus.CANCELLED)
    except Exception as e:
        logger.error(f"Recording task {task_id} failed: {e}", exc_info=True)
        capture_error(e, context="recording-processor")
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=str(e))
