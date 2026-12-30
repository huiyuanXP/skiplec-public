"""Queue a relation search as a `relation_extraction` task.

The task row is the unit of work and the duplicate guard: while one user's search of a note or
course is in flight, asking again returns that task. A pending search can wait for the full
recovery window. Once processing starts, a silent worker times out after 30 minutes.
`result.workflow` carries the inputs to the worker started by `dispatch_relation_extraction`.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

from app.cheatsheet.service import Scope
from app.core.errors import capture_error
from app.document_parsing.execution import dispatch_relation_extraction
from app.document_parsing.run_liveness import settle_lost_run
from app.document_parsing.task_service import Task, TaskStatus, TaskType, task_manager
from app.persistence.locking import named_lock
from app.persistence.task_jobs import RECOVERY_WINDOW_HOURS

# Once get_active_tasks drops the row, a second search can start and pay for the same scope.
QUEUE_WINDOW = timedelta(hours=RECOVERY_WINDOW_HOURS)
# A live worker reports progress well inside this interval.
LOST_AFTER = timedelta(minutes=30)
LOST_MESSAGE = "The search stopped responding. Try again."
# Creating the task row takes milliseconds; a longer wait answers 503.
START_LOCK_SECONDS = 5
_RUNNING = (TaskStatus.PENDING, TaskStatus.PROCESSING)


class DispatchError(RuntimeError):
    """The worker could not be started; the task was marked failed."""


@dataclass(frozen=True)
class StartedSearch:
    task_id: str
    status: str
    # True when the in-flight search of the same scope was returned instead of a new one.
    existing: bool


def expire_lost(task: Task) -> Task:
    """Expire an overdue queue entry or a worker whose Celery run is gone."""
    if task.type is not TaskType.RELATION_EXTRACTION or task.status not in _RUNNING:
        return task
    current = settle_lost_run(task)
    if current.status not in _RUNNING:
        return current
    task = current
    idle = LOST_AFTER
    if task.status is TaskStatus.PENDING:
        # Recovery counts from creation, while expire_task checks updated_at atomically.
        # Recording dispatch metadata can advance updated_at while the task is still queued.
        deadline = task.created_at + QUEUE_WINDOW
        idle = max(timedelta(), min(QUEUE_WINDOW, deadline - task.updated_at))
    if not task_manager.expire_task(task.id, idle=idle, error_message=LOST_MESSAGE):
        return task
    return task_manager.get_task(task.id) or task


def find_in_flight(clerk_user_id: str, scope: Scope) -> Task | None:
    for task in task_manager.get_active_tasks(clerk_user_id).values():
        workflow = (task.result or {}).get("workflow") or {}
        if (
            task.type is TaskType.RELATION_EXTRACTION
            and workflow.get("scope_type") == scope.type.value
            and workflow.get("scope_id") == scope.id
            and (current := expire_lost(task)).status in _RUNNING
        ):
            return current
    return None


def start_search(clerk_user_id: str, scope: Scope, *, model: str, provider: str) -> StartedSearch:
    """Create and dispatch a search, or return the one another request started first."""
    with named_lock(f"relation-search:{clerk_user_id}:{scope.type.value}:{scope.id}", timeout=START_LOCK_SECONDS):
        running = find_in_flight(clerk_user_id, scope)
        if running is not None:
            return StartedSearch(running.id, running.status.value, existing=True)
        # No short_id: the task belongs to no note folder, so folder-based recovery ignores it.
        task = task_manager.create_task(
            task_type=TaskType.RELATION_EXTRACTION,
            model=model,
            original_filename=f"Relation search for {scope.type.value} {scope.id}"[:200],
            clerk_user_id=clerk_user_id,
        )
        workflow = {"scope_type": scope.type.value, "scope_id": scope.id, "model": model, "provider": provider}
        task_manager.update_task_status(task.id, TaskStatus.PENDING, result={"workflow": workflow})
    try:
        dispatch_relation_extraction(task_id=task.id)
    except Exception as exc:
        capture_error(exc, context="relation-extraction-dispatch")
        task_manager.update_task_status(task.id, TaskStatus.FAILED, error_message=str(exc)[:500])
        raise DispatchError("Failed to start the relation search") from exc
    return StartedSearch(task.id, TaskStatus.PENDING.value, existing=False)
