"""The ``paper_parse`` worker: call MinerU through the gateway and store the artifacts.

Progress steps are `uploading`, `parsing`, `saving`, `completed`. A failure writes
the reason to the task and to the paper metadata so the library can show it and
offer a retry. The gateway records the parse under the `paper_parse` purpose.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

from app.core.config import settings
from app.core.errors import capture_error
from app.document_parsing.execution import job_write_context
from app.document_parsing.helpers import get_username_by_clerk_id
from app.document_parsing.task_service import (
    TERMINAL_STATUSES,
    Task,
    TaskStatus,
    TaskStoreUnavailableError,
    TaskType,
    task_manager,
)
from app.gateway.billing import CallAttribution
from app.gateway.errors import EndpointNotConfiguredError, GatewayError
from app.kernel.artifacts import write_context
from app.kernel.projection_locks import paid_stage_lock
from app.shared.logger import get_logger
from app.shared.stage_inputs import input_sha256

from .mineru_client import (
    MinerUClient,
    MinerUError,
    MinerUNotConfiguredError,
)
from .storage_service import (
    PaperReaderStorageError,
    complete_paper_reader_parse,
    delete_paper_parse_checkpoint,
    get_document_metadata,
    is_paper_reader_document,
    locked_paper_parse,
    paper_reader_document_files_exist,
    parse_mineru_payload,
    read_paper_parse_checkpoint,
    read_paper_parse_input,
    resolve_document_dir,
    update_paper_parse_state,
    write_paper_parse_checkpoint,
)

logger = get_logger(__name__)

# A pending/processing parse older than this has lost its worker (hard timeout,
# OOM or killed process) and is reconciled to timed_out by status, upload or retry.
STALE_PAPER_PARSE_TIMEOUT_SECONDS = 30 * 60
_ACTIVE_PARSE_STATUSES = (TaskStatus.UPLOADING, TaskStatus.PENDING, TaskStatus.PROCESSING)


def validate_paper_parse_timeout_order() -> None:
    """Enforce MinerU parse-flow deadline < one-off timeout < stale reconciliation timeout.

    The MinerU deadline covers upload, polling and download and has to return
    control to the worker so it can record the failure; the one-off hard timeout
    has to stop the worker before stale reconciliation treats a live task as
    lost; only after the one-off deadline may stale reconciliation mark the
    parse timed_out and release the parse lock.
    """
    poll = settings.MINERU_POLL_TIMEOUT_SECONDS
    oneoff = settings.ONEOFF_TASK_TIMEOUT_SECONDS
    stale = STALE_PAPER_PARSE_TIMEOUT_SECONDS
    if not (0 < poll < oneoff < stale):
        raise RuntimeError(
            "Paper parse timeouts must satisfy 0 < MINERU_POLL_TIMEOUT_SECONDS "
            f"({poll:g}) < ONEOFF_TASK_TIMEOUT_SECONDS ({oneoff:g}) "
            f"< STALE_PAPER_PARSE_TIMEOUT_SECONDS ({stale:g})"
        )


class _Stopped(Exception):
    """The task left PROCESSING while the worker ran."""


def _read_task(task_id: str) -> Task | None:
    try:
        return task_manager.get_task(task_id, strict=True)
    except TaskStoreUnavailableError:
        raise
    except Exception as exc:
        raise TaskStoreUnavailableError(str(exc) or "Task store unavailable") from exc


def _write_task_status(*args, **kwargs) -> bool:
    try:
        return task_manager.update_task_status(*args, **kwargs)
    except TaskStoreUnavailableError:
        raise
    except Exception as exc:
        raise TaskStoreUnavailableError(str(exc) or "Task store unavailable") from exc


def _task_terminal_or_missing(task_id: str) -> bool:
    current = _read_task(task_id)
    return current is None or current.status in TERMINAL_STATUSES


def _workflow(task: Task) -> dict:
    return (task.result or {}).get("workflow") or {}


def _failure_message(exc: Exception) -> str:
    if isinstance(exc, (MinerUNotConfiguredError, EndpointNotConfiguredError)):
        return "MinerU 未配置"
    if isinstance(exc, (MinerUError, PaperReaderStorageError)):
        return str(exc)[:1000]
    if isinstance(exc, FileNotFoundError):
        return "Paper document not found"
    detail = str(exc).strip()
    return f"Paper parsing failed: {detail[:500]}" if detail else "Paper parsing failed"


def _task_document_context(task: Task) -> tuple[str | None, str | None]:
    workflow = _workflow(task)
    document_id = str(workflow.get("document_id") or task.short_id or "") or None
    username = str(workflow.get("username") or "") or get_username_by_clerk_id(task.clerk_user_id)
    return username or None, document_id


def _task_pages(task: Task, fallback: int = 1) -> int:
    result = task.result if isinstance(task.result, dict) else {}
    try:
        pages = int(result.get("pages") or fallback)
    except (TypeError, ValueError):
        pages = fallback
    return max(1, pages)


def is_stale_paper_parse_task(task: Task, *, now: datetime | None = None) -> bool:
    """Whether an active parse task has not updated within the worker-loss window."""
    if task.status not in _ACTIVE_PARSE_STATUSES:
        return False
    reference = task.updated_at or task.created_at
    if reference is None:
        return False
    if reference.tzinfo is None:
        reference = reference.replace(tzinfo=timezone.utc)
    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    return current - reference >= timedelta(seconds=STALE_PAPER_PARSE_TIMEOUT_SECONDS)


def _terminal_failure_message(task: Task) -> str:
    if task.error_message:
        return str(task.error_message)[:1000]
    if task.status is TaskStatus.TIMED_OUT:
        return "Task timed out"
    if task.status is TaskStatus.CANCELLED:
        return "Paper parsing cancelled"
    return "Paper parsing failed"


def _write_failure_metadata(username: str, document_id: str, task_id: str, message: str) -> None:
    metadata = get_document_metadata(username, document_id)
    if metadata.get("parse_status") == "completed" and metadata.get("parse_task_id") == task_id:
        logger.warning(
            "Paper parse task %s failed after its artifacts completed; keeping completed metadata",
            task_id,
        )
        return
    if metadata.get("parse_task_id") not in (None, task_id):
        logger.warning(
            "Paper parse task %s failed after a newer task took over the paper; keeping current metadata",
            task_id,
        )
        return
    update_paper_parse_state(
        username,
        document_id,
        status="failed",
        error=message,
        parse_task_id=task_id,
    )


def _reconcile_failed_terminal_task(task: Task) -> None:
    username, document_id = _task_document_context(task)
    if not username or not document_id:
        return
    try:
        with locked_paper_parse(username, document_id):
            _write_failure_metadata(username, document_id, task.id, _terminal_failure_message(task))
    except FileNotFoundError:
        pass
    except Exception:
        logger.warning("Could not reconcile terminal parse state on paper %s", document_id, exc_info=True)


def _mark_completed(
    task_id: str,
    document_id: str,
    *,
    pdf_file_name: str,
    json_file_name: str,
    pages: int,
) -> bool:
    result = {
        "document_id": document_id,
        "parse_status": "completed",
        "pages": max(1, pages),
        "pdf_file_name": pdf_file_name,
        "json_file_name": json_file_name,
    }
    return _write_task_status(
        task_id,
        TaskStatus.COMPLETED,
        progress=100,
        current_step="completed",
        result=result,
    )


def _fail_task(task_id: str, username: str | None, document_id: str | None, message: str) -> None:
    if not username or not document_id:
        _write_task_status(task_id, TaskStatus.FAILED, error_message=message)
        return
    try:
        with locked_paper_parse(username, document_id):
            if not _write_task_status(task_id, TaskStatus.FAILED, error_message=message):
                return
            _write_failure_metadata(username, document_id, task_id, message)
    except FileNotFoundError:
        pass
    except TaskStoreUnavailableError:
        raise
    except Exception:
        logger.warning("Could not persist parse failure on paper %s", document_id, exc_info=True)


def cancel_paper_parse_task(task_id: str) -> bool:
    """Cancel a paper parse task and mark its paper failed under the paper parse lock."""
    task = _read_task(task_id)
    if not task or task.type is not TaskType.PAPER_PARSE:
        return _write_task_status(task_id, TaskStatus.CANCELLED)
    username, document_id = _task_document_context(task)
    if not username or not document_id:
        return _write_task_status(task_id, TaskStatus.CANCELLED)
    updated = False
    try:
        with locked_paper_parse(username, document_id):
            updated = _write_task_status(task_id, TaskStatus.CANCELLED)
            if updated:
                _write_failure_metadata(username, document_id, task_id, "Paper parsing cancelled")
    except FileNotFoundError:
        pass
    except TaskStoreUnavailableError:
        raise
    except Exception:
        logger.warning("Could not reconcile cancelled paper %s", document_id, exc_info=True)
    return updated


def _updated_within_idle(task: Task, idle: timedelta, now: datetime | None) -> bool:
    reference = task.updated_at
    if reference is None:
        return False
    if reference.tzinfo is None:
        reference = reference.replace(tzinfo=timezone.utc)
    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    return current - reference < idle


def timeout_paper_parse_task(
    task_id: str,
    *,
    require_stale: bool = False,
    now: datetime | None = None,
    idle: timedelta | None = None,
    error_message: str = "Task timed out",
) -> bool:
    """Mark a pending or processing paper parse task timed out unless its artifacts completed.

    With `idle`, a task updated within that window keeps running; `error_message`
    goes to the task and its paper metadata.
    """
    task = _read_task(task_id)
    if not task or task.type is not TaskType.PAPER_PARSE:
        return _write_task_status(
            task_id,
            TaskStatus.TIMED_OUT,
            error_message=error_message,
        )
    username, document_id = _task_document_context(task)
    if not username or not document_id:
        return _write_task_status(
            task_id,
            TaskStatus.TIMED_OUT,
            error_message=error_message,
        )
    with locked_paper_parse(username, document_id):
        current = _read_task(task_id)
        if not current or current.type is not TaskType.PAPER_PARSE:
            return False
        if current.status not in (TaskStatus.PENDING, TaskStatus.PROCESSING):
            return False
        if idle is not None and _updated_within_idle(current, idle, now):
            return False
        if require_stale and not is_stale_paper_parse_task(current, now=now):
            return False
        metadata = None
        try:
            metadata = get_document_metadata(username, document_id)
        except FileNotFoundError:
            pass
        except Exception:
            logger.warning("Could not read paper metadata while timing out %s", document_id, exc_info=True)
        if (
            metadata
            and metadata.get("parse_status") == "completed"
            and metadata.get("parse_task_id") == task_id
        ):
            pages = max(1, int(metadata.get("parse_pages") or _task_pages(current)))
            return _mark_completed(
                current.id,
                document_id,
                pdf_file_name=str(metadata.get("pdf_file_name") or current.original_filename or "paper.pdf"),
                json_file_name=str(metadata.get("json_file_name") or ""),
                pages=pages,
            )
        updated = _write_task_status(
            task_id,
            TaskStatus.TIMED_OUT,
            error_message=error_message,
        )
        if updated and metadata is not None:
            try:
                _write_failure_metadata(username, document_id, task_id, error_message)
            except FileNotFoundError:
                pass
            except Exception:
                logger.warning("Could not write parse timeout metadata on paper %s", document_id, exc_info=True)
        return updated

def reconcile_stale_paper_parse_task(task_id: str, *, now: datetime | None = None) -> bool:
    task = _read_task(task_id)
    if not task or task.type is not TaskType.PAPER_PARSE:
        return False
    if not is_stale_paper_parse_task(task, now=now):
        return False
    return timeout_paper_parse_task(task_id, require_stale=True, now=now)


def reconcile_stale_paper_parse_for_document(
    clerk_user_id: str,
    document_id: str,
    *,
    now: datetime | None = None,
) -> bool:
    """Reconcile active paper_parse tasks left behind by a dead worker for one paper."""
    tasks = task_manager.get_incomplete_tasks_by_folder(
        document_id,
        clerk_user_id,
        task_types=[TaskType.PAPER_PARSE],
    )
    changed = False
    for task in tasks:
        if task.status not in _ACTIVE_PARSE_STATUSES:
            continue
        if _workflow(task).get("document_id") != document_id:
            continue
        if not is_stale_paper_parse_task(task, now=now):
            continue
        if timeout_paper_parse_task(task.id, require_stale=True, now=now):
            changed = True
    return changed


def run_paper_parse(task_id: str) -> None:
    task = _read_task(task_id)
    if not task:
        logger.info("Paper parse task %s no longer exists", task_id)
        return
    if task.type != TaskType.PAPER_PARSE:
        raise RuntimeError(f"Task {task_id} is not a paper parse task")
    validate_paper_parse_timeout_order()
    if task.status in TERMINAL_STATUSES:
        if task.status is not TaskStatus.COMPLETED:
            _reconcile_failed_terminal_task(task)
        return

    workflow = _workflow(task)
    document_id = str(workflow.get("document_id") or task.short_id or "") or None
    username = str(workflow.get("username") or "") or get_username_by_clerk_id(task.clerk_user_id)
    if not username or not document_id:
        _fail_task(task_id, username, document_id, "Paper document not found")
        return

    def progress(step: str, pct: int) -> None:
        if not _write_task_status(
            task_id,
            TaskStatus.PROCESSING,
            progress=pct,
            current_step=step,
        ):
            raise _Stopped()

    try:
        with locked_paper_parse(username, document_id):
            existing_metadata = get_document_metadata(username, document_id)
            if (
                existing_metadata.get("parse_status") == "completed"
                and existing_metadata.get("parse_task_id") == task_id
            ):
                # A redelivered task whose artifacts were already saved finishes without calling MinerU again.
                current = _read_task(task_id)
                if not current or current.status in TERMINAL_STATUSES:
                    raise _Stopped()
                pages = max(1, int(existing_metadata.get("parse_pages") or 1))
                if not _mark_completed(
                    task.id,
                    document_id,
                    pdf_file_name=str(
                        existing_metadata.get("pdf_file_name") or task.original_filename or "paper.pdf"
                    ),
                    json_file_name=str(existing_metadata.get("json_file_name") or ""),
                    pages=pages,
                ):
                    raise _Stopped()
                delete_paper_parse_checkpoint(resolve_document_dir(username, document_id))
                return

        document_dir = resolve_document_dir(username, document_id)

        with paid_stage_lock(
            "paper.layout",
            str(document_dir),
            should_stop=lambda: _task_terminal_or_missing(task_id),
        ):
            with write_context(job_write_context(task)), locked_paper_parse(username, document_id):
                if not is_paper_reader_document(username, document_id, strict=True):
                    raise FileNotFoundError(document_id)
                pdf_source, pdf_bytes = read_paper_parse_input(
                    username, document_id, str(existing_metadata.get("pdf_file_name") or "")
                )
            pdf_file_name = pdf_source.key
            input_sha = input_sha256(pdf=(pdf_source.content_ref or {})["sha256"])
            progress("uploading", 10)
            checkpoint = read_paper_parse_checkpoint(document_dir, input_sha)
            if checkpoint is not None:
                layout_text, pages = checkpoint
                layout_json = layout_text.encode("utf-8")
                payload = parse_mineru_payload(layout_json)
            else:
                def mark_parsing() -> None:
                    # MinerU is already parsing; keep waiting so the result is saved for a retry.
                    _write_task_status(
                        task_id,
                        TaskStatus.PROCESSING,
                        progress=25,
                        current_step="parsing",
                    )

                client = MinerUClient(task.clerk_user_id, username=username)
                result = client.parse_pdf(
                    pdf_bytes,
                    pdf_file_name,
                    attribution=CallAttribution("paper_parse", task_id=task.id),
                    data_id=task.id,
                    on_uploaded=mark_parsing,
                )
                payload = parse_mineru_payload(result.layout_json)
                pages = result.pages or len(payload.get("pdf_info") or [])
                layout_json = result.layout_json
                with locked_paper_parse(username, document_id):
                    # A trashed paper keeps the paid result, so a retry after its restore reuses it.
                    if not paper_reader_document_files_exist(username, document_id):
                        raise FileNotFoundError(document_id)
                    write_paper_parse_checkpoint(
                        document_dir,
                        layout_json,
                        input_sha=input_sha,
                        pages=pages,
                    )

        del pdf_bytes
        progress("saving", 85)
        with write_context(job_write_context(task)), locked_paper_parse(username, document_id):
            if not is_paper_reader_document(username, document_id):
                raise FileNotFoundError(document_id)
            current = _read_task(task_id)
            if not current or current.status is not TaskStatus.PROCESSING:
                raise _Stopped()
            saved_metadata = get_document_metadata(username, document_id)
            if (
                saved_metadata.get("parse_status") == "completed"
                and saved_metadata.get("parse_task_id") == task_id
            ):
                item_pdf = str(saved_metadata.get("pdf_file_name") or pdf_file_name)
                item_json = str(saved_metadata.get("json_file_name") or "")
                pages = max(1, int(saved_metadata.get("parse_pages") or pages))
            else:
                item = complete_paper_reader_parse(
                    username=username,
                    document_id=document_id,
                    layout_json=layout_json,
                    pdf_source=pdf_source,
                    payload=payload,
                    parse_task_id=task_id,
                    pages=pages,
                )
                item_pdf = item.pdf_file_name or pdf_file_name
                item_json = item.json_file_name or ""
            if not _mark_completed(
                task.id,
                document_id,
                pdf_file_name=item_pdf,
                json_file_name=item_json,
                pages=pages,
            ):
                current = _read_task(task_id)
                message = _terminal_failure_message(current) if current else "Paper parsing stopped"
                update_paper_parse_state(
                    username,
                    document_id,
                    status="failed",
                    error=message,
                    parse_task_id=task_id,
                )
                raise _Stopped()
            delete_paper_parse_checkpoint(document_dir)
    except (_Stopped, asyncio.CancelledError):
        logger.info("Paper parse task %s stopped: it is no longer running", task_id)
        return
    except TaskStoreUnavailableError:
        raise
    except Exception as exc:
        if isinstance(exc, (MinerUError, GatewayError, FileNotFoundError)):
            logger.warning("Paper parse task %s failed: %s", task_id, exc)
        else:
            capture_error(exc, context="paper-parse")
            logger.error("Paper parse task %s failed", task_id, exc_info=True)
        _fail_task(task_id, username, document_id, _failure_message(exc))
