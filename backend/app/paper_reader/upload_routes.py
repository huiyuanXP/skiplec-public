from collections.abc import Iterator
from contextlib import contextmanager

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool

from app.auth.dependencies import CurrentUser, get_current_user
from app.persistence.outage import is_database_outage
from app.shared.logger import get_logger

from .mineru_client import MinerUNotConfiguredError
from .parse_tasks import (
    PaperParseConflictError,
    PaperParseDispatchError,
    start_paper_parse_upload,
)
from .placement_operations import hide_unknown_containers, resolve_upload_placement
from .storage_service import (
    PaperReaderLocalPersistenceError,
    PaperReaderNameMismatchError,
    PaperReaderRemotePersistenceError,
    PaperReaderStorageError,
    create_paper_reader_document,
    prepare_paper_upload_identity,
    validate_pdf_file_name,
)
from .upload_identity import upload_slot
from .upload_schemas import PaperReaderDocumentItem, PaperReaderUploadResponse

logger = get_logger(__name__)
router = APIRouter()

MAX_PAPER_PDF_BYTES = 200 * 1024 * 1024
MAX_PAPER_JSON_BYTES = 200 * 1024 * 1024


async def _read_upload_bounded(file: UploadFile, *, limit: int, label: str) -> bytes:
    declared = getattr(file, "size", None)
    if isinstance(declared, int) and declared > limit:
        raise HTTPException(status_code=413, detail=f"{label} file exceeds the 200 MB limit")
    try:
        data = await file.read(limit + 1)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to read {label} file") from exc
    if len(data) > limit:
        raise HTTPException(status_code=413, detail=f"{label} file exceeds the 200 MB limit")
    return data


def _create_paper_reader_upload(
    *,
    username: str,
    clerk_user_id: str,
    pdf_name: str,
    pdf_data: bytes,
    json_name: str,
    json_data: bytes,
    display_name: str | None,
    folder_id: str | None,
    course_id: str | None,
) -> PaperReaderDocumentItem:
    _, _, _, base_id = prepare_paper_upload_identity(
        pdf_name, pdf_data, json_name, json_data, display_name
    )
    with upload_slot(
        username, clerk_user_id, base_id, folder_id=folder_id, course_id=course_id
    ) as document_id:
        resolved_folder_id, resolved_course_id = resolve_upload_placement(clerk_user_id, folder_id, course_id)
        return create_paper_reader_document(
            username=username,
            pdf_name=pdf_name,
            pdf_data=pdf_data,
            json_name=json_name,
            json_data=json_data,
            display_name=display_name,
            document_id=document_id,
            folder_id=resolved_folder_id,
            course_id=resolved_course_id,
        )


@contextmanager
def _upload_availability() -> Iterator[None]:
    try:
        yield
    except HTTPException:
        raise
    except Exception as exc:
        if is_database_outage(exc):
            logger.warning("Database unavailable during paper upload", exc_info=True)
            detail = "Paper storage is temporarily unavailable"
        elif isinstance(exc, PaperParseDispatchError):
            detail = str(exc)
        elif isinstance(exc, PaperReaderRemotePersistenceError):
            detail = "Paper could not be persisted to object storage"
        else:
            raise
        raise HTTPException(status_code=503, detail=detail, headers={"Retry-After": "2"}) from exc


@router.post("/upload", response_model=PaperReaderUploadResponse)
async def upload_paper_reader_document(
    pdf_file: UploadFile = File(...),
    json_file: UploadFile | None = File(None),
    display_name: str | None = Form(None),
    folder_id: str | None = Form(None),
    course_id: str | None = Form(None),
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperReaderUploadResponse:
    """Upload a PDF parsed by MinerU, or a PDF plus a MinerU JSON file directly."""
    pdf_name = pdf_file.filename or "paper.pdf"
    try:
        validate_pdf_file_name(pdf_name)
    except PaperReaderStorageError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    json_upload = (
        json_file
        if json_file is not None and (json_file.filename or "").strip()
        else None
    )
    pdf_data = await _read_upload_bounded(pdf_file, limit=MAX_PAPER_PDF_BYTES, label="PDF")
    if not pdf_data:
        raise HTTPException(status_code=422, detail="PDF file is required")
    if b"%PDF-" not in pdf_data[:1024]:
        raise HTTPException(status_code=422, detail="Invalid PDF file")

    try:
        with _upload_availability():
            if json_upload is not None:
                json_data = await _read_upload_bounded(json_upload, limit=MAX_PAPER_JSON_BYTES, label="JSON")
                item = await run_in_threadpool(
                    _create_paper_reader_upload,
                    username=current_user.username,
                    clerk_user_id=current_user.clerk_user_id,
                    pdf_name=pdf_name,
                    pdf_data=pdf_data,
                    json_name=json_upload.filename or "paper.json",
                    json_data=json_data,
                    display_name=display_name,
                    folder_id=folder_id,
                    course_id=course_id,
                )
            else:
                task, item = await run_in_threadpool(
                    start_paper_parse_upload,
                    current_user=current_user,
                    pdf_name=pdf_name,
                    pdf_data=pdf_data,
                    display_name=display_name,
                    folder_id=folder_id,
                    course_id=course_id,
                )
            await run_in_threadpool(hide_unknown_containers, current_user.clerk_user_id, [item])
    except MinerUNotConfiguredError as exc:
        raise HTTPException(status_code=503, detail="MinerU 未配置") from exc
    except PaperParseConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except PaperReaderNameMismatchError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "reason": "file_name_mismatch",
                "pdf_base_name": exc.pdf_base_name,
                "json_base_name": exc.json_base_name,
                "suggestions": [exc.pdf_base_name, exc.json_base_name],
            },
        ) from exc
    except PaperReaderLocalPersistenceError as exc:
        raise HTTPException(status_code=500, detail="Paper could not be persisted") from exc
    except PaperReaderStorageError as exc:
        raise HTTPException(status_code=400 if json_upload is not None else 422, detail=str(exc)) from exc

    if json_upload is not None:
        return PaperReaderUploadResponse(
            **item.model_dump(),
            document_id=item.task_id,
            markdown_file_name=item.file_name,
            status="completed",
        )

    payload = item.model_dump()
    if task is None:
        payload.update(
            {
                "task_id": item.parse_task_id or item.task_id,
                "document_id": item.task_id,
                "markdown_file_name": item.file_name,
                "parse_status": "completed",
                "parse_error": None,
                "parse_task_id": item.parse_task_id,
                "status": "completed",
            }
        )
        return PaperReaderUploadResponse(**payload)
    payload.update(
        {
            "task_id": task.id,
            "document_id": item.task_id,
            "markdown_file_name": item.file_name,
            "parse_status": "parsing",
            "parse_error": None,
            "parse_task_id": task.id,
            "status": "pending",
        }
    )
    return PaperReaderUploadResponse(**payload)
