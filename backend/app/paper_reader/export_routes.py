from fastapi import APIRouter, Depends, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import HTMLResponse, Response

from app.auth.dependencies import CurrentUser, get_current_user
from app.shared.content_disposition import content_disposition
from app.shared.logger import get_logger

from .document_routes import require_paper
from .export_schemas import PaperReaderPdfExportRequest
from .export_service import PaperReaderImageEmbeddingError, build_paper_reader_pdf_export, embed_paper_reader_images

logger = get_logger(__name__)
router = APIRouter()


@router.post("/export/html")
async def export_paper_reader_html(
    request: PaperReaderPdfExportRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> HTMLResponse:
    require_paper(current_user.username, request.task_id)
    try:
        html = await run_in_threadpool(
            embed_paper_reader_images, request.html, username=current_user.username, task_id=request.task_id
        )
    except PaperReaderImageEmbeddingError as exc:
        raise HTTPException(status_code=502, detail="Failed to embed one or more paper images") from exc
    return HTMLResponse(
        content=html,
        headers={"Content-Disposition": content_disposition(f"{request.title}.html", fallback="paper-reader-export")},
    )


@router.post("/export/pdf")
async def export_paper_reader_pdf(
    request: PaperReaderPdfExportRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> Response:
    require_paper(current_user.username, request.task_id)
    try:
        pdf_bytes = await run_in_threadpool(
            build_paper_reader_pdf_export,
            html=request.html,
            username=current_user.username,
            task_id=request.task_id,
        )
    except PaperReaderImageEmbeddingError as exc:
        raise HTTPException(status_code=502, detail="Failed to embed one or more paper images") from exc
    except Exception as exc:
        logger.exception("Paper PDF export failed for task %s", request.task_id)
        raise HTTPException(status_code=500, detail="Failed to export paper PDF") from exc
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": content_disposition(f"{request.title}.pdf", fallback="paper-reader-export")},
    )
