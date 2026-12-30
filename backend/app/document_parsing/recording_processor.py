"""
Recording processing background task.

Orchestrates the two independent recording pipelines — screenshots
(``screenshot_pipeline``) and transcript (``transcript_pipeline``) — selected by
the task's ``RecordingSpec.sources``. Each pipeline has a CPU stage (ffmpeg) and
an I/O stage (LLM / STT); this module runs the CPU stages, optionally stops
there for the two-stage Lambda deployment, then runs the I/O stages in parallel.
"""

import asyncio
import os
from collections.abc import Awaitable
from typing import Any

from app.core.errors import capture_error
from app.document_parsing.screenshot_failure import classify_screenshot_failure
from app.document_parsing.screenshot_pipeline import ScreenshotResult, describe_screenshots, extract_screenshots
from app.document_parsing.task_service import TaskStatus, task_manager
from app.document_parsing.task_specs import RecordingSpec
from app.document_parsing.transcript_pipeline import (
    TranscriptResult,
    TranscriptSpec,
    prepare_transcript,
    transcribe,
)
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError

logger = get_logger(__name__)


async def process_recording_task(
    task_id: str,
    file_path: str,
    model: str,
    original_filename: str,
    *,
    spec: RecordingSpec,
    subtitle_file_path: str | None = None,
    username: str | None = None,
    provider: str = "",
    defer_completion: bool = False,
    stop_after_cpu: bool = False,
):
    """Background task for processing recording.

    Progress distribution:
    - 0-5%: Initialization
    - 5-40%: Frame extraction + MP3 conversion   ← "CPU phase"
    - 40-85%: Frame descriptions + STT transcription, in parallel  ← "IO phase"
    - 85-95%: Finalization
    - 95-100%: Complete

    Every selected pipeline runs to its end even when the other fails, so the
    failing run keeps the other pipeline's stored output for the retry.

    Args:
        defer_completion: If True, do not set COMPLETED status (caller will handle it after S3 upload).
        stop_after_cpu: If True, return early after the CPU phase. Used by the two-stage Lambda
            pipeline where a lightweight I/O Lambda re-enters this function and resumes from the
            stored frames and MP3 to run the LLM and transcription work.
    """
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

        screenshot_enabled = spec.screenshot_enabled
        transcript_spec = TranscriptSpec(subtitle_path=subtitle_file_path)
        frame_dir = os.path.join(os.path.dirname(file_path), "frames")
        screenshot_failure = None

        # ---- CPU phase ----
        if screenshot_enabled:
            task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=5, current_step="extracting_frames")
            try:
                await asyncio.to_thread(extract_screenshots, file_path, frame_dir, spec.screenshot)
            except (StorageReadError, StorageWriteError):
                raise
            except Exception as exc:
                if not spec.transcript_enabled:
                    raise
                logger.warning(f"[TASK {task_id}] Frame extraction failed, continuing with the transcript: {exc}")
                screenshot_failure = classify_screenshot_failure(exc)
                screenshot_enabled = False
        if spec.transcript_enabled:
            await prepare_transcript(task_id, file_path, transcript_spec)

        if stop_after_cpu:
            logger.info(f"[TASK {task_id}] CPU phase (recording) complete, handing over to the I/O phase")
            task_manager.update_task_status(
                task_id, TaskStatus.PROCESSING, progress=40, current_step="cpu_done_awaiting_io"
            )
            return

        # ---- IO phase ----
        current_step = "transcribing_and_analyzing"
        if screenshot_enabled and not spec.transcript_enabled:
            current_step = "analyzing_frames"
        elif spec.transcript_enabled and not screenshot_enabled:
            current_step = "transcribing"
        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=40, current_step=current_step)

        jobs: dict[str, Awaitable[Any]] = {}
        if screenshot_enabled:
            jobs["screenshots"] = asyncio.to_thread(
                describe_screenshots,
                frame_dir,
                spec.screenshot,
                model=model,
                provider=provider,
                task_id=task_id,
                clerk_user_id=clerk_user_id,
                task_mgr=task_manager,
                username=username,
                progress_start=40,
                progress_end=85,
                should_cancel=lambda: task_manager.should_stop(task_id),
            )
        if spec.transcript_enabled:
            jobs["transcript"] = transcribe(
                task_id,
                file_path,
                transcript_spec,
                clerk_user_id=clerk_user_id,
                selection=spec.transcription,
            )

        results = await asyncio.gather(*jobs.values(), return_exceptions=True)
        outcomes = dict(zip(jobs, results, strict=True))
        screenshot_outcome = outcomes.get("screenshots")
        transcript_outcome = outcomes.get("transcript")
        screenshots = screenshot_outcome if isinstance(screenshot_outcome, ScreenshotResult) else ScreenshotResult()

        failures = [(name, outcome) for name, outcome in outcomes.items() if isinstance(outcome, BaseException)]
        for _, outcome in failures:
            # A pipeline stops this way only when the run was cancelled or replaced.
            if isinstance(outcome, asyncio.CancelledError):
                raise outcome
        if len(failures) == 1:
            raise failures[0][1]
        if failures:
            texts = [str(outcome).strip() or type(outcome).__name__ for _, outcome in failures]
            if len(set(texts)) == 1:
                raise RuntimeError(texts[0])
            raise RuntimeError("; ".join(f"{name} failed: {text}" for (name, _), text in zip(failures, texts, strict=True)))

        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=95, current_step="finalizing")
        logger.info(f"[TASK {task_id}] Recording pipelines completed")

        result: dict[str, object] = {
            "message": "Recording file parsed successfully",
            "model": model,
            "file": original_filename,
            "original_filename": original_filename,
            "status": "success",
            "transcription_path": (
                transcript_outcome.transcription_path if isinstance(transcript_outcome, TranscriptResult) else None
            ),
            "total_tokens": screenshots.total_tokens,
            # Stored results are merged key by key, so retries must also clear earlier failures and warnings.
            "failed_images": screenshots.failed_images,
            "screenshot_failure": screenshot_failure.model_dump() if screenshot_failure else None,
            "warnings": screenshots.warnings,
        }
        if screenshots.frame_dir:
            result["frame_dir"] = screenshots.frame_dir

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
