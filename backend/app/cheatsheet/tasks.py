"""Queue a cheat-sheet generation as a `cheatsheet_generation` task.

The task row is the unit of work and the duplicate guard: while one user's request for a
scope, provider and model is in flight, asking again returns that task. A Celery task is left
alone while a worker holds it or its message is still queued; once both are gone the next
request times it out and starts a fresh one. A failed or timed-out predecessor that kept a
paid reply passes it and its sheet id to the new task, which stores that reply without asking
the model again. Each task carries a fixed sheet id in `result.workflow`, and the worker is
started through the runtime facade `dispatch_cheatsheet_generation`, like every other
long-running note job.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from app.cheatsheet.artifacts import new_sheet_id
from app.cheatsheet.job import PAID_REPLY_KEY, paid_reply_of, paid_reply_payload
from app.cheatsheet.service import Scope
from app.core.errors import capture_error
from app.document_parsing.execution import dispatch_cheatsheet_generation
from app.document_parsing.run_liveness import is_celery_task, settle_lost_run
from app.document_parsing.task_service import Task, TaskStatus, TaskType, task_manager
from app.persistence.locking import named_lock
from app.persistence.task_jobs import RECOVERY_WINDOW_HOURS

# Runtimes without a broker queue use the recovery window for queued tasks.
QUEUE_WINDOW = timedelta(hours=RECOVERY_WINDOW_HOURS)
# A live worker reports progress well inside this interval.
LOST_AFTER = timedelta(minutes=30)
LOST_MESSAGE = "The cheat sheet generation stopped responding. Try again."
# Creating the task row takes milliseconds; a longer wait answers 503.
START_LOCK_SECONDS = 5
_RUNNING = (TaskStatus.PENDING, TaskStatus.PROCESSING)


class DispatchError(RuntimeError):
    """The worker could not be started; the task was marked failed."""


@dataclass(frozen=True)
class StartedGeneration:
    task_id: str
    status: str
    # True when an in-flight task for the same request was returned instead of a new one.
    existing: bool


def _workflow(task: Task) -> dict:
    return (task.result or {}).get("workflow") or {}


def _lock_name(clerk_user_id: str, scope: Scope, *, model: str, provider: str) -> str:
    key = json.dumps(
        [clerk_user_id, scope.type.value, scope.id, provider, model],
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return f"cheatsheet:{key}"


def _expire_untracked(task: Task) -> Task:
    """End a task whose runtime leaves no broker queue to inspect when its time window passes."""
    if task.type is not TaskType.CHEATSHEET_GENERATION or task.status not in _RUNNING:
        return task
    idle = LOST_AFTER
    if task.status is TaskStatus.PENDING:
        # Recovery counts from creation, while expire_task checks updated_at atomically.
        deadline = task.created_at + QUEUE_WINDOW
        idle = max(timedelta(), min(QUEUE_WINDOW, deadline - task.updated_at))
    if not task_manager.expire_task(task.id, idle=idle, error_message=LOST_MESSAGE):
        return task
    return task_manager.get_task(task.id) or task


def find_in_flight(clerk_user_id: str, scope: Scope, *, model: str, provider: str) -> Task | None:
    for task in task_manager.get_active_tasks(clerk_user_id).values():
        workflow = _workflow(task)
        if (
            task.type is TaskType.CHEATSHEET_GENERATION
            and task.status in _RUNNING
            and workflow.get("scope_type") == scope.type.value
            and workflow.get("scope_id") == scope.id
            and workflow.get("model") == model
            and workflow.get("provider", "") == provider
        ):
            current = settle_lost_run(task)
            if is_celery_task(current):
                if current.status in _RUNNING:
                    return current
                continue
            current = _expire_untracked(current)
            if current.status in _RUNNING:
                return current
    return None


def _latest_generation(clerk_user_id: str, scope: Scope, *, model: str, provider: str) -> Task | None:
    """The user's newest cheat-sheet task for the same scope, provider and model."""
    latest: Task | None = None
    for task in task_manager.get_all_tasks(clerk_user_id).values():
        workflow = _workflow(task)
        if (
            task.type is TaskType.CHEATSHEET_GENERATION
            and workflow.get("scope_type") == scope.type.value
            and workflow.get("scope_id") == scope.id
            and workflow.get("model") == model
            and workflow.get("provider", "") == provider
            and (latest is None or task.created_at > latest.created_at)
        ):
            latest = task
    return latest


def start_generation(clerk_user_id: str, scope: Scope, *, model: str, provider: str) -> StartedGeneration:
    with named_lock(
        _lock_name(clerk_user_id, scope, model=model, provider=provider),
        timeout=START_LOCK_SECONDS,
    ):
        existing = find_in_flight(clerk_user_id, scope, model=model, provider=provider)
        if existing is not None:
            return StartedGeneration(existing.id, existing.status.value, existing=True)

        previous = _latest_generation(clerk_user_id, scope, model=model, provider=provider)
        paid = (
            paid_reply_of(previous)
            if previous is not None and previous.status in (TaskStatus.FAILED, TaskStatus.TIMED_OUT)
            else None
        )
        result: dict = {
            "workflow": {
                "scope_type": scope.type.value,
                "scope_id": scope.id,
                "model": model,
                "provider": provider,
                "sheet_id": paid[0].id if paid is not None else new_sheet_id(datetime.now(timezone.utc)),
            }
        }
        if paid is not None:
            result[PAID_REPLY_KEY] = paid_reply_payload(*paid)
        # No short_id: the task belongs to no note folder, so folder-based recovery ignores it.
        task = task_manager.create_task(
            task_type=TaskType.CHEATSHEET_GENERATION,
            model=model,
            original_filename=f"Cheat sheet for {scope.type.value} {scope.id}"[:200],
            clerk_user_id=clerk_user_id,
            result=result,
        )
    try:
        dispatch_cheatsheet_generation(task_id=task.id)
    except Exception as exc:
        capture_error(exc, context="cheatsheet-dispatch")
        task_manager.update_task_status(task.id, TaskStatus.FAILED, error_message=str(exc)[:500])
        raise DispatchError("Failed to start cheat sheet generation") from exc
    return StartedGeneration(task.id, TaskStatus.PENDING.value, existing=False)
