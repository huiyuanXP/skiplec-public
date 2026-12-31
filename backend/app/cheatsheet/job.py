"""The ``cheatsheet_generation`` job: write and store one cheat sheet for a queued task.

Inputs come from the task's ``result.workflow`` (``scope_type``, ``scope_id``, ``model``,
``provider``, ``sheet_id``) written by ``tasks.start_generation``. The body is the single entry
that Celery, ECS one-off containers and Lambda all run. One worker holds the task lock at a
time, and a redelivered message finds the sheet stored under the fixed sheet id or the paid
reply kept on the task and only completes the task. The model reply is saved on the task
before the sheet is written, so a failed write or a killed worker reuses it instead of paying
again; finishing the task clears it. Progress and the outcome go through
``task_manager.update_task_status``; a failure marks the task FAILED with the reason and
leaves no stored sheet.
"""

from __future__ import annotations

from dataclasses import asdict
from datetime import datetime, timezone
from typing import Any

from app.auth.dependencies import CurrentUser
from app.cheatsheet.artifacts import SheetArtifacts, SheetMeta, new_sheet_id
from app.cheatsheet.service import (
    CheatSheetService,
    EmptyScopeError,
    GenerationError,
    Scope,
    ScopeNotFoundError,
    ScopeType,
)
from app.core.errors import capture_error
from app.document_parsing.helpers import get_username_by_clerk_id
from app.document_parsing.task_service import TERMINAL_STATUSES, Task, TaskStatus, TaskType, task_manager
from app.gateway.errors import AgentProviderError, GatewayNotFoundError
from app.kernel.artifacts import FileArtifactError
from app.kernel.note_source import UserNoteSource
from app.llm.endpoint_config_service import EndpointNotFoundError
from app.persistence.locking import held_lock
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError

logger = get_logger(__name__)

# The task result keeps the paid reply until the sheet is stored and the task completes.
PAID_REPLY_KEY = "paid_reply"


class _Stopped(Exception):
    """The task left PROCESSING (for example it was cancelled) while the worker ran."""


def paid_reply_payload(meta: SheetMeta, markdown: str) -> dict[str, Any]:
    return {"meta": asdict(meta), "markdown": markdown}


def paid_reply_of(task: Task) -> tuple[SheetMeta, str] | None:
    """The reply an earlier delivery paid for and kept on the task, when present."""
    stored = (task.result or {}).get(PAID_REPLY_KEY)
    if not isinstance(stored, dict):
        return None
    meta, markdown = stored.get("meta"), stored.get("markdown")
    if not isinstance(meta, dict) or not isinstance(markdown, str) or not markdown.strip():
        return None
    try:
        return SheetMeta(**meta), markdown
    except TypeError:
        return None


# Failures the user can act on carry their own message; anything else gets a generic one.
_USER_FACING = (
    ScopeNotFoundError,
    EmptyScopeError,
    GenerationError,
    AgentProviderError,
    EndpointNotFoundError,
    GatewayNotFoundError,
)


def _build_service(clerk_user_id: str, username: str) -> CheatSheetService:
    from app.learning.knowledge_backend import get_knowledge_store

    return CheatSheetService(
        knowledge=get_knowledge_store(),
        notes=UserNoteSource(CurrentUser(clerk_user_id=clerk_user_id, username=username, role=""), strict=True),
        artifacts=SheetArtifacts(username),
    )


def _failure_message(exc: Exception) -> str:
    if isinstance(exc, ScopeNotFoundError):
        return "Note or course not found"
    if isinstance(exc, _USER_FACING):
        return str(exc)[:1000]
    if isinstance(exc, (FileArtifactError, StorageReadError)):
        return "Cheat sheet storage is temporarily unavailable"
    return "Cheat sheet generation failed"


def _complete(task_id: str, scope: Scope, meta: SheetMeta) -> None:
    task_manager.update_task_status(
        task_id,
        TaskStatus.COMPLETED,
        progress=100,
        current_step="completed",
        result={
            "sheet_id": meta.id,
            "title": meta.title,
            "scope_type": scope.type.value,
            "scope_id": scope.id,
            "total_tokens": meta.total_tokens,
            PAID_REPLY_KEY: None,
        },
    )


def _task(task_id: str) -> Task:
    task = task_manager.get_task(task_id)
    if not task or task.type != TaskType.CHEATSHEET_GENERATION:
        raise RuntimeError(f"Task {task_id} is not a cheat sheet task")
    return task


def run_cheatsheet_generation(task_id: str) -> None:
    task = _task(task_id)
    if task.status in TERMINAL_STATUSES:
        return
    # A redelivered message waits for the live worker, then sees the finished task and stops.
    with held_lock(f"cheatsheet-task:{task_id}"):
        task = _task(task_id)
        if task.status in TERMINAL_STATUSES:
            return
        _run_task(task)


def _run_task(task: Task) -> None:
    task_id = task.id
    workflow = dict((task.result or {}).get("workflow") or {})
    username = get_username_by_clerk_id(task.clerk_user_id)
    try:
        scope = Scope(ScopeType(workflow["scope_type"]), workflow["scope_id"])
    except (KeyError, ValueError):
        scope = None
    if not username or scope is None:
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message="Task owner or scope not found")
        return

    paid = paid_reply_of(task)
    sheet_id = workflow.get("sheet_id")
    if not isinstance(sheet_id, str) or not sheet_id:
        sheet_id = paid[0].id if paid is not None else new_sheet_id(datetime.now(timezone.utc))
        workflow["sheet_id"] = sheet_id
        if not task_manager.update_task_status(task_id, TaskStatus.PROCESSING, result={"workflow": workflow}):
            logger.info("Cheat sheet task %s stopped before it could store a sheet id", task_id)
            return

    model = workflow.get("model") or task.model
    provider = workflow.get("provider", "")
    artifacts = SheetArtifacts(username)

    def progress(step: str, pct: int) -> None:
        # The status entry refuses writes on a finished task: the worker stops before it stores.
        if not task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=pct, current_step=step):
            raise _Stopped()

    def before_save(meta: SheetMeta, markdown: str) -> None:
        # Keep the reply before writing so a retry stores it without paying the model again.
        if not task_manager.update_task_status(
            task_id,
            TaskStatus.PROCESSING,
            result={PAID_REPLY_KEY: paid_reply_payload(meta, markdown)},
        ):
            raise _Stopped()

    try:
        progress("starting", 1)
        meta, markdown = artifacts.read_strict(sheet_id)
        if meta is not None and markdown is not None:
            logger.info("Cheat sheet task %s reuses the stored sheet %s", task_id, sheet_id)
            _complete(task_id, scope, meta)
            return
        if paid is not None:
            stored_meta, stored_markdown = paid
            logger.info("Cheat sheet task %s stores the paid reply for sheet %s", task_id, stored_meta.id)
            artifacts.save(stored_meta, stored_markdown)
            _complete(task_id, scope, stored_meta)
            return
        sheet = _build_service(task.clerk_user_id, username).generate(
            task.clerk_user_id,
            scope,
            model=model,
            provider=provider,
            task_id=task_id,
            sheet_id=sheet_id,
            on_progress=progress,
            before_save=before_save,
        )
    except _Stopped:
        logger.info("Cheat sheet task %s stopped: it is no longer running", task_id)
        return
    except Exception as exc:
        if isinstance(exc, _USER_FACING):
            logger.warning("Cheat sheet task %s failed: %s", task_id, exc)
        else:
            capture_error(exc, context="cheatsheet-generation")
            logger.error("Cheat sheet task %s failed", task_id, exc_info=True)
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=_failure_message(exc))
        return
    _complete(task_id, scope, sheet.meta)
