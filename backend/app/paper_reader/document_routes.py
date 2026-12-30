from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, Response

from app.auth.dependencies import CurrentUser, get_current_user, get_current_username
from app.kernel.operations import OperationCaller, execute_operation
from app.notes.note_helpers import DeleteNoteResponse, RenameNoteResponse
from app.persistence.locking import NamedLockTimeout
from app.shared.byte_range import parse_byte_range
from app.shared.document_ownership import is_valid_document_id
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError
from app.shared.user_documents import UserDocumentError

from .order_operations import ReorderPapersRequest, ReorderPapersResponse, read_paper_order
from .placement_operations import (
    PaperMoveRequest,
    PaperMoveResponse,
    hide_unknown_containers,
)
from .storage_service import (
    PaperReaderStorageError,
    document_files_are_remote,
    get_document_file_path,
    get_document_media_type,
    get_document_mineru_layout,
    get_document_pdf_manifest,
    get_remote_document_file_size,
    is_paper_reader_document,
    list_paper_reader_documents,
    read_document_file_bytes,
    read_document_file_range,
    read_document_text_file,
    rename_paper_reader_document,
)
from .trash_service import trash_paper
from .upload_schemas import (
    PaperReaderDocumentItem,
    PaperReaderParseRetryResponse,
    PaperReaderRenameRequest,
)

logger = get_logger(__name__)
router = APIRouter()


def _apply_paper_order(username: str, items: list[PaperReaderDocumentItem]) -> None:
    if not items:
        return
    try:
        order = read_paper_order(username)
    except UserDocumentError as exc:
        logger.warning("Could not read the paper order of %s; using default order: %s", username, exc)
        return
    for item in items:
        item.sort_order = order.get(item.task_id, 0)


def collect_paper_items(current_user: CurrentUser) -> list[PaperReaderDocumentItem]:
    """The user's uploaded PaperReader documents, with deleted-or-trashed pointers cleared."""
    uploaded_items = list_paper_reader_documents(current_user.username)
    hide_unknown_containers(current_user.clerk_user_id, uploaded_items)
    _apply_paper_order(current_user.username, uploaded_items)
    return uploaded_items


@router.patch("/task/reorder")
def reorder_papers(
    body: ReorderPapersRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> ReorderPapersResponse:
    return execute_operation("paper.reorder", body, OperationCaller.session(current_user))


@router.post("/papers/move", response_model=PaperMoveResponse)
def move_papers(
    body: PaperMoveRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperMoveResponse:
    """Move uploaded papers into a folder, to the top level, or into a course."""
    return execute_operation("paper.move", body, OperationCaller.session(current_user))


@router.get("/list", response_model=list[PaperReaderDocumentItem])
def list_papers(
    current_user: CurrentUser = Depends(get_current_user),
) -> list[PaperReaderDocumentItem]:
    """List the user's uploaded PaperReader documents."""
    return collect_paper_items(current_user)


def require_valid_task_id(task_id: str) -> None:
    if not is_valid_document_id(task_id):
        raise HTTPException(status_code=400, detail="Invalid task ID")


def require_paper(username: str, task_id: str) -> None:
    """Answer 400 for an invalid id, 404 for a paper the user does not own and 503 when storage cannot tell."""
    require_valid_task_id(task_id)
    if not is_paper_reader_document(username, task_id, strict=True):
        raise HTTPException(status_code=404, detail="Paper not found")


@router.patch("/task/{task_id}/title", response_model=RenameNoteResponse)
def rename_paper(
    task_id: str,
    body: PaperReaderRenameRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> RenameNoteResponse:
    """Rename an uploaded paper."""
    require_paper(current_user.username, task_id)
    try:
        display_name = rename_paper_reader_document(current_user.username, task_id, body.new_title)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Paper not found") from exc
    except PaperReaderStorageError as exc:
        raise HTTPException(status_code=500, detail="Failed to rename paper") from exc
    return RenameNoteResponse(success=True, new_title=display_name, new_file_name="note.md")


@router.delete("/task/{task_id}", response_model=DeleteNoteResponse)
def delete_paper(
    task_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> DeleteNoteResponse:
    """Move an uploaded PaperReader document to the trash."""
    require_paper(current_user.username, task_id)
    try:
        if not trash_paper(current_user.username, current_user.clerk_user_id, task_id):
            raise HTTPException(status_code=404, detail="Paper not found")
    except (HTTPException, NamedLockTimeout, StorageReadError):
        raise
    except Exception as exc:
        logger.exception("Failed to move paper %s to the trash", task_id)
        raise HTTPException(status_code=500, detail="Failed to delete paper") from exc
    return DeleteNoteResponse(
        success=True,
        message=f"Paper {task_id} moved to trash",
        task_id=task_id,
        restorable=True,
    )


def _retry_paper_parse(task_id: str, current_user: CurrentUser) -> PaperReaderParseRetryResponse:
    handle = execute_operation(
        "job.start",
        {"operation": "paper.parse_layout", "input": {"task_id": task_id}},
        OperationCaller.session(current_user),
    )
    return PaperReaderParseRetryResponse(task_id=handle.job_id, status=handle.status)


@router.post("/task/{task_id}/parse/retry", response_model=PaperReaderParseRetryResponse)
def retry_paper_parse(
    task_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperReaderParseRetryResponse:
    """Re-dispatch parsing for the same paper after a failed parse."""
    return _retry_paper_parse(task_id, current_user)


@router.post("/task/{task_id}/retry", response_model=PaperReaderParseRetryResponse)
def retry_paper_parse_alias(
    task_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperReaderParseRetryResponse:
    """Retry alias matching the file-parser task route shape."""
    return _retry_paper_parse(task_id, current_user)


@router.get("/task/{task_id}/markdown/{file_name}")
def get_paper_markdown_content(
    task_id: str,
    file_name: str,
    username: str = Depends(get_current_username),
):
    """Return the PaperReader markdown of an uploaded paper."""
    require_paper(username, task_id)
    try:
        return PlainTextResponse(
            content=read_document_text_file(username, task_id, file_name),
            media_type="text/markdown; charset=utf-8",
        )
    except (FileNotFoundError, PaperReaderStorageError) as exc:
        raise HTTPException(status_code=404, detail="File not found") from exc


def _remote_paper_file_response(
    username: str,
    task_id: str,
    file_path: str,
    request: Request,
) -> Response:
    """Serve an object-storage paper file with single-range support."""
    size = get_remote_document_file_size(username, task_id, file_path)
    media_type = get_document_media_type(file_path)
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "private"}
    range_header = request.headers.get("range")
    if range_header is not None:
        parsed = parse_byte_range(range_header, size)
        if parsed is None:
            return Response(
                status_code=416,
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Range": f"bytes */{size}",
                    "Cache-Control": "private",
                },
                media_type=media_type,
            )
        start, end = parsed
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
        headers["Content-Length"] = str(end - start + 1)
        return Response(
            content=read_document_file_range(username, task_id, file_path, start, end),
            status_code=206,
            headers=headers,
            media_type=media_type,
        )
    content = read_document_file_bytes(username, task_id, file_path)
    headers["Content-Length"] = str(len(content))
    return Response(
        content=content,
        headers=headers,
        media_type=media_type,
    )


@router.get("/task/{task_id}/file/{file_path:path}")
def get_paper_static_file(
    task_id: str,
    file_path: str,
    request: Request,
    username: str = Depends(get_current_username),
):
    """Serve a file from an uploaded paper's library folder, with Range on object storage."""
    require_paper(username, task_id)
    try:
        if document_files_are_remote():
            return _remote_paper_file_response(username, task_id, file_path, request)
        file = get_document_file_path(username, task_id, file_path)
        return FileResponse(str(file), media_type=get_document_media_type(file_path))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail="File not found") from exc
    except PaperReaderStorageError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/task/{task_id}/pdf-manifest")
def get_paper_pdf_manifest(
    task_id: str,
    username: str = Depends(get_current_username),
):
    """Return the PaperReader PDF metadata from the uploaded paper."""
    require_paper(username, task_id)
    try:
        return JSONResponse(content=get_document_pdf_manifest(username, task_id), media_type="application/json")
    except PaperReaderStorageError as exc:
        raise HTTPException(status_code=404, detail="Paper not found") from exc


@router.get("/task/{task_id}/mineru-layout")
def get_paper_mineru_layout(
    task_id: str,
    username: str = Depends(get_current_username),
):
    """Return normalized MinerU layout boxes from the uploaded paper."""
    require_paper(username, task_id)
    try:
        return JSONResponse(content=get_document_mineru_layout(username, task_id), media_type="application/json")
    except (FileNotFoundError, PaperReaderStorageError) as exc:
        raise HTTPException(status_code=404, detail="Paper not found") from exc
