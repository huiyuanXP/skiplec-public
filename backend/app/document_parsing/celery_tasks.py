import asyncio
import mimetypes
import os
import shutil
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from functools import partial
from pathlib import Path
from typing import Any

from celery import chord, current_task, group, shared_task

from app.auth.dependencies import account_role_scope
from app.core.errors import capture_error
from app.document_parsing.execution import reconcile_workflow_after_prerequisite_change, start_run
from app.document_parsing.processors import (
    generate_note_task,
    process_recording_task,
    process_slides_task,
    wait_and_generate_note_task,
)
from app.document_parsing.task_config import get_subtask_routing, task_registry
from app.document_parsing.task_service import (
    TERMINAL_STATUSES,
    Task,
    TaskStatus,
    TaskStoreUnavailableError,
    TaskType,
    hold_run,
    is_superseded,
    task_manager,
)
from app.document_parsing.task_specs import RecordingSpec, SlidesSpec
from app.note_generation.chaptered.writer import GenerationCancelled
from app.notes.note_helpers import NOTE_EXTENSIONS, _is_auxiliary_note_file
from app.persistence.locking import held_lock
from app.persistence.outage import is_database_outage
from app.shared.logger import get_logger
from app.shared.path_helper import build_s3_prefix, get_data_dir
from app.shared.s3_service import S3Service
from app.shared.task_folders import MEDIA_STAGING_PREFIX
from app.shared.user_paths import resolve_user_task_folder
from app.transcription.chunks import CHUNK_RESULTS_DIR

logger = get_logger(__name__)

# A redelivered message waits this long for the live worker's run lock before it is skipped.
RUN_LOCK_WAIT_SECONDS = 60.0
STORE_RETRY_TOTAL_SECONDS = 60.0
STORE_RETRY_INITIAL_DELAY_SECONDS = 1.0
STORE_RETRY_MAX_DELAY_SECONDS = 20.0
_first_read_state: ContextVar[dict[str, Any] | None] = ContextVar("first_task_read_state", default=None)


def _should_finalize_after_deferred_processing(status: TaskStatus, progress: int) -> bool:
    """Guard COMPLETED transition for defer_completion workflows.

    In defer_completion mode, processor coroutines set status=PROCESSING and progress=99
    right before returning control to Celery. Final COMPLETED should only be written after
    that checkpoint to avoid races from stale/overlapping updates.
    """
    return status == TaskStatus.PROCESSING and progress >= 99


def run_async(coro):
    """Helper to run async functions in sync Celery worker."""
    loop = asyncio.new_event_loop()
    try:
        asyncio.set_event_loop(loop)
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class TaskCancelled(Exception):
    """The worker must stop: the task was cancelled, its record was deleted, or a retry superseded it."""


class UploadFailed(RuntimeError):
    """Some result files could not be stored; the local copy is the only complete one."""


class _DuplicateDelivery(Exception):
    """The same Celery message is still running under another worker."""


class _StoreRetry:
    """Short exponential backoff for a transient task-store outage within one message."""

    def __init__(self) -> None:
        self._deadline = time.monotonic() + STORE_RETRY_TOTAL_SECONDS
        self._attempt = 0

    def wait(self, label: str, error: BaseException) -> bool:
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            return False
        delay = min(
            STORE_RETRY_INITIAL_DELAY_SECONDS * (2**self._attempt),
            STORE_RETRY_MAX_DELAY_SECONDS,
            remaining,
        )
        self._attempt += 1
        logger.warning("%s hit a task store outage (%s); retrying in %.1fs", label, error, delay)
        time.sleep(delay)
        return True


def _get_task_or_cancel(task_id: str) -> Task:
    """Return the task, or stop the worker when it was cancelled, timed out or superseded.

    A task row that no longer exists means its folder was deleted, which is a
    cancellation too. Reads are strict so a store outage surfaces as an outage.
    The first read of a message absorbs a brief store outage before the message
    is acknowledged.
    """
    state = _first_read_state.get()
    retry = state["backoff"] if state is not None and not state["done"] else None
    while True:
        try:
            task = task_manager.get_task(task_id, strict=True)
            break
        except TaskStoreUnavailableError as exc:
            if retry is None or not retry.wait(f"First read of task {task_id}", exc):
                raise
    if state is not None:
        state["done"] = True
    if (
        task is None
        or task.status in (TaskStatus.CANCELLED, TaskStatus.TIMED_OUT)
        or is_superseded(task)
    ):
        raise TaskCancelled(task_id)
    return task


def _raise_if_cancelled(*task_ids: str) -> None:
    """Stop the worker at a stage boundary once any of the tasks was cancelled."""
    for task_id in task_ids:
        _get_task_or_cancel(task_id)


def _fail_unfinished(task_ids: list[str], error_message: str) -> None:
    """Mark every listed task that has not finished as FAILED."""
    for task_id in task_ids:
        task = task_manager.get_task(task_id, strict=True)
        if task and task.status not in TERMINAL_STATUSES:
            task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=error_message)


def _current_message_id() -> str | None:
    """The Celery message ID of the running task, or None for direct ``.run()`` calls."""
    request = getattr(current_task, "request", None)
    return getattr(request, "id", None)


def _reached(deadline: float) -> bool:
    return time.monotonic() >= deadline


@contextmanager
def _run_message_lock(message_id: str) -> Iterator[None]:
    """Hold this message's run lock, retrying a brief store outage while taking it."""
    name = f"task-run:{message_id}"
    retry = _StoreRetry()
    while True:
        wait_deadline = time.monotonic() + RUN_LOCK_WAIT_SECONDS
        acquired = False
        try:
            with held_lock(
                name,
                should_stop=partial(_reached, wait_deadline),
                reacquire=True,
            ):
                acquired = True
                yield
                return
        except asyncio.CancelledError:
            if acquired:
                raise
            raise _DuplicateDelivery() from None
        except Exception as exc:
            if acquired or not is_database_outage(exc):
                raise
            if not retry.wait(f"Taking the run lock for message {message_id}", exc):
                if isinstance(exc, TaskStoreUnavailableError):
                    raise
                raise TaskStoreUnavailableError(str(exc) or "Task store unavailable") from exc


def _run_guarded_body(
    task_ids: list[str],
    label: str,
    context: str,
    body: Callable[[], str],
    reconcile_task_id: str | None,
) -> str:
    state = _first_read_state.get()
    if state is not None:
        state["done"] = False
        state["backoff"] = _StoreRetry()
    with hold_run(task_ids, _current_message_id()):
        try:
            with account_role_scope():
                return body()
        except (TaskCancelled, GenerationCancelled):
            logger.info("%s stopped: the task was cancelled or superseded by a retry", label)
            return f"{label} cancelled"
        except TaskStoreUnavailableError:
            logger.error("%s stopped: task store unavailable", label, exc_info=True)
            raise
        except Exception as exc:
            logger.error("%s failed: %s", label, exc, exc_info=True)
            capture_error(exc, context=context)
            _fail_unfinished(task_ids, str(exc) or type(exc).__name__)
            if reconcile_task_id:
                try:
                    _maybe_trigger_note_generation(reconcile_task_id)
                except Exception:
                    logger.error("Workflow reconcile failed after %s failure", label, exc_info=True)
            return f"{label} failed"


def _run_guarded(
    task_ids: list[str],
    label: str,
    context: str,
    body: Callable[[], str],
    *,
    reconcile_task_id: str | None = None,
) -> str:
    """Run a worker body so that every exit leaves the tasks in a truthful state.

    The body holds the current Celery message as its run ID and as its run lock,
    so a retry that stores a new run ID rejects every write from this worker and
    a duplicate delivery waits for the live worker and skips its own copy.
    Cancellation, deletion, timeout and supersession stop quietly. Any other
    exception marks the unfinished tasks FAILED with the error message, and the
    note workflow is reconciled so a failed prerequisite fails the note task
    too.
    """
    message_id = _current_message_id()
    state: dict[str, Any] = {"done": False, "backoff": None}
    token = _first_read_state.set(state)
    try:
        if message_id is None:
            return _run_guarded_body(task_ids, label, context, body, reconcile_task_id)
        try:
            with _run_message_lock(message_id):
                return _run_guarded_body(task_ids, label, context, body, reconcile_task_id)
        except _DuplicateDelivery:
            logger.info("%s skipped: message %s is still running in another worker", label, message_id)
            return f"{label} skipped duplicate delivery"
    finally:
        _first_read_state.reset(token)


def _upload_dir_to_s3(s3: S3Service, local_dir: str, s3_prefix: str) -> list[str]:
    """Upload published task files to S3 and return the uploaded keys.

    Interrupted workers can leave partial media and diagnostic logs at any depth.

    ``note_parts`` stays out: note generation stores its own checkpoints, and a copy
    cached on this machine can be older than the stored one. ``transcript_chunks``
    stays out too: transcription stores and clears those chunk results itself, so
    uploading the shared work directory would race its cleanup or restore cleared files.
    The note itself stays out: every save already stored it, and this machine can still
    hold the copy from before a rename, which would come back as a second, older note.

    Raises UploadFailed when the directory is missing or any file is not stored,
    so callers never treat a partial upload as complete.
    """
    local_dir_path = Path(local_dir)
    if not local_dir_path.exists():
        raise UploadFailed(f"Work directory not found for upload: {local_dir}")

    prefix = s3_prefix.strip("/") + "/"
    uploaded: list[str] = []
    failed: list[str] = []
    chunk_parts = Path(CHUNK_RESULTS_DIR).parts
    for path in local_dir_path.rglob("*"):
        relative = path.relative_to(local_dir_path)
        if not path.is_file() or relative.parts[0] == "note_parts":
            continue
        if relative.parts[: len(chunk_parts)] == chunk_parts:
            continue
        if len(relative.parts) == 1 and path.suffix.lower() in NOTE_EXTENSIONS and not _is_auxiliary_note_file(path.name):
            continue
        if any(part.startswith(MEDIA_STAGING_PREFIX) for part in relative.parts):
            continue
        key = f"{prefix}{relative.as_posix()}"
        content_type, _ = mimetypes.guess_type(str(path))
        if s3.upload_file(str(path), key, content_type=content_type):
            uploaded.append(key)
        else:
            failed.append(key)

    if failed:
        logger.error("S3 upload failed for %d of %d files: %s", len(failed), len(failed) + len(uploaded), failed[:5])
        raise UploadFailed(
            f"Failed to upload {len(failed)} of {len(failed) + len(uploaded)} result files to storage. Please retry."
        )
    return uploaded


def _download_to_dir(
    s3: S3Service,
    s3_key: str,
    dest_dir: str,
    timeout: float = 60.0,
    base_delay: float = 2.0,
    on_retry: Callable[[int], None] | None = None,
) -> str:
    """Download an S3 object to dest_dir with size verification.

    After downloading, compares local file size against S3 Content-Length.
    Retries on mismatch (handles eventual-consistency lag after multipart uploads
    on S3-compatible providers).

    Uses a total timeout instead of a fixed retry count so that large files
    uploaded via chunked multipart get enough time to propagate.  Individual
    delay is capped at 16s to avoid one huge sleep.

    Args:
        on_retry: Optional callback invoked with the attempt number before
                  each retry sleep. Useful for pushing status updates.

    Returns local path or raises RuntimeError.
    """
    filename = Path(s3_key).name
    local_path = os.path.join(dest_dir, filename)
    os.makedirs(dest_dir, exist_ok=True)

    # Fetch expected size once before the retry loop to avoid extra head_object
    # calls per attempt and to get a consistent reference value.
    metadata = s3.get_object_metadata(s3_key)
    if metadata is None:
        logger.warning("Could not retrieve metadata for %s; skipping size verification", s3_key)
    expected_size = metadata.get("size", 0) if metadata else 0

    deadline = time.monotonic() + timeout
    attempt = 0

    while True:
        attempt += 1
        delay = min(base_delay * (2 ** (attempt - 1)), 16.0)

        if not s3.download_file(s3_key, local_path):
            if time.monotonic() + delay < deadline:
                logger.warning(
                    "Download failed for %s (attempt %s), retrying in %.1fs",
                    s3_key, attempt, delay,
                )
                if on_retry:
                    on_retry(attempt)
                time.sleep(delay)
                continue
            raise RuntimeError("File not ready in storage. Please retry.")

        local_size = os.path.getsize(local_path)

        if expected_size > 0 and local_size != expected_size:
            logger.warning(
                "Size mismatch for %s: local=%s expected=%s (attempt %s)",
                s3_key, local_size, expected_size, attempt,
            )
            if time.monotonic() + delay < deadline:
                os.remove(local_path)
                if on_retry:
                    on_retry(attempt)
                time.sleep(delay)
                continue
            raise RuntimeError("File not ready in storage. Please retry.")

        # Only reached when metadata was unavailable (expected_size == 0);
        # the size-mismatch branch above already catches empty files when
        # S3 Content-Length is known.
        if local_size == 0:
            logger.warning(
                "Downloaded file is empty: %s (attempt %s)",
                s3_key, attempt,
            )
            if time.monotonic() + delay < deadline:
                os.remove(local_path)
                if on_retry:
                    on_retry(attempt)
                time.sleep(delay)
                continue
            raise RuntimeError("File not ready in storage. Please retry.")

        logger.info("Downloaded %s (%s bytes, attempt %s)", s3_key, local_size, attempt)
        return local_path


def _get_persistent_work_dir(username: str, task_folder: str) -> str:
    """Create a persistent work directory that maps to S3 key structure.

    Uses data/users/{username}/tasks/{task_folder}/ so that
    UniversalFileHandler._get_s3_key_from_path() automatically
    resolves the correct S3 keys for checkpoint files.
    """
    work_dir = os.path.join(get_data_dir(), "users", username, "tasks", task_folder)
    os.makedirs(work_dir, exist_ok=True)
    return work_dir


def _cleanup_work_dir(work_dir: str) -> None:
    """Remove the persistent work directory after S3 upload succeeds."""
    try:
        shutil.rmtree(work_dir)
        logger.info(f"Cleaned up work directory: {work_dir}")
    except OSError as e:
        logger.warning(f"Failed to clean up work directory {work_dir}: {e}")


def _safe_cleanup_work_dir(task_id: str, work_dir: str) -> None:
    """Clean up work dir only if no sibling task still needs it.

    When slides + recording share a task_folder, the first task to finish
    must not delete the directory the second task is still writing to.
    """
    task = task_manager.get_task(task_id)
    if not task:
        _cleanup_work_dir(work_dir)
        return

    workflow = (task.result.get("workflow") if isinstance(task.result, dict) else None) or {}
    task_folder = workflow.get("task_folder") or getattr(task, "short_id", None)

    # Check if a sibling task is still running in the same work directory
    sibling_ids = [
        tid for tid in (workflow.get("slides_task_id"), workflow.get("recording_task_id"))
        if tid and tid != task_id
    ]
    for sid in sibling_ids:
        sibling = task_manager.get_task(sid)
        if sibling and sibling.status not in TERMINAL_STATUSES:
            logger.info(
                "Deferring work dir cleanup for %s: sibling %s still %s",
                task_id, sid, sibling.status,
            )
            return

    clerk_user_id = getattr(task, "clerk_user_id", None)
    if task_folder and clerk_user_id:
        incomplete_folder_tasks = task_manager.get_incomplete_tasks_by_folder(
            task_folder,
            clerk_user_id,
            exclude_task_id=task_id,
            task_types=[TaskType.SLIDES, TaskType.RECORDING],
        )
        if incomplete_folder_tasks:
            logger.info(
                "Deferring work dir cleanup for %s: folder %s still has active tasks %s",
                task_id,
                task_folder,
                [f"{related.id}:{related.status}" for related in incomplete_folder_tasks],
            )
            return

    _cleanup_work_dir(work_dir)


def _update_task_storage(task_id: str, s3: S3Service, s3_prefix: str) -> None:
    """Update task with storage metadata."""
    current = task_manager.get_task(task_id)
    if current:
        task_manager.update_task_status(
            task_id,
            current.status,
            result={"storage": {"bucket": s3.bucket_name, "prefix": f"{s3_prefix}/"}},
        )


def _maybe_trigger_note_generation(task_id: str) -> None:
    """Reconcile note workflow after a prerequisite task changes state."""
    reconcile_workflow_after_prerequisite_change(task_id)


def _finish_stage_task(task_id: str, s3: S3Service, s3_prefix: str, work_dir: str, *, kind: str) -> None:
    """Store a processed task's artifacts, mark it COMPLETED, then release the work dir.

    The processor has already recorded its outcome. A task it marked FAILED keeps the
    work dir (checkpoints) and uploads nothing. One completed by an earlier delivery only
    releases the work dir and continues the workflow. Otherwise the cancel check runs before
    any artifact is written, the upload must fully succeed, and only then is the task
    completed and the local copy removed.
    """
    current = _get_task_or_cancel(task_id)
    if current.status == TaskStatus.FAILED:
        logger.warning("Worker: %s task %s was marked FAILED by its processor; keeping work dir", kind, task_id)
        _maybe_trigger_note_generation(task_id)
        return

    # COMPLETED is written only after a full upload, so a redelivered message finds the results stored. An image
    # retry may have updated them since, and this machine's leftover copy must not replace those.
    if current.status == TaskStatus.COMPLETED:
        _safe_cleanup_work_dir(task_id, work_dir)
        _maybe_trigger_note_generation(task_id)
        return

    _upload_dir_to_s3(s3, work_dir, s3_prefix)
    _update_task_storage(task_id, s3, s3_prefix)

    # Now set COMPLETED after S3 upload is done
    current = _get_task_or_cancel(task_id)
    if _should_finalize_after_deferred_processing(current.status, current.progress):
        task_manager.update_task_status(task_id, TaskStatus.COMPLETED, progress=100, result=current.result)
        logger.info(f"Worker: {kind} task {task_id} S3 upload complete, status set to COMPLETED")
    else:
        logger.warning(
            "Worker: Skip COMPLETED for %s task %s; current status=%s progress=%s",
            kind.lower(),
            task_id,
            current.status,
            current.progress,
        )
    # Only clean up after successful S3 upload; defer if sibling task still needs the directory.
    # The note task downloads into this directory, so it starts after the release.
    _safe_cleanup_work_dir(task_id, work_dir)
    _maybe_trigger_note_generation(task_id)


@shared_task(name="process_slides")
def celery_process_slides_task(
    *,
    task_id: str,
    file_keys: list[str],
    model: str,
    original_filenames: list[str],
    username: str,
    task_folder: str,
    provider: str = "",
    slides_spec: dict | None = None,
    stop_after_cpu: bool = False,
):
    """Process slides files from S3, extract images, and upload results.

    Arguments are keyword-only so a signature change cannot silently misalign a queued message.

    Args:
        slides_spec: ``SlidesSpec.to_dict()``; omitted means the defaults.
        stop_after_cpu: If True, exit after the CPU phase (PDF -> PNG conversion).
            Used by the two-stage Lambda pipeline: CPU Lambda runs with stop_after_cpu=True,
            uploads intermediate PNGs to S3, then invokes the I/O Lambda which re-runs
            this function without the flag. The checkpoint system inside process_slides_task
            ensures the second run skips PDF conversion.
    """
    logger.info(
        f"Worker processing slides task: {task_id} (user={username}, folder={task_folder}, provider={provider})"
    )
    spec = SlidesSpec.from_dict(slides_spec)
    s3 = S3Service()
    s3_prefix = build_s3_prefix(username, task_folder)
    work_dir = _get_persistent_work_dir(username, task_folder)

    def _run() -> str:
        _raise_if_cancelled(task_id)
        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=2, current_step="downloading")

        def _on_slides_download_retry(attempt: int) -> None:
            task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=2, current_step="waiting_for_upload")

        for key in file_keys:
            _download_to_dir(s3, key, work_dir, on_retry=_on_slides_download_retry)
        _raise_if_cancelled(task_id)

        file_paths = [os.path.join(work_dir, Path(k).name) for k in file_keys]

        # Defer COMPLETED status until S3 upload is done (fixes timing issue)
        run_async(
            process_slides_task(
                task_id,
                file_paths,
                model,
                original_filenames,
                task_manager=task_manager,
                similarity_threshold=spec.similarity_threshold,
                username=username,
                provider=provider,
                defer_completion=True,
                stop_after_cpu=stop_after_cpu,
                base_dir=work_dir,
            )
        )

        _finish_stage_task(task_id, s3, s3_prefix, work_dir, kind="Slides")
        return f"Slides task {task_id} completed"

    return _run_guarded(
        [task_id], f"Slides task {task_id}", "slides-task", _run, reconcile_task_id=task_id
    )


@shared_task(name="process_recording")
def celery_process_recording_task(
    *,
    task_id: str,
    file_key: str,
    model: str,
    original_filename: str,
    subtitle_key: str | None,
    username: str,
    task_folder: str,
    provider: str = "",
    recording_spec: dict | None = None,
    stop_after_cpu: bool = False,
):
    """Process recording file from S3, extract frames, and upload results.

    Arguments are keyword-only so a signature change cannot silently misalign a queued message.

    Args:
        recording_spec: ``RecordingSpec.to_dict()``; omitted means the defaults.
        stop_after_cpu: If True, exit after the CPU phase (frame extraction + MP3 conversion).
            Used by the two-stage Lambda pipeline: CPU Lambda runs with stop_after_cpu=True,
            uploads frames and MP3 to S3, then invokes the I/O Lambda which re-runs
            this function without the flag. The checkpoint system inside process_recording_task
            ensures the second run skips frame extraction and MP3 conversion.
    """
    logger.info(
        f"Worker processing recording task: {task_id} (user={username}, folder={task_folder}, provider={provider})"
    )
    spec = RecordingSpec.from_dict(recording_spec)
    s3 = S3Service()
    s3_prefix = build_s3_prefix(username, task_folder)
    work_dir = _get_persistent_work_dir(username, task_folder)

    def _run() -> str:
        _raise_if_cancelled(task_id)
        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=2, current_step="downloading")

        def _on_download_retry(attempt: int) -> None:
            task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=2, current_step="waiting_for_upload")

        video_path = _download_to_dir(s3, file_key, work_dir, on_retry=_on_download_retry)
        subtitle_path = _download_to_dir(s3, subtitle_key, work_dir) if subtitle_key else None
        _raise_if_cancelled(task_id)

        # Defer COMPLETED status until S3 upload is done (fixes timing issue)
        run_async(
            process_recording_task(
                task_id,
                video_path,
                model,
                original_filename,
                spec=spec,
                subtitle_file_path=subtitle_path,
                username=username,
                provider=provider,
                defer_completion=True,
                stop_after_cpu=stop_after_cpu,
            )
        )

        _finish_stage_task(task_id, s3, s3_prefix, work_dir, kind="Recording")
        return f"Recording task {task_id} completed"

    return _run_guarded(
        [task_id], f"Recording task {task_id}", "recording-task", _run, reconcile_task_id=task_id
    )


def dispatch_slides_and_recording_subtasks(
    *,
    slides_task_id: str,
    recording_task_id: str,
    note_task_id: str,
    slides_file_keys: list[str],
    recording_file_key: str,
    subtitle_key: str | None,
    model: str,
    username: str,
    language: str,
    task_folder: str,
    provider: str = "",
    note_provider: str = "",
    slides_model: str | None = None,
    recording_model: str | None = None,
    note_model: str | None = None,
    mode: str | None = None,
    chapter_model: str = "",
    chapter_provider: str = "",
    slides_spec: dict | None = None,
    recording_spec: dict | None = None,
):
    """Dispatch subtasks to queues using Celery chord: (slides | recording) -> notes.

    Each subtask and the notes callback gets its own run ID, stored on the task and
    used as its Celery message ID, so a redelivered parent message stops before
    dispatching again.
    """
    subtask_queues = get_subtask_routing("process_slides_and_recording")
    slides_queue = subtask_queues.get("process_slides", "default_queue")
    recording_queue = subtask_queues.get("process_recording", "video_queue")
    notes_queue = subtask_queues.get("generate_notes", "default_queue")

    logger.info(f"Dispatching subtasks: slides->{slides_queue}, recording->{recording_queue}, notes->{notes_queue}")

    effective_slides_model = slides_model or model
    effective_recording_model = recording_model or model
    effective_note_model = note_model or model
    effective_note_provider = note_provider or provider

    slides_run_id = start_run("celery", slides_task_id)
    recording_run_id = start_run("celery", recording_task_id)
    notes_run_id = start_run("celery", note_task_id)

    slides_sig = celery_process_slides_task.s(
        task_id=slides_task_id,
        file_keys=slides_file_keys,
        model=effective_slides_model,
        original_filenames=[Path(k).name for k in slides_file_keys],
        username=username,
        task_folder=task_folder,
        provider=provider,
        slides_spec=slides_spec,
    ).set(queue=slides_queue, task_id=slides_run_id)

    recording_sig = celery_process_recording_task.s(
        task_id=recording_task_id,
        file_key=recording_file_key,
        model=effective_recording_model,
        original_filename=Path(recording_file_key).name,
        subtitle_key=subtitle_key,
        username=username,
        task_folder=task_folder,
        provider=provider,
        recording_spec=recording_spec,
    ).set(queue=recording_queue, task_id=recording_run_id)

    notes_sig = celery_generate_notes_task.s(
        slides_task_id,
        recording_task_id,
        task_folder,
        effective_note_model,
        username,
        language,
        note_task_id,
        provider=effective_note_provider,
        mode=mode,
        chapter_model=chapter_model,
        chapter_provider=chapter_provider,
    ).set(queue=notes_queue, task_id=notes_run_id)

    try:
        chord(group(slides_sig, recording_sig), notes_sig).apply_async()
    except Exception as exc:
        # start_run made each subtask's run current, so the parent message is
        # superseded and its writes are rejected. Declare each subtask's run so
        # the tasks become FAILED instead of staying pending forever.
        reason = str(exc) or type(exc).__name__
        for task_id, run_id in (
            (slides_task_id, slides_run_id),
            (recording_task_id, recording_run_id),
            (note_task_id, notes_run_id),
        ):
            with hold_run([task_id], run_id):
                _fail_unfinished([task_id], reason)
        raise
    return f"Dispatched subtasks for folder {task_folder}"


@shared_task(name="process_slides_and_recording")
def celery_process_slides_and_recording_task(
    *,
    slides_task_id: str,
    recording_task_id: str,
    note_task_id: str,
    slides_file_keys: list[str],
    recording_file_key: str,
    subtitle_key: str | None,
    model: str,
    username: str,
    language: str,
    task_folder: str,
    provider: str = "",
    note_provider: str = "",
    use_subtask_dispatch: bool = False,
    slides_model: str | None = None,
    recording_model: str | None = None,
    note_model: str | None = None,
    mode: str | None = None,
    chapter_model: str = "",
    chapter_provider: str = "",
    slides_spec: dict | None = None,
    recording_spec: dict | None = None,
):
    """
    Combined task for processing slides and recording.

    Execution modes:
    - Monolithic (default): All processing in single worker
    - Distributed: Dispatch to subtask queues (recommended for production)
    """
    effective_slides_model = slides_model or model
    effective_recording_model = recording_model or model
    effective_note_model = note_model or model
    task_ids = [slides_task_id, recording_task_id, note_task_id]

    if use_subtask_dispatch or task_registry.should_dispatch_subtasks("process_slides_and_recording"):

        def _dispatch() -> str:
            _raise_if_cancelled(*task_ids)
            return dispatch_slides_and_recording_subtasks(
                slides_task_id=slides_task_id,
                recording_task_id=recording_task_id,
                note_task_id=note_task_id,
                slides_file_keys=slides_file_keys,
                recording_file_key=recording_file_key,
                subtitle_key=subtitle_key,
                model=model,
                username=username,
                language=language,
                task_folder=task_folder,
                provider=provider,
                note_provider=note_provider,
                slides_model=effective_slides_model,
                recording_model=effective_recording_model,
                note_model=effective_note_model,
                mode=mode,
                chapter_model=chapter_model,
                chapter_provider=chapter_provider,
                slides_spec=slides_spec,
                recording_spec=recording_spec,
            )

        return _run_guarded(task_ids, f"Combined task folder {task_folder}", "combined-task", _dispatch)

    # Monolithic mode
    slides_params = SlidesSpec.from_dict(slides_spec)
    recording_params = RecordingSpec.from_dict(recording_spec)
    logger.info(
        "Worker processing combined task: slides_task=%s recording_task=%s note_task=%s folder=%s user=%s",
        slides_task_id, recording_task_id, note_task_id, task_folder, username,
    )
    s3 = S3Service()
    s3_prefix = build_s3_prefix(username, task_folder)
    work_dir = _get_persistent_work_dir(username, task_folder)

    def _run() -> str:
        _raise_if_cancelled(*task_ids)

        # Download files
        for key in slides_file_keys:
            _download_to_dir(s3, key, work_dir)
        slides_file_paths = [os.path.join(work_dir, Path(k).name) for k in slides_file_keys]
        slides_original_filenames = [Path(k).name for k in slides_file_keys]

        recording_path = _download_to_dir(s3, recording_file_key, work_dir)
        subtitle_path = _download_to_dir(s3, subtitle_key, work_dir) if subtitle_key else None
        _raise_if_cancelled(*task_ids)

        # Process slides and recording
        run_async(
            process_slides_task(
                slides_task_id,
                slides_file_paths,
                effective_slides_model,
                slides_original_filenames,
                task_manager=task_manager,
                similarity_threshold=slides_params.similarity_threshold,
                username=username,
                provider=provider,
            )
        )

        run_async(
            process_recording_task(
                recording_task_id,
                recording_path,
                effective_recording_model,
                Path(recording_file_key).name,
                spec=recording_params,
                subtitle_file_path=subtitle_path,
                username=username,
                provider=provider,
            )
        )

        _raise_if_cancelled(*task_ids)

        # Generate note
        run_async(
            wait_and_generate_note_task(
                slides_task_id,
                recording_task_id,
                task_folder=work_dir,
                model=effective_note_model,
                username=username,
                language=language,
                note_task_id=note_task_id,
                provider=note_provider or provider,
                mode=mode,
                chapter_model=chapter_model,
                chapter_provider=chapter_provider,
            )
        )

        _raise_if_cancelled(*task_ids)
        _upload_dir_to_s3(s3, work_dir, s3_prefix)

        # Update storage for all tasks
        for tid in task_ids:
            current = task_manager.get_task(tid)
            if current:
                task_manager.update_task_status(
                    tid,
                    current.status,
                    result={
                        "storage": {"bucket": s3.bucket_name, "prefix": f"{s3_prefix}/"},
                        "workflow": {"task_folder": task_folder},
                    },
                )

        # Only clean up after every task completed and the upload succeeded;
        # otherwise the work dir stays for checkpoint recovery.
        if all(
            (task := task_manager.get_task(tid)) is not None and task.status == TaskStatus.COMPLETED
            for tid in task_ids
        ):
            _cleanup_work_dir(work_dir)
        return f"Combined task folder {task_folder} completed"

    return _run_guarded(task_ids, f"Combined task folder {task_folder}", "combined-task", _run)


@shared_task(name="generate_notes")
def celery_generate_notes_task(
    *args,
    slides_task_id: str = None,
    recording_task_id: str = None,
    task_folder: str = None,
    model: str = None,
    username: str = None,
    language: str = None,
    note_task_id: str = None,
    provider: str = "",
    mode: str | None = None,
    chapter_model: str = "",
    chapter_provider: str = "",
):
    """
    Generate notes from completed slides and recording tasks.

    Supports direct calls and chord callbacks (first arg is group results list).
    """
    # Handle chord callback: skip the group results list
    if args and isinstance(args[0], list):
        logger.info(f"Note generation called as chord callback, ignoring group results: {args[0]}")
        args = args[1:]

    # Handle positional args for backward compatibility
    effective_provider = provider
    if args and slides_task_id is None:
        if len(args) < 7:
            raise ValueError(f"Invalid positional args for note generation: expected 7+, got {len(args)}")
        (
            slides_task_id,
            recording_task_id,
            task_folder,
            model,
            username,
            language,
            note_task_id,
        ) = args[:7]
        if len(args) >= 8:
            effective_provider = args[7]

    if not all([slides_task_id, recording_task_id, task_folder, model, username, note_task_id]):
        raise ValueError("Missing required parameters for note generation")

    logger.info(
        "Worker generating notes: note_task=%s slides_task=%s recording_task=%s folder=%s user=%s model=%s",
        note_task_id, slides_task_id, recording_task_id, task_folder, username, model,
    )

    def _run() -> str:
        _raise_if_cancelled(note_task_id)

        # Check prerequisite task status before proceeding
        slides_task = task_manager.get_task(slides_task_id)
        recording_task = task_manager.get_task(recording_task_id)

        if slides_task and slides_task.status == TaskStatus.FAILED:
            task_manager.update_task_status(
                note_task_id,
                TaskStatus.FAILED,
                error_message="Cannot generate notes: Slides processing failed. Use retry to restart.",
            )
            logger.error(f"Note generation aborted: Slides task {slides_task_id} failed")
            return "Aborted: Slides task failed"

        if recording_task and recording_task.status == TaskStatus.FAILED:
            task_manager.update_task_status(
                note_task_id,
                TaskStatus.FAILED,
                error_message="Cannot generate notes: Recording processing failed. Use retry to restart.",
            )
            logger.error(f"Note generation aborted: Recording task {recording_task_id} failed")
            return "Aborted: Recording task failed"

        logger.info(
            f"Worker generating notes for: {slides_task_id} & {recording_task_id} (provider={effective_provider})"
        )
        run_async(
            generate_note_task(
                slides_task_id,
                recording_task_id,
                task_folder,
                model,
                username,
                language or "中文",
                note_task_id,
                provider=effective_provider,
                mode=mode,
                chapter_model=chapter_model,
                chapter_provider=chapter_provider,
            )
        )
        return f"Note generation task {note_task_id} completed"

    return _run_guarded([note_task_id], f"Note generation task {note_task_id}", "note-generation", _run)


def _delete_folder_from_local(username: str, task_folder: str) -> int:
    """Delete a task folder from local disk. Returns 1 if deleted, 0 if missing."""
    try:
        task_dir = resolve_user_task_folder(username, task_folder)
        task_path = Path(task_dir)
        if not task_path.exists():
            logger.warning("Local folder not found: %s", task_dir)
            return 0
        if not task_path.is_dir():
            logger.error("Path is not a directory: %s", task_dir)
            return 0
        shutil.rmtree(task_dir)
        logger.info("Deleted local folder: %s", task_dir)
        return 1
    except ValueError as e:
        logger.error("Security violation during local delete: %s", e)
        return 0


@shared_task(name="enrich_note")
def celery_enrich_note_task(task_id: str):
    """Enrich a task's note with its recording transcript (``note_enrichment`` job)."""
    from app.document_parsing.enrichment_job import run_note_enrichment

    logger.info("Worker enriching note: task=%s", task_id)

    def _run() -> str:
        _raise_if_cancelled(task_id)
        run_note_enrichment(task_id)
        return f"Note enrichment task {task_id} finished"

    return _run_guarded([task_id], f"Note enrichment task {task_id}", "note-enrichment", _run)


@shared_task(name="run_source_step")
def celery_run_source_step_task(task_id: str) -> str:
    def _run() -> str:
        _raise_if_cancelled(task_id)
        from app.document_parsing.source_jobs import run_source_step

        run_source_step(task_id)
        return f"Source step task {task_id} finished"

    return _run_guarded([task_id], f"Source step task {task_id}", "source-step", _run)


@shared_task(name="run_note_step")
def celery_run_note_step_task(task_id: str) -> str:
    """Run one paid note generation step."""
    logger.info("Worker running note step: task=%s", task_id)

    def _run() -> str:
        _raise_if_cancelled(task_id)
        from app.note_generation.step_jobs import run_note_step

        run_note_step(task_id)
        return f"Note step task {task_id} finished"

    return _run_guarded([task_id], f"Note step task {task_id}", "note-step", _run)


@shared_task(name="generate_cheatsheet")
def celery_generate_cheatsheet_task(task_id: str):
    """Write one personalized cheat sheet (``cheatsheet_generation`` job)."""
    from app.cheatsheet.job import run_cheatsheet_generation

    logger.info("Worker generating cheat sheet: task=%s", task_id)

    def _run() -> str:
        _raise_if_cancelled(task_id)
        run_cheatsheet_generation(task_id)
        return f"Cheat sheet task {task_id} finished"

    return _run_guarded([task_id], f"Cheat sheet task {task_id}", "cheatsheet-generation", _run)


@shared_task(name="extract_relations")
def celery_extract_relations_task(task_id: str):
    """Ask a model for relations between knowledge points (``relation_extraction`` job)."""
    from app.knowledge_map.relation_job import run_relation_extraction

    logger.info("Worker finding relations: task=%s", task_id)

    def _run() -> str:
        _raise_if_cancelled(task_id)
        run_relation_extraction(task_id)
        return f"Relation search task {task_id} finished"

    return _run_guarded([task_id], f"Relation search task {task_id}", "relation-extraction", _run)


@shared_task(name="extract_terms")
def celery_extract_terms_task(task_id: str):
    """Propose knowledge points from a note (``term_extraction`` job)."""
    from app.learning.suggestion_job import run_term_extraction

    logger.info("Worker extracting terms: task=%s", task_id)

    def _run() -> str:
        _raise_if_cancelled(task_id)
        run_term_extraction(task_id)
        return f"Term extraction task {task_id} finished"

    return _run_guarded([task_id], f"Term extraction task {task_id}", "term-extraction", _run)


@shared_task(name="paper_parse")
def celery_paper_parse_task(task_id: str):
    """Parse one uploaded PDF through MinerU and store its artifacts (``paper_parse`` job)."""
    from app.paper_reader.parse_job import run_paper_parse

    logger.info("Worker parsing paper: task=%s", task_id)

    def _run() -> str:
        _raise_if_cancelled(task_id)
        run_paper_parse(task_id)
        return f"Paper parse task {task_id} finished"

    return _run_guarded([task_id], f"Paper parse task {task_id}", "paper-parse", _run)


@shared_task(name="export_account_data")
def celery_account_export_task(task_id: str):
    """Build one user's data export archive (``account_export`` job)."""
    from app.auth.account_export import run_account_export

    logger.info("Worker exporting account data: task=%s", task_id)

    def _run() -> str:
        _raise_if_cancelled(task_id)
        run_account_export(task_id)
        return f"Account export task {task_id} finished"

    return _run_guarded([task_id], f"Account export task {task_id}", "account-export", _run)
