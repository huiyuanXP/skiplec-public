"""Source materials API for finished notes under `/api/notes`.

Endpoints:
  GET    /materials                              Course -> note -> source materials
  GET    /{task_folder}/source-change            Persisted source-change state
  POST   /{task_folder}/source-change/dismiss    Clear the source-change state
  POST   /{task_folder}/materials/{id}/replace   Replace a material file
  DELETE /{task_folder}/materials/{id}           Move a material to the trash
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Form, HTTPException
from pydantic import BaseModel

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.errors import capture_error
from app.kernel.operations import OperationCaller, execute_operation
from app.notes import source_materials, trash
from app.notes.source_materials import MaterialKind
from app.notes.source_operations import MaterialsLibraryResponse, SourceMaterialResponse
from app.shared.logger import get_logger

logger = get_logger(__name__)
router = APIRouter(route_class=trash.NoteRoute)


class SourceChangeResponse(BaseModel):
    changed: bool
    kinds: list[MaterialKind]
    changed_at: str | None


class ReplaceMaterialResponse(BaseModel):
    success: bool
    material: SourceMaterialResponse | None
    materials: list[SourceMaterialResponse]
    source_change: SourceChangeResponse


class DeleteMaterialResponse(BaseModel):
    success: bool
    trash_id: str
    source_change: SourceChangeResponse


@router.get("/materials", response_model=MaterialsLibraryResponse)
def list_materials(current_user: CurrentUser = Depends(get_current_user)) -> MaterialsLibraryResponse:
    return execute_operation("source.list", {}, OperationCaller.session(current_user))


@router.get("/{task_folder}/source-change", response_model=SourceChangeResponse)
def get_source_change(
    task_folder: str, current_user: CurrentUser = Depends(get_current_user)
) -> SourceChangeResponse:
    return SourceChangeResponse(**source_materials.get_source_change(current_user, task_folder))


@router.post("/{task_folder}/source-change/dismiss", response_model=SourceChangeResponse)
def dismiss_source_change(
    task_folder: str, current_user: CurrentUser = Depends(get_current_user)
) -> SourceChangeResponse:
    return SourceChangeResponse(**source_materials.clear_source_change(current_user, task_folder))


@router.post("/{task_folder}/materials/{material_id}/replace", response_model=ReplaceMaterialResponse)
def replace_material(
    task_folder: str,
    material_id: str,
    uploaded_s3_key: str | None = Form(None),
    uploaded_filename: str | None = Form(None),
    current_user: CurrentUser = Depends(get_current_user),
) -> ReplaceMaterialResponse:
    try:
        result = source_materials.replace_material(
            current_user,
            task_folder,
            material_id,
            uploaded_s3_key=uploaded_s3_key,
            uploaded_filename=uploaded_filename,
        )
    except HTTPException:
        raise
    except Exception as exc:
        capture_error(exc, context="source-material-replace")
        logger.error("Replacing material %s for %s failed: %s", material_id, task_folder, exc)
        raise HTTPException(status_code=500, detail="Failed to replace the material") from exc
    return ReplaceMaterialResponse(**result)


@router.delete("/{task_folder}/materials/{material_id}", response_model=DeleteMaterialResponse)
def delete_material(
    task_folder: str,
    material_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> DeleteMaterialResponse:
    try:
        result = source_materials.delete_material(current_user, task_folder, material_id)
    except HTTPException:
        raise
    except Exception as exc:
        capture_error(exc, context="source-material-delete")
        logger.error("Deleting material %s for %s failed: %s", material_id, task_folder, exc)
        raise HTTPException(status_code=500, detail="Failed to delete the material") from exc
    return DeleteMaterialResponse(**result)
