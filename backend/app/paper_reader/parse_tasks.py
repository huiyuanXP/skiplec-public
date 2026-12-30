"""Queue and retry PaperReader MinerU parse tasks.

A PDF-only upload saves the PDF draft first, then creates one `paper_parse` task
whose `result.workflow` carries the document id, file names and owner. The same
document has at most one active parse task; a duplicate submit raises
`PaperParseConflictError` and the API returns 409. Re-uploading a completed
paper returns its existing item without a new task; re-uploading a failed
draft reuses the stored PDF and metadata and queues a new parse task.
"""

from __future__ import annotations

from pathlib import Path

from app.auth.dependencies import CurrentUser
from app.core.errors import capture_error
from app.document_parsing.execution import dispatch_paper_parse_task
from app.document_parsing.task_service import Task, TaskStatus, TaskType, task_manager
from app.shared.logger import get_logger

from .mineru_client import MinerUNotConfiguredError, resolve_mineru_token
from .parse_job import reconcile_stale_paper_parse_for_document, validate_paper_parse_timeout_order
from .placement_operations import resolve_upload_placement
from .storage_service import (
    build_document_item,
    build_pdf_document_id,
    create_paper_reader_draft,
    get_document_metadata,
    is_paper_reader_document,
    locked_paper_parse,
    safe_display_name,
    update_paper_parse_state,
    validate_pdf_file_name,
)
from .upload_identity import upload_slot
from .upload_schemas import PaperReaderDocumentItem

logger = get_logger(__name__)

_ACTIVE_STATUSES = (TaskStatus.UPLOADING, TaskStatus.PENDING, TaskStatus.PROCESSING)


class PaperParseConflictError(RuntimeError):
    """Raised when the same paper already has an active parse task."""


class PaperParseDispatchError(RuntimeError):
    """Raised when the runtime could not start the parse task."""


class PaperParseNotRetryableError(RuntimeError):
    """Raised when a completed paper has no parse to retry."""


def _workflow(task: Task) -> dict:
    return (task.result or {}).get("workflow") or {}


def find_active_paper_parse(clerk_user_id: str, document_id: str) -> Task | None:
    tasks = task_manager.get_incomplete_tasks_by_folder(
        document_id,
        clerk_user_id,
        task_types=[TaskType.PAPER_PARSE],
    )
    for task in tasks:
        if task.status in _ACTIVE_STATUSES and _workflow(task).get("document_id") == document_id:
            return task
    return None


def prepare_pdf_upload_identity(
    pdf_name: str,
    pdf_data: bytes,
    display_name: str | None,
) -> tuple[str, str, str]:
    pdf_file_name = validate_pdf_file_name(pdf_name)
    clean_display_name = safe_display_name(display_name or Path(pdf_file_name).stem)
    document_id = build_pdf_document_id(clean_display_name, pdf_file_name, pdf_data)
    return pdf_file_name, clean_display_name, document_id


def _queue_paper_parse_task(
    *,
    current_user: CurrentUser,
    document_id: str,
    pdf_file_name: str,
    display_name: str,
) -> Task:
    task: Task | None = None
    try:
        task = task_manager.create_task(
            task_type=TaskType.PAPER_PARSE,
            model="mineru",
            original_filename=pdf_file_name,
            clerk_user_id=current_user.clerk_user_id,
            short_id=document_id,
        )
        task_manager.update_task_status(
            task.id,
            TaskStatus.PENDING,
            progress=0,
            current_step="uploading",
            result={
                "workflow": {
                    "document_id": document_id,
                    "pdf_file_name": pdf_file_name,
                    "display_name": display_name,
                    "username": current_user.username,
                }
            },
        )
        update_paper_parse_state(
            current_user.username,
            document_id,
            status="parsing",
            parse_task_id=task.id,
        )
        dispatch_paper_parse_task(task_id=task.id)
    except Exception as exc:
        capture_error(exc, context="paper-parse-dispatch")
        message = "Failed to start paper parsing"
        if task is not None:
            try:
                task_manager.update_task_status(task.id, TaskStatus.FAILED, error_message=message)
            except Exception:
                logger.warning("Could not mark paper parse task %s failed", task.id, exc_info=True)
        try:
            update_paper_parse_state(
                current_user.username,
                document_id,
                status="failed",
                error=message,
                parse_task_id=task.id if task is not None else None,
            )
        except Exception:
            logger.warning("Could not record paper parse start failure for %s", document_id, exc_info=True)
        raise PaperParseDispatchError(message) from exc
    return task


def start_paper_parse_upload(
    *,
    current_user: CurrentUser,
    pdf_name: str,
    pdf_data: bytes,
    display_name: str | None,
    folder_id: str | None = None,
    course_id: str | None = None,
) -> tuple[Task | None, PaperReaderDocumentItem]:
    """Save a new PDF draft and queue its parse task, or reuse the existing paper.

    Re-uploading a completed paper returns its existing completed item without a
    new task. Re-uploading a failed/parsing draft keeps the metadata
    (display name, placement and PDF) and queues a fresh parse task for it.
    """
    validate_paper_parse_timeout_order()
    pdf_file_name, clean_display_name, base_id = prepare_pdf_upload_identity(
        pdf_name, pdf_data, display_name
    )
    with upload_slot(
        current_user.username,
        current_user.clerk_user_id,
        base_id,
        folder_id=folder_id,
        course_id=course_id,
    ) as document_id:
        reconcile_stale_paper_parse_for_document(current_user.clerk_user_id, document_id)
        if find_active_paper_parse(current_user.clerk_user_id, document_id):
            raise PaperParseConflictError("Paper parsing is already in progress")
        try:
            existing_metadata = get_document_metadata(current_user.username, document_id)
        except FileNotFoundError:
            existing_metadata = None
        if existing_metadata is not None:
            if str(existing_metadata.get("parse_status") or "completed") == "completed":
                return None, build_document_item(current_user.username, document_id)
            if not resolve_mineru_token(current_user.username):
                raise MinerUNotConfiguredError()
            existing_pdf_name = str(existing_metadata.get("pdf_file_name") or pdf_file_name)
            existing_display_name = str(existing_metadata.get("display_name") or clean_display_name)
            task = _queue_paper_parse_task(
                current_user=current_user,
                document_id=document_id,
                pdf_file_name=existing_pdf_name,
                display_name=existing_display_name,
            )
            return task, build_document_item(current_user.username, document_id)

        if not resolve_mineru_token(current_user.username):
            raise MinerUNotConfiguredError()

        resolved_folder_id, resolved_course_id = resolve_upload_placement(
            current_user.clerk_user_id, folder_id, course_id
        )
        create_paper_reader_draft(
            username=current_user.username,
            pdf_name=pdf_file_name,
            pdf_data=pdf_data,
            display_name=clean_display_name,
            document_id=document_id,
            folder_id=resolved_folder_id,
            course_id=resolved_course_id,
        )
        task = _queue_paper_parse_task(
            current_user=current_user,
            document_id=document_id,
            pdf_file_name=pdf_file_name,
            display_name=clean_display_name,
        )
        return task, build_document_item(current_user.username, document_id)


def start_paper_parse_retry(
    *,
    current_user: CurrentUser,
    document_id: str,
) -> Task:
    """Queue a fresh parse task for a failed paper and point its metadata at the new task."""
    validate_paper_parse_timeout_order()
    reconcile_stale_paper_parse_for_document(current_user.clerk_user_id, document_id)
    with locked_paper_parse(current_user.username, document_id):
        if not is_paper_reader_document(current_user.username, document_id):
            raise FileNotFoundError(document_id)
        metadata = get_document_metadata(current_user.username, document_id)
        if find_active_paper_parse(current_user.clerk_user_id, document_id):
            raise PaperParseConflictError("Paper parsing is already in progress")
        parse_status = str(metadata.get("parse_status") or "completed")
        if parse_status == "completed":
            raise PaperParseNotRetryableError("Paper parsing is already complete")
        if not resolve_mineru_token(current_user.username):
            raise MinerUNotConfiguredError()

        pdf_file_name = str(metadata.get("pdf_file_name") or "")
        display_name = str(metadata.get("display_name") or Path(pdf_file_name).stem)
        update_paper_parse_state(
            current_user.username,
            document_id,
            status="parsing",
        )
        return _queue_paper_parse_task(
            current_user=current_user,
            document_id=document_id,
            pdf_file_name=pdf_file_name,
            display_name=display_name,
        )
