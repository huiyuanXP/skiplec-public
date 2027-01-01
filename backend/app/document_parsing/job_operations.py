"""Start, poll and cancel jobs through the operation registry."""

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field

from app.document_parsing._task_state import running_subprocesses
from app.document_parsing.execution import stop_dispatched_task
from app.document_parsing.helpers import format_task_response
from app.document_parsing.task_service import ACTIVE_STATUSES, Task, TaskStatus, TaskType, task_manager
from app.kernel.artifacts import workspace_for_task_folder
from app.kernel.operations import (
    PLUGIN_OWNED,
    JobHandle,
    OperationCall,
    OperationCaller,
    OperationInput,
    check_job,
    not_found,
    operation,
    own_account,
    start_job,
    workspace_locator,
)
from app.kernel.proposals import preview, preview_diff
from app.notes import trash
from app.shared.logger import get_logger
from app.shared.user_paths import resolve_user_task_folder

logger = get_logger(__name__)

_NOTE_TASK_TYPES = frozenset(
    {
        TaskType.SLIDES,
        TaskType.RECORDING,
        TaskType.SLIDES_AND_RECORDING,
        TaskType.NOTE_GENERATION,
        TaskType.NOTE_ENRICHMENT,
        TaskType.NOTE_STEP,
        TaskType.NOTE,
        TaskType.SHARED_NOTE,
    }
)


class StartJob(OperationInput):
    operation: str
    input: dict[str, Any] = Field(default_factory=dict)


class JobRequest(OperationInput):
    job_id: str = Field(min_length=1)


class JobView(BaseModel):
    task_id: str
    type: TaskType
    status: TaskStatus
    progress: int
    created_at: datetime
    updated_at: datetime
    model: str
    original_filename: str
    short_id: str | None
    display_name: str | None
    result: dict[str, Any] | None
    error_message: str | None
    current_step: str | None


class JobCancellation(BaseModel):
    message: str
    cancelled: list[str] | None = None


def _owned_job(job_id: str, caller: OperationCaller) -> Task | None:
    task = task_manager.get_task(job_id)
    if task is None or task.clerk_user_id != caller.user.clerk_user_id:
        return None
    if caller.plugin_id and task.type is TaskType.PLUGIN:
        if (task.result or {}).get("workflow", {}).get("plugin_id") != caller.plugin_id:
            return None
    return task


@workspace_locator("job_id")
def _job_workspace(job_id: str, caller: OperationCaller) -> object:
    task = _owned_job(job_id, caller)
    if task is None:
        return None
    if task.type is TaskType.PLUGIN:
        if caller.plugin_id:
            return PLUGIN_OWNED
        workspaces = (task.result or {}).get("workflow", {}).get("workspaces")
        return workspaces[0] if isinstance(workspaces, list) and len(workspaces) == 1 else None
    if not task.short_id:
        return None
    if task.type is TaskType.PAPER_PARSE:
        from app.paper_reader.storage_service import PaperReaderStorageError, resolve_document_dir

        try:
            return workspace_for_task_folder(str(resolve_document_dir(caller.user.username, task.short_id)))
        except (PaperReaderStorageError, ValueError):
            return None
    if task.type not in _NOTE_TASK_TYPES:
        return None
    try:
        folder = resolve_user_task_folder(caller.user.username, task.short_id)
    except ValueError:
        return None
    return workspace_for_task_folder(folder)


def _resolve_job(request: JobRequest, caller: OperationCaller) -> Task:
    task = _owned_job(request.job_id, caller)
    if task is None:
        raise not_found("Task not found")
    trash.ensure_live_task(caller.user.clerk_user_id, task)
    return task


@preview("job.start")
def _preview_start(request: StartJob, target: Any, caller: OperationCaller) -> str | None:
    op, job_request, job_target = check_job(request.operation, request.input, caller)
    return preview_diff(op, job_request, job_target, caller)


@operation(
    "job.start",
    description="Start a long-running operation with its input, then poll job.get with the returned job_id.",
    input=StartJob,
    output=JobHandle,
    scope="jobs:run",
    side_effect="write",
    idempotent=False,
    undo="none",
    mode="sync",
    resolve=own_account,
)
def start(request: StartJob, call: OperationCall) -> JobHandle:
    return start_job(request.operation, request.input, call)


def _settle_lost_job(task: Task) -> None:
    """Reconcile a job whose worker stopped reporting progress before returning it.

    job.get stays side_effect="read": reconciliation only updates the job's own
    status, never user content, so read-only tokens can trigger it too.
    """
    if task.status not in ACTIVE_STATUSES:
        return
    from app.document_parsing.run_liveness import settle_lost_run

    current = settle_lost_run(task)
    if current.status not in ACTIVE_STATUSES:
        return
    task = current
    if task.type is TaskType.PAPER_PARSE:
        from app.paper_reader.parse_job import reconcile_stale_paper_parse_task

        reconcile_stale_paper_parse_task(task.id)
    elif task.type is TaskType.RELATION_EXTRACTION:
        from app.knowledge_map.relation_tasks import expire_lost

        expire_lost(task)
    elif task.type is TaskType.TERM_EXTRACTION:
        from app.learning.suggestion_tasks import expire_lost

        expire_lost(task)


@operation(
    "job.get",
    description="Check the status, progress and result of a job by its job_id.",
    input=JobRequest,
    output=JobView,
    scope="jobs:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_resolve_job,
)
def get_job(request: JobRequest, call: OperationCall) -> JobView:
    task: Task = call.target
    _settle_lost_job(task)
    current = task_manager.get_task(task.id) or task
    return JobView(**format_task_response(current))


@operation(
    "job.cancel",
    description="Cancel an active job and its linked workflow tasks by job_id.",
    input=JobRequest,
    output=JobCancellation,
    scope="jobs:run",
    side_effect="write",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_resolve_job,
)
def cancel_job(request: JobRequest, call: OperationCall) -> JobCancellation:
    return cancel_task(call.target)


def cancel_task(task: Task) -> JobCancellation:
    """Stop an owned job and its linked tasks for user cancellation or plugin disablement."""
    task_id = task.id
    if task.status not in ACTIVE_STATUSES:
        return JobCancellation(message=f"Task is not in a cancellable state. Current status: {task.status}")

    cancelled_items = []

    # 1. Cancel local subprocess if running (e.g., ffmpeg for this task)
    if task_id in running_subprocesses:
        proc = running_subprocesses[task_id]
        if proc.poll() is None:  # Process is still running
            proc.terminate()
            cancelled_items.append("subprocess")
            logger.info(f"Terminated subprocess for {task_id}")

    # 2. Cancel distributed execution (Celery or one-off ECS)
    workflow = task.result.get("workflow") if isinstance(task.result, dict) else None

    try:
        execution_target = stop_dispatched_task(task)
        if execution_target:
            cancelled_items.append(execution_target)
    except Exception as e:
        logger.warning(f"Failed to cancel distributed task {task_id}: {e}")

    if task.type is TaskType.PAPER_PARSE:
        from app.paper_reader.parse_job import cancel_paper_parse_task

        cancelled = cancel_paper_parse_task(task_id)
        if cancelled:
            cancelled_items.append("task")
        logger.info(f"Paper parse task {task_id} cancellation completed. Cancelled: {cancelled_items}")
        return JobCancellation(message="Task cancellation requested.", cancelled=cancelled_items)

    # Update status for all linked tasks, and the task itself when its workflow has no child ids.
    updated_task_ids: set[str] = set()
    if isinstance(workflow, dict):
        for tid in (
            workflow.get("slides_task_id"),
            workflow.get("recording_task_id"),
            workflow.get("note_task_id"),
        ):
            if tid:
                task_manager.update_task_status(tid, TaskStatus.CANCELLED)
                updated_task_ids.add(tid)
    if task_id not in updated_task_ids:
        task_manager.update_task_status(task_id, TaskStatus.CANCELLED)

    logger.info(f"Task {task_id} cancellation completed. Cancelled: {cancelled_items}")
    return JobCancellation(message="Task cancellation requested.", cancelled=cancelled_items)
