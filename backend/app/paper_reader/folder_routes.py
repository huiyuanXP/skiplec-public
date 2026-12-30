"""Paper folder REST routes.

Endpoints (under /api/paper_reader):
  GET    /folders                         List the user's paper folders
  POST   /folders (201)                   Create a paper folder
  PUT    /folders/order                   Set the display order of paper folders
  PATCH  /folders/{folder_id}             Rename or collapse a paper folder
  DELETE /folders/{folder_id}?base_version=N  Move a paper folder to the trash
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict

from app.auth.dependencies import CurrentUser, get_current_user
from app.kernel.operations import OperationCaller, execute_operation

from .folder_operations import (
    CreatePaperFolderRequest,
    DeletePaperFolderResponse,
    FolderListResponse,
    PaperFolderResponse,
    ReorderPaperFoldersRequest,
)

router = APIRouter()


class UpdatePaperFolderBody(BaseModel):
    """REST body of a folder update; the path names the folder."""

    model_config = ConfigDict(extra="forbid")

    base_version: int
    name: str | None = None
    is_collapsed: bool | None = None


@router.get("/folders", response_model=list[PaperFolderResponse])
def list_paper_folders(current_user: CurrentUser = Depends(get_current_user)) -> list[PaperFolderResponse]:
    result: FolderListResponse = execute_operation(
        "paper.list_folders", {}, OperationCaller.session(current_user)
    )
    return result.folders


@router.post("/folders", response_model=PaperFolderResponse, status_code=201)
def create_paper_folder(
    body: CreatePaperFolderRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperFolderResponse:
    return execute_operation("paper.create_folder", body, OperationCaller.session(current_user))


@router.put("/folders/order", response_model=list[PaperFolderResponse])
def reorder_paper_folders(
    body: ReorderPaperFoldersRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> list[PaperFolderResponse]:
    result: FolderListResponse = execute_operation(
        "paper.reorder_folders", body, OperationCaller.session(current_user)
    )
    return result.folders


@router.patch("/folders/{folder_id}", response_model=PaperFolderResponse)
def update_paper_folder(
    folder_id: str,
    body: UpdatePaperFolderBody,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperFolderResponse:
    payload = {"folder_id": folder_id, **body.model_dump()}
    return execute_operation("paper.update_folder", payload, OperationCaller.session(current_user))


@router.delete("/folders/{folder_id}", response_model=DeletePaperFolderResponse)
def delete_paper_folder(
    folder_id: str,
    base_version: int = Query(...),
    current_user: CurrentUser = Depends(get_current_user),
) -> DeletePaperFolderResponse:
    payload = {"folder_id": folder_id, "base_version": base_version}
    return execute_operation("paper.delete_folder", payload, OperationCaller.session(current_user))
