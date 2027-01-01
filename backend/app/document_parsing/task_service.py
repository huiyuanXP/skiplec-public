"""
Task management models and service.

Provides:
- Task status and type enumerations
- Task domain model
- SQL-backed task service for distributed deployments
"""

import uuid
from collections.abc import Iterable, Iterator, Sequence
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Any

from pydantic import BaseModel
from sqlmodel import Session, and_, col, or_, select

from app.core.config import settings
from app.core.db import engine, joined_session
from app.core.db_models import TaskJob
from app.persistence import task_jobs as data_api_tasks
from app.persistence.outage import TaskStoreUnavailableError
from app.shared.logger import get_logger

logger = get_logger(__name__)


def _get_utc_now() -> datetime:
    """Get current UTC time without timezone info for database storage."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


class TaskStatus(str, Enum):
    """Task execution status."""

    UPLOADING = "uploading"
    PENDING = "pending"
    PROCESSING = "processing"
    COMPLETED = "completed"
    FAILED = "failed"
    GENERATING_GRID = "generating_grid"
    AWAITING_OUTLINE_REVIEW = "awaiting_outline_review"  # note task paused until the user submits the outline
    CANCELLED = "cancelled"
    TIMED_OUT = "timed_out"


# A task in one of these states is finished, and ordinary updates cannot move it to a
# different state. It has two ways out: `TaskService.reopen_task` starts a new run from
# any state, and `TaskService.transition_task` claims the task from one given state.
TERMINAL_STATUSES = frozenset(
    {
        TaskStatus.COMPLETED,
        TaskStatus.FAILED,
        TaskStatus.CANCELLED,
        TaskStatus.TIMED_OUT,
    }
)


# A task in one of these states still has work to do or a user to wait for.
ACTIVE_STATUSES = frozenset(TaskStatus(value) for value in data_api_tasks.ACTIVE_STATUS_VALUES)


def _statuses_blocking(new_status: TaskStatus) -> frozenset[TaskStatus]:
    """Current statuses from which an ordinary update to `new_status` is rejected.

    A terminal task may repeat its own status (for example to attach result data)
    but never switches to another one.
    """
    return TERMINAL_STATUSES - {new_status}


class TaskType(str, Enum):
    """Task type classification.

    ``RETIRED`` represents rows from removed workflows so historical records
    still list, cancel and delete through the task API.
    """

    RETIRED = "retired"
    SLIDES = "slides"
    RECORDING = "recording"
    SLIDES_AND_RECORDING = "slides_and_recording"
    NOTE_GENERATION = "note_generation"
    NOTE_ENRICHMENT = "note_enrichment"
    NOTE_STEP = "note_step"
    CHEATSHEET_GENERATION = "cheatsheet_generation"
    RELATION_EXTRACTION = "relation_extraction"
    TERM_EXTRACTION = "term_extraction"
    PLUGIN = "plugin"
    ACCOUNT_EXPORT = "account_export"
    PAPER_PARSE = "paper_parse"
    NOTE = "note"
    SHARED_NOTE = "shared_note"

    @classmethod
    def _missing_(cls, value: object) -> "TaskType | None":
        # Historical database values stay as stored and classify on read.
        if value == "textbook":
            return cls.RETIRED
        return None


class Task(BaseModel):
    """Task domain model."""

    id: str
    type: TaskType
    status: TaskStatus
    created_at: datetime
    updated_at: datetime
    clerk_user_id: str
    model: str
    original_filename: str
    short_id: str | None = None
    display_name: str | None = None
    result: dict[str, Any] | None = None
    error_message: str | None = None
    progress: int = 0
    current_step: str | None = None


# `result.execution.backend` value for work that runs inside an API request.
API_PROCESS_BACKEND = "api"


# Run declared by this process for each task it executes, keyed by task id. Celery
# prefork children, Lambda invocations and ECS tasks each run one task at a time, and
# parsing writes progress from thread pools where ContextVars do not propagate.
_HELD_RUNS: dict[str, str] = {}


def _execution_run_id(result: Any) -> str | None:
    execution = result.get("execution") if isinstance(result, dict) else None
    run_id = execution.get("run_id") if isinstance(execution, dict) else None
    return run_id if isinstance(run_id, str) and run_id else None


def _run_superseded(declared_run_id: str | None, result: Any) -> bool:
    stored_run_id = _execution_run_id(result)
    return bool(declared_run_id) and stored_run_id is not None and stored_run_id != declared_run_id


@contextmanager
def hold_run(task_ids: Iterable[str], run_id: str | None) -> Iterator[None]:
    """Declare that this process executes `task_ids` as `run_id` until the block exits.

    A missing `run_id` leaves the current declarations unchanged.
    """
    if not run_id:
        yield
        return
    ids = list(task_ids)
    previous = {task_id: _HELD_RUNS.get(task_id) for task_id in ids}
    for task_id in ids:
        _HELD_RUNS[task_id] = run_id
    try:
        yield
    finally:
        for task_id, previous_run_id in previous.items():
            if previous_run_id is None:
                _HELD_RUNS.pop(task_id, None)
            else:
                _HELD_RUNS[task_id] = previous_run_id


def is_superseded(task: Task) -> bool:
    """True when this process declared a run and the stored run is a different one."""
    return _run_superseded(_HELD_RUNS.get(task.id), task.result)


def _has_runtime_owner(job: TaskJob) -> bool:
    """True when dispatch recorded an execution backend outside the API process."""
    execution = job.result.get("execution") if isinstance(job.result, dict) else None
    backend = execution.get("backend") if isinstance(execution, dict) else None
    return bool(backend) and backend != API_PROCESS_BACKEND


class TaskService:
    """
    Task domain service backed by SQL (task_jobs).

    Design notes:
    - Stateless design for multi-container AWS deployments
    """

    @staticmethod
    def _is_data_api_runtime() -> bool:
        return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"

    @staticmethod
    def _data_api_row_to_task(row: dict) -> Task:
        def parse_dt(value):
            if isinstance(value, datetime):
                return value.replace(tzinfo=None) if value.tzinfo else value
            if isinstance(value, str) and value:
                return datetime.fromisoformat(value.replace("Z", "+00:00")).replace(tzinfo=None)
            return _get_utc_now()

        return Task(
            id=str(row["id"]),
            type=TaskType(str(row["type"])),
            status=TaskStatus(str(row["status"])),
            created_at=parse_dt(row.get("created_at")),
            updated_at=parse_dt(row.get("updated_at")),
            clerk_user_id=str(row["clerk_user_id"]),
            model=str(row.get("model") or ""),
            original_filename=str(row.get("original_filename") or ""),
            short_id=row.get("short_id"),
            display_name=row.get("display_name"),
            result=row.get("result"),
            error_message=row.get("error_message"),
            progress=int(row.get("progress") or 0),
            current_step=row.get("current_step"),
        )

    def _job_to_task(self, job: TaskJob) -> Task:
        """Convert database model to domain model."""
        return Task(
            id=job.id,
            type=TaskType(job.type),
            status=TaskStatus(job.status),
            created_at=job.created_at,
            updated_at=job.updated_at,
            clerk_user_id=job.clerk_user_id,
            model=job.model,
            original_filename=job.original_filename,
            short_id=job.short_id,
            display_name=job.display_name,
            result=job.result,
            error_message=job.error_message,
            progress=job.progress,
            current_step=job.current_step,
        )

    def create_task(
        self,
        task_type: TaskType,
        model: str,
        original_filename: str,
        clerk_user_id: str,
        short_id: str | None = None,
        *,
        task_id: str | None = None,
        result: dict[str, Any] | None = None,
    ) -> Task:
        """Create a new task with initial PENDING status and optional result in one write."""
        task_id = task_id or str(uuid.uuid4())
        now = _get_utc_now()

        if self._is_data_api_runtime():
            row = data_api_tasks.create_task(
                task_id=task_id,
                clerk_user_id=clerk_user_id,
                task_type=task_type.value,
                model=model,
                original_filename=original_filename,
                short_id=short_id,
                result=result,
            )
            return self._data_api_row_to_task(row)

        job = TaskJob(
            id=task_id,
            clerk_user_id=clerk_user_id,
            type=task_type.value,
            status=TaskStatus.PENDING.value,
            model=model,
            original_filename=original_filename,
            short_id=short_id,
            progress=0,
            result=result,
            created_at=now,
            updated_at=now,
        )

        with Session(engine) as session:
            session.add(job)
            session.commit()
            session.refresh(job)

        return self._job_to_task(job)

    def _normalize_task_id(self, task_id: Any) -> str | None:
        """
        Normalize task identifiers to string format.

        Handles edge cases from Celery chord callbacks where list/tuple
        may be passed instead of a single string ID.
        """
        if task_id is None:
            return None
        if isinstance(task_id, str):
            return task_id
        if isinstance(task_id, (list, tuple)):
            # Unwrap single-element lists/tuples
            return self._normalize_task_id(task_id[0]) if len(task_id) == 1 else None
        return str(task_id)

    def should_stop(self, task_id: str) -> bool:
        """Stop a deleted, cancelled, failed, timed out or superseded task.

        A temporary task-store read failure keeps the running job going; progress and final saves
        report storage health.
        """
        try:
            task = self.get_task(task_id, strict=True)
        except Exception:
            logger.warning("Could not read task %s to check cancellation", task_id, exc_info=True)
            return False
        if task is None:
            return True
        return (
            task.status in (TaskStatus.CANCELLED, TaskStatus.FAILED, TaskStatus.TIMED_OUT)
            or is_superseded(task)
        )

    def get_task(self, task_id: str, *, strict: bool = False) -> Task | None:
        """Get a task by ID; strict reads distinguish outages from missing rows."""
        if self._is_data_api_runtime():
            try:
                row = data_api_tasks.get_task(task_id)
                return None if row is None else self._data_api_row_to_task(row)
            except Exception as exc:
                if strict:
                    raise TaskStoreUnavailableError(str(exc) or "Task store unavailable") from exc
                return None
        normalized_id = self._normalize_task_id(task_id)
        if not normalized_id:
            return None

        try:
            with Session(engine) as session:
                job = session.get(TaskJob, normalized_id)
                if not job:
                    return None
                return self._job_to_task(job)
        except TaskStoreUnavailableError:
            raise
        except Exception as exc:
            if strict:
                raise TaskStoreUnavailableError(str(exc) or "Task store unavailable") from exc
            raise

    def update_task_status(
        self,
        task_id: str,
        status: TaskStatus,
        progress: int | None = None,
        result: dict[str, Any] | None = None,
        error_message: str | None = None,
        current_step: str | None = None,
    ) -> bool:
        """
        Update task status and optionally progress/result/error.

        Results are merged (not replaced) to preserve workflow metadata.
        Returns True when the update was applied. It returns False when the task
        does not exist or is already in a terminal state other than `status`; the
        rejection is logged and the stored task stays untouched.
        """
        return self._write_status(
            task_id,
            status,
            blocked=_statuses_blocking(status),
            progress=progress,
            result=result,
            error_message=error_message,
            current_step=current_step,
        )

    def reopen_task(
        self,
        task_id: str,
        *,
        status: TaskStatus = TaskStatus.PENDING,
        progress: int = 0,
        result: dict[str, Any] | None = None,
    ) -> bool:
        """Move a task out of any state (including a terminal one) for a new run.

        The write is unconditional; `transition_task` is the way to claim a task
        against concurrent callers. It clears the stored error and merges `result`.
        Returns False when the task does not exist.
        """
        return self._write_status(
            task_id,
            status,
            blocked=frozenset(),
            progress=progress,
            result=result,
            error_message=None,
            current_step=None,
        )

    def transition_task(
        self,
        task_id: str,
        from_status: TaskStatus,
        to_status: TaskStatus,
        *,
        progress: int | None = None,
        result: dict[str, Any] | None = None,
        current_step: str | None = None,
        model: str | None = None,
        transaction: Any | None = None,
    ) -> bool:
        """Move a task from exactly `from_status` to `to_status`; the check and the write are one step.

        Returns False when the task does not exist or is in any other status, so of two
        concurrent callers only one wins (a resumed paused task starts one run). With `transaction`
        (a SQLAlchemy `Session` or a Data API transaction) the move commits or rolls back with it.
        """
        return self._write_status(
            task_id,
            to_status,
            blocked=frozenset(TaskStatus) - {from_status},
            progress=progress,
            result=result,
            error_message=None,
            current_step=current_step,
            model=model,
            transaction=transaction,
        )

    def expire_task(self, task_id: str, *, idle: timedelta, error_message: str) -> bool:
        """Mark a pending or processing task whose worker reported nothing for `idle` as timed out.

        The check and the write are one step, so a worker that reports in between keeps its task.
        """
        return self._write_status(
            task_id,
            TaskStatus.TIMED_OUT,
            blocked=frozenset(TaskStatus) - {TaskStatus.PENDING, TaskStatus.PROCESSING},
            progress=None,
            result=None,
            error_message=error_message,
            current_step=None,
            idle=idle,
        )

    def _write_status(
        self,
        task_id: str,
        status: TaskStatus,
        *,
        blocked: frozenset[TaskStatus],
        progress: int | None,
        result: dict[str, Any] | None,
        error_message: str | None,
        current_step: str | None,
        model: str | None = None,
        idle: timedelta | None = None,
        transaction: Any | None = None,
    ) -> bool:
        normalized_id = self._normalize_task_id(task_id)
        if not normalized_id:
            return False

        declared_run_id = _HELD_RUNS.get(normalized_id)

        if self._is_data_api_runtime():
            if error_message is not None and len(error_message) > 2048:
                error_message = error_message[:2045] + "..."
            row = data_api_tasks.update_task_status(
                normalized_id,
                status.value,
                progress=progress,
                current_step=current_step,
                error_message=error_message,
                result=result,
                model=model,
                run_id=declared_run_id,
                blocked_statuses=sorted(item.value for item in blocked),
                idle_seconds=None if idle is None else idle.total_seconds(),
                transaction=transaction,
            )
            if row is not None:
                return True
            existing = data_api_tasks.get_task(normalized_id)
            if existing is not None:
                stored_result = existing.get("result")
                if _run_superseded(declared_run_id, stored_result):
                    self._log_rejected_superseded_update(
                        normalized_id,
                        declared_run_id,
                        _execution_run_id(stored_result),
                        status,
                    )
                elif existing["status"] in {item.value for item in blocked}:
                    self._log_rejected_update(normalized_id, str(existing["status"]), status)
            return False

        now = _get_utc_now()

        with joined_session(transaction, engine) as session:
            # Lock the row so the run and terminal-state checks and the write are one step.
            job = session.get(TaskJob, normalized_id, with_for_update=True)
            if not job:
                return False

            if _run_superseded(declared_run_id, job.result):
                self._log_rejected_superseded_update(
                    normalized_id,
                    declared_run_id,
                    _execution_run_id(job.result),
                    status,
                )
                return False
            if job.status in {item.value for item in blocked}:
                self._log_rejected_update(normalized_id, job.status, status)
                return False
            if idle is not None and job.updated_at > now - idle:
                return False

            job.status = status.value
            job.updated_at = now

            if progress is not None:
                job.progress = progress

            if current_step is not None:
                job.current_step = current_step

            if model is not None:
                job.model = model

            if result is not None:
                # Merge dict results to preserve existing metadata
                if isinstance(job.result, dict) and isinstance(result, dict):
                    job.result = {**job.result, **result}
                else:
                    job.result = result

            if error_message is not None:
                # Truncate to fit DB column (VARCHAR(2048)) to avoid StringDataRightTruncation
                _MAX_ERROR_MESSAGE_LEN = 2048
                if len(error_message) > _MAX_ERROR_MESSAGE_LEN:
                    job.error_message = error_message[: _MAX_ERROR_MESSAGE_LEN - 3] + "..."
                else:
                    job.error_message = error_message
            elif status != TaskStatus.FAILED:
                job.error_message = None

            session.add(job)
            return True

    @staticmethod
    def _log_rejected_superseded_update(
        task_id: str,
        declared_run_id: str | None,
        stored_run_id: str | None,
        attempted: TaskStatus,
    ) -> None:
        logger.warning(
            "Rejected task status update: task %s run %s was superseded by run %s, attempted %s",
            task_id,
            declared_run_id,
            stored_run_id,
            attempted.value,
            extra={
                "event_domain": "task",
                "event_action": "status_update",
                "event_outcome": "rejected",
                "task_id": task_id,
                "attempted_status": attempted.value,
                "declared_run_id": declared_run_id,
                "stored_run_id": stored_run_id,
                "reason": "superseded_run",
            },
        )

    @staticmethod
    def _log_rejected_update(task_id: str, current_status: str, attempted: TaskStatus) -> None:
        logger.warning(
            "Rejected task status update: task %s is %s, attempted %s",
            task_id,
            current_status,
            attempted.value,
            extra={
                "event_domain": "task",
                "event_action": "status_update",
                "event_outcome": "rejected",
                "task_id": task_id,
                "current_status": current_status,
                "attempted_status": attempted.value,
            },
        )

    def get_all_tasks(self, clerk_user_id: str | None = None) -> dict[str, Task]:
        """Get all tasks, optionally filtered by user."""
        if self._is_data_api_runtime():
            if not clerk_user_id:
                return {}
            rows = data_api_tasks.list_tasks(clerk_user_id)
            return {str(row["id"]): self._data_api_row_to_task(row) for row in rows}
        with Session(engine) as session:
            stmt = select(TaskJob)
            if clerk_user_id:
                stmt = stmt.where(TaskJob.clerk_user_id == clerk_user_id)
            jobs = session.exec(stmt).all()
            return {job.id: self._job_to_task(job) for job in jobs}

    def get_active_tasks(self, clerk_user_id: str) -> dict[str, Task]:
        """Get recoverable tasks for a user.

        Returns tasks that are either still running (pending/processing)
        or recently failed, so the frontend can restore progress bars
        and error states after page refresh.

        Running and failed tasks count only when created within the last 24 hours (to avoid
        recovering zombie tasks from crashed workers); a task paused as `awaiting_outline_review`
        has no executor and is returned for as long as it exists.
        """
        if self._is_data_api_runtime():
            rows = data_api_tasks.list_active_tasks(clerk_user_id)
            return {str(row["id"]): self._data_api_row_to_task(row) for row in rows}
        windowed_statuses = [
            status.value
            for status in (*ACTIVE_STATUSES, TaskStatus.FAILED)
            if status is not TaskStatus.AWAITING_OUTLINE_REVIEW
        ]
        cutoff = _get_utc_now() - timedelta(hours=data_api_tasks.RECOVERY_WINDOW_HOURS)
        with Session(engine) as session:
            stmt = select(TaskJob).where(
                TaskJob.clerk_user_id == clerk_user_id,
                or_(
                    TaskJob.status == TaskStatus.AWAITING_OUTLINE_REVIEW.value,
                    and_(col(TaskJob.status).in_(windowed_statuses), TaskJob.created_at >= cutoff),
                ),
            )
            jobs = session.exec(stmt).all()
            return {job.id: self._job_to_task(job) for job in jobs}

    def get_tasks_by_folder(self, task_folder: str, clerk_user_id: str, task_type: TaskType) -> list[Task]:
        """Include completed tasks so a note can report warnings after processing finishes."""
        if self._is_data_api_runtime():
            rows = data_api_tasks.list_tasks_by_folder(clerk_user_id, task_folder, task_type.value)
            return [self._data_api_row_to_task(row) for row in rows]

        with Session(engine) as session:
            stmt = (
                select(TaskJob)
                .where(
                    TaskJob.clerk_user_id == clerk_user_id,
                    TaskJob.short_id == task_folder,
                    TaskJob.type == task_type.value,
                )
                .order_by(col(TaskJob.created_at).desc())
            )
            return [self._job_to_task(job) for job in session.exec(stmt)]

    def get_incomplete_tasks_by_folder(
        self,
        task_folder: str,
        clerk_user_id: str,
        exclude_task_id: str | None = None,
        task_types: list[TaskType] | None = None,
    ) -> list[Task]:
        """Return unfinished tasks sharing the same short_id/task folder, without the recovery window."""
        if self._is_data_api_runtime():
            rows = data_api_tasks.list_incomplete_tasks_by_folder(clerk_user_id, task_folder)
            tasks = [self._data_api_row_to_task(row) for row in rows]
        else:
            active_statuses = [status.value for status in ACTIVE_STATUSES]
            with Session(engine) as session:
                stmt = select(TaskJob).where(
                    TaskJob.short_id == task_folder,
                    TaskJob.clerk_user_id == clerk_user_id,
                    TaskJob.status.in_(active_statuses),
                )
                jobs = session.exec(stmt).all()
                tasks = [self._job_to_task(job) for job in jobs]
        if exclude_task_id:
            tasks = [task for task in tasks if task.id != exclude_task_id]
        if task_types:
            allowed = set(task_types)
            tasks = [task for task in tasks if task.type in allowed]
        return tasks

    def tasks_exist_for_folder(self, task_folder: str, clerk_user_id: str) -> bool:
        """Check if any task records exist for a folder (any status)."""
        if self._is_data_api_runtime():
            return data_api_tasks.tasks_exist_for_folder(task_folder, clerk_user_id)
        with Session(engine) as session:
            stmt = select(TaskJob).where(
                TaskJob.short_id == task_folder,
                TaskJob.clerk_user_id == clerk_user_id,
            )
            return session.exec(stmt).first() is not None

    def delete_tasks_by_folder(
        self,
        task_folder: str,
        clerk_user_id: str,
        *,
        task_types: Sequence[TaskType] | None = None,
    ) -> int:
        """Hard-delete task records for a folder, limited to `task_types` when given.

        Called by the worker after file cleanup is complete so cancelled
        rows do not accumulate in the database indefinitely.
        Returns the number of rows deleted.
        """
        if task_types is not None:
            type_values = [task_type.value for task_type in task_types]
            if not type_values:
                return 0
        else:
            type_values = None
        if self._is_data_api_runtime():
            return data_api_tasks.delete_tasks_by_folder(
                task_folder, clerk_user_id, task_types=type_values
            )
        with Session(engine) as session:
            stmt = select(TaskJob).where(
                TaskJob.short_id == task_folder,
                TaskJob.clerk_user_id == clerk_user_id,
            )
            if type_values is not None:
                stmt = stmt.where(col(TaskJob.type).in_(type_values))
            jobs = session.exec(stmt).all()
            for job in jobs:
                session.delete(job)
            session.commit()
            return len(jobs)

    def fail_api_process_tasks(self) -> int:
        """Mark active tasks that ran inside the restarted API process as FAILED.

        Tasks run by Celery, Lambda or ECS record `result.execution.backend` when
        they are dispatched, and those runtimes outlive an API restart, so they are
        left alone. An active task without that record was executed in the API
        process itself (background tasks, SSE note generation, an upload request
        still in flight), and its executor is gone. Marking it failed lets the
        frontend show an error with a retry button instead of a stuck progress bar.

        Returns the number of tasks failed.
        """
        from sqlalchemy.exc import ProgrammingError

        active_statuses = [
            TaskStatus.UPLOADING.value,
            TaskStatus.PENDING.value,
            TaskStatus.PROCESSING.value,
            TaskStatus.GENERATING_GRID.value,
        ]
        now = _get_utc_now()

        with Session(engine) as session:
            try:
                # Row locks keep a task that finishes meanwhile from being overwritten.
                stmt = select(TaskJob).where(TaskJob.status.in_(active_statuses)).with_for_update()
                jobs = session.exec(stmt).all()
            except ProgrammingError as e:
                # Only suppress "table not found" — re-raise other SQL errors
                err_msg = str(e.orig).lower() if e.orig else str(e).lower()
                if "does not exist" in err_msg or "no such table" in err_msg:
                    return 0
                raise

            orphaned = [job for job in jobs if not _has_runtime_owner(job)]
            for job in orphaned:
                job.status = TaskStatus.FAILED.value
                job.error_message = "Task interrupted — server restarted. Please retry."
                job.updated_at = now
                session.add(job)

            session.commit()
            return len(orphaned)

    def cancel_superseded_note_tasks(self, short_id: str, clerk_user_id: str) -> int:
        """Cancel FAILED and outline-review-waiting note_generation tasks for a short_id.

        Called before creating a new note_generation task so that the old task
        does not persist in get_active_tasks() and keep showing an error bar or a
        review prompt after the new run starts.

        Returns the number of tasks cancelled.
        """
        if self._is_data_api_runtime():
            return data_api_tasks.cancel_superseded_note_tasks(short_id, clerk_user_id)
        with Session(engine) as session:
            stmt = select(TaskJob).where(
                TaskJob.short_id == short_id,
                TaskJob.clerk_user_id == clerk_user_id,
                TaskJob.type == TaskType.NOTE_GENERATION.value,
                col(TaskJob.status).in_([TaskStatus.FAILED.value, TaskStatus.AWAITING_OUTLINE_REVIEW.value]),
            )
            jobs = session.exec(stmt).all()
            now = _get_utc_now()
            for job in jobs:
                job.status = TaskStatus.CANCELLED.value
                job.updated_at = now
                session.add(job)
            session.commit()
            return len(jobs)


# Backwards-compatible alias (some modules still import TaskManager)
TaskManager = TaskService

# Global task service instance (kept as `task_manager` for compatibility)
task_manager = TaskService()
