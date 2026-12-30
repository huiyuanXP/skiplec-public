"""Paper reader API composition layer."""

from fastapi import APIRouter, HTTPException, Request

from .document_routes import router as document_router
from .export_routes import router as export_router
from .folder_routes import router as folder_router
from .lens_routes import router as lens_router
from .settings_routes import router as settings_router
from .translation_routes import router as translation_router
from .upload_routes import router as upload_router

router = APIRouter()
router.include_router(folder_router)
router.include_router(document_router)
router.include_router(upload_router)
router.include_router(lens_router)
router.include_router(translation_router)
router.include_router(settings_router)
router.include_router(export_router)


@router.api_route(
    "/task/{path:path}",
    methods=["GET", "HEAD", "PUT", "POST", "PATCH", "DELETE", "OPTIONS"],
    include_in_schema=False,
)
def reject_paper_task_path(path: str, request: Request) -> None:
    """Answer unmatched paper paths here, so none is redirected onto a real paper."""
    if request.method == "DELETE" and path.endswith("/"):
        raise HTTPException(status_code=400, detail="Invalid task ID")
    raise HTTPException(status_code=404, detail="Not Found")
