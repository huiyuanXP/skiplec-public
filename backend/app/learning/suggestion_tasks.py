"""Queue a knowledge-point suggestion scan for one note as a `term_extraction` task.

A scan is one task per note and the task row is the duplicate guard: while a scan of a note is
running, asking again returns that task. The scan row is created before the first dispatch, so a
failed dispatch can be retried when the note is opened again without charging for old notes.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import timedelta
from typing import Any, Literal

from app.auth.dependencies import CurrentUser
from app.core.config import settings
from app.core.errors import capture_error
from app.document_parsing.execution import dispatch_term_extraction
from app.document_parsing.helpers import (
    USER_NOTE_GENERATION_MODELS,
    saved_writer_selections,
    validate_user_model_access,
)
from app.document_parsing.run_liveness import settle_lost_run
from app.document_parsing.task_service import Task, TaskStatus, TaskType, task_manager
from app.kernel.note_source import UserNoteSource
from app.learning import knowledge_backend
from app.learning.suggestions import NoteScan
from app.learning.term_extraction import new_chunks, split_blocks
from app.llm import profile_store
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.llm.model_defaults_service import resolve_model_default
from app.notes.routes import list_user_notes
from app.persistence.locking import NamedLockTimeout, named_lock
from app.persistence.task_jobs import RECOVERY_WINDOW_HOURS
from app.shared.logger import get_logger

logger = get_logger(__name__)

QUEUE_WINDOW = timedelta(hours=RECOVERY_WINDOW_HOURS)
LOST_AFTER = timedelta(minutes=30)
LOST_MESSAGE = "The suggestion scan stopped responding. Try again."
START_LOCK_SECONDS = 5
MAX_CONSECUTIVE_FAILURES = 3
_RUNNING = (TaskStatus.PENDING, TaskStatus.PROCESSING)


class NoteNotFoundError(LookupError):
    """The user has no Markdown or HTML note with this task id."""


@dataclass(frozen=True)
class ScanStatus:
    state: Literal["idle", "running", "off"]
    job_id: str | None = None
    error: str | None = None


def expire_lost(task: Task) -> Task:
    """Expire an overdue queue entry or a worker whose Celery run is gone."""
    if task.type is not TaskType.TERM_EXTRACTION or task.status not in _RUNNING:
        return task
    current = settle_lost_run(task)
    if current.status not in _RUNNING:
        return current
    task = current
    idle = LOST_AFTER
    if task.status is TaskStatus.PENDING:
        deadline = task.created_at + QUEUE_WINDOW
        idle = max(timedelta(), min(QUEUE_WINDOW, deadline - task.updated_at))
    if not task_manager.expire_task(task.id, idle=idle, error_message=LOST_MESSAGE):
        return task
    return task_manager.get_task(task.id) or task


def find_in_flight(user: str, note_id: str) -> Task | None:
    for task in task_manager.get_active_tasks(user).values():
        workflow = (task.result or {}).get("workflow") or {}
        if (
            task.type is TaskType.TERM_EXTRACTION
            and workflow.get("note_id") == note_id
            and (current := expire_lost(task)).status in _RUNNING
        ):
            return current
    return None


def _note_kind(user: CurrentUser, task_id: str) -> str | None:
    for item in list_user_notes(user):
        if item.task_id == task_id:
            return item.note_type
    return None


def read_markdown_note(user: CurrentUser, task_id: str):
    """The saved Markdown note, or None when it is missing, trashed or HTML."""
    return UserNoteSource(user, strict=True).note(task_id)


def pending_mapping(value: Any) -> dict[str, Any]:
    return dict(value) if isinstance(value, Mapping) else {}


def failure_count(pending: Any) -> int:
    raw = pending_mapping(pending).get("failures", 0)
    return raw if isinstance(raw, int) and not isinstance(raw, bool) and raw > 0 else 0


def disable_suggestions(user_id: str, task_id: str) -> None:
    knowledge_backend.get_suggestion_store().set_enabled(user_id, task_id, False)


def suggestions_enabled(user_id: str, task_id: str) -> bool:
    return knowledge_backend.get_suggestion_store().enabled(user_id, task_id)


def ensure_scan(user: str, task_id: str) -> NoteScan:
    """Mark a changed note for scanning, keeping paid replies when resetting failures."""
    scan = knowledge_backend.get_suggestion_store().scan(user, task_id)
    return _mark_changed(user, task_id, scan)


def _mark_changed(user: str, task_id: str, scan: NoteScan | None) -> NoteScan:
    if scan is None:
        knowledge_backend.get_suggestion_store().save_pending(user, task_id, {})
        return NoteScan(pending={})
    pending = pending_mapping(scan.pending)
    if "failures" in pending:
        del pending["failures"]
        knowledge_backend.get_suggestion_store().save_pending(user, task_id, pending)
        return replace(scan, pending=pending)
    return scan


def _negative_balance(user: CurrentUser) -> bool:
    if settings.is_local_mode:
        return False
    from app.billing.token_service import TokenService

    balance = TokenService().get_account_balance(user.clerk_user_id)
    return balance is None or balance < 0


def _scan_model(user: CurrentUser, task_id: str) -> tuple[str, str]:
    saved_profile = profile_store.list_purpose_defaults(user.clerk_user_id).get("knowledge_suggestion")
    selections = [] if saved_profile else saved_writer_selections(task_id, user.clerk_user_id)
    if selections:
        model, source = selections[0]
    else:
        resolved = resolve_model_default(
            user.clerk_user_id, user.username, "knowledge_suggestion", role=user.effective_role
        )
        model = resolved.model or USER_NOTE_GENERATION_MODELS[0]["id"]
        source = resolved.endpoint_id
    provider = resolve_endpoint_for_dispatch(user.clerk_user_id, source, model)
    validate_user_model_access(user.effective_role, model, "note_generation", provider)
    return model, provider


def _latest_term_extraction_error(user: str, note_id: str) -> str | None:
    latest: Task | None = None
    for task in task_manager.get_all_tasks(user).values():
        workflow = (task.result or {}).get("workflow") or {}
        if task.type is not TaskType.TERM_EXTRACTION or workflow.get("note_id") != note_id:
            continue
        if latest is None or task.created_at > latest.created_at:
            latest = task
    return latest.error_message if latest else None


def request_scan(user: CurrentUser, task_id: str, *, changed: bool, enable: bool = False) -> ScanStatus:
    """Start a suggestion scan for a note when it has work, or return the one already running."""
    kind = _note_kind(user, task_id)
    if kind is None:
        raise NoteNotFoundError(task_id)
    if kind != "markdown":
        return ScanStatus("idle")
    store = knowledge_backend.get_suggestion_store()
    if enable:
        store.set_enabled(user.clerk_user_id, task_id, True)
        changed = True
    scan = store.scan(user.clerk_user_id, task_id)
    if scan is not None and not scan.enabled:
        return ScanStatus("off")
    if changed:
        scan = _mark_changed(user.clerk_user_id, task_id, scan)
    if scan is None:
        return ScanStatus("idle")
    if failure_count(scan.pending) >= MAX_CONSECUTIVE_FAILURES:
        return ScanStatus("idle", error=_latest_term_extraction_error(user.clerk_user_id, task_id))
    running = find_in_flight(user.clerk_user_id, task_id)
    if running is not None:
        return ScanStatus("running", running.id)
    note = read_markdown_note(user, task_id)
    if note is None:
        raise NoteNotFoundError(task_id)
    blocks = split_blocks(note.text)
    store.refresh_meanings(user.clerk_user_id, task_id, [block.digest for block in blocks])
    chunks = new_chunks(blocks, scan.seen)
    if not chunks and not scan.pending:
        return ScanStatus("idle")
    if _negative_balance(user):
        return ScanStatus("idle")
    model, provider = _scan_model(user, task_id)
    try:
        with named_lock(
            f"note-scan:{user.clerk_user_id}:{task_id}", timeout=START_LOCK_SECONDS
        ):
            running = find_in_flight(user.clerk_user_id, task_id)
            if running is not None:
                return ScanStatus("running", running.id)
            task = task_manager.create_task(
                task_type=TaskType.TERM_EXTRACTION,
                model=model,
                original_filename=f"Suggestions for note {task_id}"[:200],
                clerk_user_id=user.clerk_user_id,
                result={"workflow": {"note_id": task_id, "model": model, "provider": provider}},
            )
            try:
                dispatch_term_extraction(task_id=task.id)
            except Exception as exc:
                capture_error(exc, context="term-extraction-dispatch")
                logger.warning(
                    "Could not dispatch term extraction task %s",
                    task.id,
                    extra={
                        "event_domain": "learning",
                        "event_action": "term_extraction_dispatch",
                        "event_outcome": "failure",
                    },
                )
                task_manager.update_task_status(
                    task.id, TaskStatus.FAILED, error_message=str(exc)[:500]
                )
                return ScanStatus("idle")
    except NamedLockTimeout:
        logger.warning(
            "Timed out waiting to start term extraction for note %s",
            task_id,
            extra={
                "event_domain": "learning",
                "event_action": "term_extraction_start",
                "event_outcome": "deferred",
            },
        )
        return ScanStatus("idle")
    return ScanStatus("running", task.id)
