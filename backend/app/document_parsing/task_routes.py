"""
Task query and management endpoint handlers for document parsing.

Handles task status queries, cancellation, and retry operations.
"""

from dataclasses import replace
from datetime import timedelta
from pathlib import Path

from fastapi import APIRouter, Body, Depends, Form, HTTPException
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from app.auth.dependencies import CurrentUser, get_current_user
from app.document_parsing import transcript_pipeline
from app.document_parsing.execution import (
    dispatch_note_generation,
    dispatch_recording_task,
    dispatch_slides_task,
    new_execution,
    stop_dispatched_task,
)
from app.document_parsing.helpers import (
    format_task_response,
    resolve_note_generation_selection,
    saved_note_chapter,
    saved_note_mode,
    validate_user_model_access,
)
from app.document_parsing.job_operations import JobCancellation, JobView
from app.document_parsing.note_routes import note_base_version
from app.document_parsing.run_liveness import is_celery_task, settle_lost_run, settle_lost_runs
from app.document_parsing.task_service import (
    ACTIVE_STATUSES,
    API_PROCESS_BACKEND,
    TERMINAL_STATUSES,
    Task,
    TaskStatus,
    TaskType,
    task_manager,
)
from app.document_parsing.task_specs import RecordingSpec, SlidesSpec
from app.gateway.capabilities import Capability
from app.kernel.operations import OperationCaller, execute_operation
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.notes import trash
from app.notes.trash_store import get_trash_store
from app.shared.logger import get_logger
from app.shared.user_paths import resolve_user_task_folder
from app.transcription.stt_service import require_transcription

logger = get_logger(__name__)
router = APIRouter()


@router.get("/task/{task_id}")
def get_task_status(task_id: str, current_user: CurrentUser = Depends(get_current_user)):
    """Get task status and result."""
    caller = OperationCaller.session(current_user)
    payload = {"job_id": task_id}
    job: JobView = execute_operation("job.get", payload, caller)
    cacheable = job.status in (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED)
    return JSONResponse(
        content=jsonable_encoder(job.model_dump()),
        headers={"Cache-Control": "public, max-age=300" if cacheable else "no-cache"},
    )


@router.get("/tasks")
def get_all_tasks(current_user: CurrentUser = Depends(get_current_user)):
    """Get all tasks."""
    tasks = task_manager.get_all_tasks(clerk_user_id=current_user.clerk_user_id)
    visible = trash.visible_tasks(current_user, tasks.values())
    return {"tasks": [format_task_response(task) for task in visible]}


@router.get("/tasks/active")
def get_active_tasks(current_user: CurrentUser = Depends(get_current_user)):
    """Get tasks that are currently active (pending/processing)."""
    tasks = task_manager.get_active_tasks(clerk_user_id=current_user.clerk_user_id)
    visible = trash.visible_tasks(current_user, tasks.values())
    if any(is_celery_task(task) for task in visible) and settle_lost_runs() > 0:
        visible = [
            current
            for task in visible
            if (current := task_manager.get_task(task.id)) is not None
        ]
    return {"tasks": [format_task_response(task) for task in visible]}


@router.get("/tasks/unfinished-folders")
def get_unfinished_folders(current_user: CurrentUser = Depends(get_current_user)):
    """Recover the note work whose task folder has no generated note yet."""
    from app.document_parsing.unfinished_folders import unfinished_folders

    try:
        tasks = task_manager.get_all_tasks(clerk_user_id=current_user.clerk_user_id)
        trashed_ids = get_trash_store().snapshot(current_user.clerk_user_id).note_ids
        return {"folders": unfinished_folders(current_user.username, tasks, trashed_ids=trashed_ids)}
    except Exception as err:
        logger.error("Failed to recover unfinished note folders")
        raise HTTPException(status_code=500, detail="Failed to recover unfinished note folders") from err


@router.post("/task/{task_id}/cancel")
def cancel_task_endpoint(task_id: str, current_user: CurrentUser = Depends(get_current_user)):
    """Cancel a task, its tracked local subprocess, and its linked workflow tasks."""
    result: JobCancellation = execute_operation("job.cancel", {"job_id": task_id}, OperationCaller.session(current_user))
    return result.model_dump(exclude_none=True)


# A healthy worker reports progress well inside this window, so a running task
# keeps running; repeated clicks on it run and bill the retry only once.
RUN_LOST_AFTER = timedelta(minutes=30)
_RUN_LOST_MESSAGE = "Task stopped reporting progress and was timed out before retry"


def _stop_for_retry(task: Task) -> None:
    try:
        stop_dispatched_task(task)
    except Exception as exc:
        logger.warning("Failed to stop distributed task %s during retry: %s", task.id, exc)


def _has_reusable_transcript(username: str, task_folder: str | None, task_id: str, file_key: str) -> bool:
    if not task_folder:
        return False
    try:
        folder = resolve_user_task_folder(username, task_folder)
        media_path = str(Path(folder) / Path(file_key).name)
        return transcript_pipeline.has_reusable_transcription(folder, media_path, task_id)
    except Exception:
        return False


def _claim_retry(task: Task, model: str, preserved_result: dict) -> bool:
    """Claim the task for one new run; False when it is still running or another retry won.

    Claiming writes a fresh execution with API_PROCESS_BACKEND: its new run_id makes
    the old run's writes fail, and startup recovery marks the task failed if the API
    restarts before dispatch records the real backend.
    """
    from_status = task.status
    if task.status in (TaskStatus.PENDING, TaskStatus.PROCESSING):
        current = settle_lost_run(task)
        if current.status in (TaskStatus.PENDING, TaskStatus.PROCESSING):
            if is_celery_task(current):
                return False
            if not task_manager.expire_task(current.id, idle=RUN_LOST_AFTER, error_message=_RUN_LOST_MESSAGE):
                return False
            _stop_for_retry(current)
            from_status = TaskStatus.TIMED_OUT
        elif current.status is TaskStatus.TIMED_OUT:
            from_status = TaskStatus.TIMED_OUT
        else:
            return False
    elif task.status not in TERMINAL_STATUSES:
        _stop_for_retry(task)
    return task_manager.transition_task(
        task.id,
        from_status,
        TaskStatus.PENDING,
        progress=0,
        model=model,
        result={**preserved_result, "execution": new_execution(API_PROCESS_BACKEND)},
    )


def _retry_claim_failure(task_id: str) -> JSONResponse:
    current = task_manager.get_task(task_id)
    if current is None:
        raise HTTPException(status_code=404, detail="Task not found")
    if current.status in ACTIVE_STATUSES:
        return JSONResponse({"task_id": task_id, "status": current.status.value, "message": "Task is already running"})
    if current.status == TaskStatus.COMPLETED:
        raise HTTPException(status_code=400, detail="Completed tasks cannot be retried.")
    raise HTTPException(status_code=409, detail="Task could not be claimed for retry")


@router.post("/task/{task_id}/retry")
def retry_task(
    task_id: str,
    model: str = Form(""),
    provider: str = Form(""),
    current_user: CurrentUser = Depends(get_current_user),
):
    """Retry a failed or stuck task with a new model.

    Input and model checks run before the claim. The claim writes one new execution
    (with a fresh run_id) while atomically moving the task to PENDING, so only one
    retry wins. A Celery task whose worker or queued message is still present answers
    200 "Task is already running" without stopping or dispatching; one whose worker
    and message are gone is timed out and claimed at once. An API-process task quiet
    for RUN_LOST_AFTER is expired and stopped before it is claimed. A dispatch error
    marks the task FAILED so it can be retried immediately.
    """
    task = task_manager.get_task(task_id)
    if not task or task.clerk_user_id != current_user.clerk_user_id:
        raise HTTPException(status_code=404, detail="Task not found")
    trash.ensure_live_task(current_user.clerk_user_id, task)

    username = current_user.username  # we still need username for paths and queues

    if task.status == TaskStatus.COMPLETED:
        raise HTTPException(
            status_code=400,
            detail="Completed tasks cannot be retried.",
        )

    purpose = {
        TaskType.SLIDES: "slide_parsing",
        TaskType.RECORDING: "lecture_parsing",
        TaskType.NOTE_GENERATION: "note_generation",
    }.get(task.type)
    if purpose is None:
        raise HTTPException(status_code=400, detail=f"Retry not supported for task type: {task.type.value}")
    recording_spec = RecordingSpec.from_task_result(task.result) if task.type == TaskType.RECORDING else None
    if not (recording_spec is not None and not recording_spec.screenshot_enabled) and not model.strip():
        raise HTTPException(status_code=422, detail="Choose a model before retrying this task.")
    # Extract workflow info (used for both stopping the old run and retry dispatch)
    workflow = task.result.get("workflow") if isinstance(task.result, dict) else None
    existing_result = task.result if isinstance(task.result, dict) else {}
    task_folder = (workflow.get("task_folder") if workflow else None) or task.short_id
    note_mode: str | None = None
    note_chapter_model = ""
    note_chapter_provider = ""
    if task.type == TaskType.NOTE_GENERATION:
        saved_mode = saved_note_mode(existing_result)
        chapter_model, chapter_provider = saved_note_chapter(existing_result)
        selection = resolve_note_generation_selection(
            current_user,
            provider,
            model,
            saved_mode,
            chapter_model,
            chapter_provider,
        )
        provider = selection.provider
        note_mode = selection.mode
        note_chapter_model = selection.chapter_model
        note_chapter_provider = selection.chapter_provider
    elif recording_spec is not None and not recording_spec.screenshot_enabled:
        # A transcript-only recording retry runs no LLM work.
        provider = resolve_endpoint_for_dispatch(current_user.clerk_user_id, provider, None)
    else:
        provider = resolve_endpoint_for_dispatch(
            current_user.clerk_user_id, provider, model, needs=Capability.VISION
        )
        validate_user_model_access(current_user.effective_role, model, purpose, provider)

    # Get original inputs from task result
    inputs = task.result.get("inputs") if isinstance(task.result, dict) else None

    logger.info(f"Retrying task {task_id} (type={task.type}) with model={model}, provider={provider}")

    # Preserve storage, inputs, and workflow info so checkpoint detection and
    # auto-trigger of note generation work correctly on retry
    preserved_result = {}
    if "storage" in existing_result:
        preserved_result["storage"] = existing_result["storage"]
    if "inputs" in existing_result:
        preserved_result["inputs"] = existing_result["inputs"]
    # One-off workers receive only a task id and load their routing choice from this row.
    retry_workflow = dict(workflow or {})
    retry_workflow["provider"] = provider
    if task.type == TaskType.NOTE_GENERATION:
        retry_workflow["note_model"] = model
        retry_workflow["note_provider"] = provider
        retry_workflow["mode"] = note_mode or ""
        if note_chapter_model:
            retry_workflow["chapter_model"] = note_chapter_model
            retry_workflow["chapter_provider"] = note_chapter_provider
        else:
            retry_workflow.pop("chapter_model", None)
            retry_workflow.pop("chapter_provider", None)
        preserved_result["note_selection"] = {
            "model": model,
            "provider": provider,
            "mode": note_mode or "",
        }
        if note_chapter_model:
            preserved_result["chapter_selection"] = {
                "model": note_chapter_model,
                "provider": note_chapter_provider,
            }
        else:
            preserved_result["chapter_selection"] = None
            if existing_result.get("outline_review"):
                preserved_result["outline_review"] = None
    preserved_result["workflow"] = retry_workflow

    slides_file_keys: list[str] = []
    original_filenames: list[str] = []
    recording_file_key = ""
    subtitle_key: str | None = None
    slides_task_id = ""
    recording_task_id = ""

    if task.type == TaskType.SLIDES:
        if inputs:
            slides_file_keys = inputs.get("keys")
        if not slides_file_keys:
            raise HTTPException(
                status_code=400,
                detail="Cannot retry: Original file information not found",
            )
        original_filenames = (
            task.original_filename.split(", ") if task.original_filename else [Path(k).name for k in slides_file_keys]
        )
    elif recording_spec is not None:
        if inputs:
            recording_file_key = inputs.get("file_key")
        if not recording_file_key:
            raise HTTPException(
                status_code=400,
                detail="Cannot retry: Original file information not found",
            )
        subtitle_key = inputs.get("subtitle_key")
    else:  # NOTE_GENERATION
        if not workflow:
            raise HTTPException(status_code=400, detail="Cannot retry: Workflow information not found")

        slides_task_id = workflow.get("slides_task_id")
        recording_task_id = workflow.get("recording_task_id")
        if not slides_task_id or not recording_task_id:
            raise HTTPException(
                status_code=400,
                detail="Cannot retry: Missing slides or recording task IDs",
            )

        slides_task = task_manager.get_task(slides_task_id)
        recording_task = task_manager.get_task(recording_task_id)
        if slides_task and slides_task.status == TaskStatus.FAILED:
            raise HTTPException(
                status_code=400,
                detail="Cannot retry note generation: Slides processing failed. Please retry the slides task first.",
            )
        if recording_task and recording_task.status == TaskStatus.FAILED:
            raise HTTPException(
                status_code=400,
                detail="Cannot retry note generation: Recording processing failed. Please retry the recording task first.",
            )
        if task_folder:
            preserved_result["note_base_version"] = note_base_version(username, Path(task_folder).name)

    if recording_spec is not None:
        transcription = None
        if (
            recording_spec.transcript_enabled
            and not subtitle_key
            and not _has_reusable_transcript(username, task_folder, task_id, recording_file_key)
        ):
            transcription = require_transcription(current_user.clerk_user_id)
        recording_spec = replace(recording_spec, transcription=transcription)
        retry_workflow["recording"] = recording_spec.to_dict()

    if not _claim_retry(task, model, preserved_result):
        return _retry_claim_failure(task_id)

    try:
        if task.type == TaskType.SLIDES:
            dispatch_slides_task(
                task_id=task_id,
                file_keys=slides_file_keys,
                model=model,
                original_filenames=original_filenames,
                username=username,
                task_folder=task_folder,
                provider=provider,
                spec=SlidesSpec.from_task_result(existing_result),
            )
            message = f"Slides task retry started with model {model}"
        elif recording_spec is not None:
            dispatch_recording_task(
                task_id=task_id,
                file_key=recording_file_key,
                model=model,
                original_filename=task.original_filename or Path(recording_file_key).name,
                subtitle_key=subtitle_key,
                username=username,
                task_folder=task_folder,
                provider=provider,
                spec=recording_spec,
            )
            message = f"Recording task retry started with model {model}"
        else:
            dispatch_note_generation(
                slides_task_id=slides_task_id,
                recording_task_id=recording_task_id,
                task_folder=task_folder,
                model=model,
                username=username,
                language=(workflow or {}).get("language", "中文"),
                note_task_id=task_id,
                provider=provider,
                mode=note_mode,
                chapter_model=note_chapter_model,
                chapter_provider=note_chapter_provider,
            )
            message = f"Note generation retry started with model {model}"
    except Exception as exc:
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=str(exc)[:500])
        logger.error("Failed to start retry for task %s: %s", task_id, exc)
        raise HTTPException(status_code=500, detail="Failed to start the retry") from exc

    return {
        "task_id": task_id,
        "status": "pending",
        "message": message,
    }


@router.post("/task/{task_id}/retry-images")
def retry_failed_images(
    task_id: str,
    image_keys: list[str] = Body(...),
    model: str = Body(...),
    provider: str = Body(""),
    current_user: CurrentUser = Depends(get_current_user),
):
    return execute_operation(
        "job.retry_images",
        {"job_id": task_id, "image_keys": image_keys, "model": model, "provider": provider},
        OperationCaller.session(current_user),
    )
