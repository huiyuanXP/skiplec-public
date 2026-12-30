"""Operations for paper folders: list, create, update, reorder and delete."""

from __future__ import annotations

from functools import partial
from uuid import UUID

from pydantic import BaseModel, field_validator

from app.auth.dependencies import CurrentUser
from app.kernel import operations as ops
from app.notes import trash
from app.notes.course_routes import require_owned_course

from . import folder_store

MAX_NAME_LENGTH = 256


class PaperFolderResponse(BaseModel):
    id: str
    name: str
    sort_order: int
    is_collapsed: bool
    course_id: str | None = None
    version: int
    created_at: str
    updated_at: str


class FolderListResponse(BaseModel):
    folders: list[PaperFolderResponse]


class ListPaperFoldersRequest(ops.OperationInput):
    pass


class CreatePaperFolderRequest(ops.OperationInput):
    folder_id: UUID
    name: str
    course_id: str | None = None

    @field_validator("name")
    @classmethod
    def _clean_name(cls, value: str) -> str:
        return _clean_name(value)


class UpdatePaperFolderRequest(ops.OperationInput):
    folder_id: UUID
    base_version: int
    name: str | None = None
    is_collapsed: bool | None = None

    @field_validator("name")
    @classmethod
    def _clean_optional_name(cls, value: str | None) -> str | None:
        return None if value is None else _clean_name(value)


class ReorderFolderItem(BaseModel):
    folder_id: UUID
    base_version: int


class ReorderPaperFoldersRequest(ops.OperationInput):
    folders: list[ReorderFolderItem]


class DeletePaperFolderRequest(ops.OperationInput):
    folder_id: UUID
    base_version: int


class DeletePaperFolderResponse(BaseModel):
    success: bool = True


def _clean_name(value: str) -> str:
    value = value.strip()
    if not 1 <= len(value) <= MAX_NAME_LENGTH:
        raise ValueError(f"Folder name must be 1-{MAX_NAME_LENGTH} characters")
    return value


def _response(record: folder_store.PaperFolderRecord) -> PaperFolderResponse:
    return PaperFolderResponse(
        id=record.id,
        name=record.name,
        sort_order=record.sort_order,
        is_collapsed=record.is_collapsed,
        course_id=record.course_id,
        version=record.version,
        created_at=record.created_at,
        updated_at=record.updated_at,
    )


def _folder_list(user: CurrentUser, records: list[folder_store.PaperFolderRecord]) -> FolderListResponse:
    folders = [_response(record) for record in records]
    return FolderListResponse(folders=trash.visible_folders(user, folders))


def _create_target(request: CreatePaperFolderRequest, caller: ops.OperationCaller) -> str:
    require_owned_course(caller.user, request.course_id)
    return caller.user.clerk_user_id


def _folder_target(request: UpdatePaperFolderRequest | DeletePaperFolderRequest, caller: ops.OperationCaller) -> str:
    folder_id = str(request.folder_id)
    if folder_store.get_folder(caller.user.clerk_user_id, folder_id) is None:
        raise ops.not_found("Folder not found")
    return folder_id


_paper_folder_read = partial(
    ops.operation,
    scope="papers:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
)

_paper_folder_write = partial(
    ops.operation,
    scope="papers:write",
    side_effect="write",
    idempotent=True,
    mode="sync",
)


@_paper_folder_read(
    "paper.list_folders",
    description="List your paper folders in display order; a folder in a trashed course reads as uncategorized.",
    input=ListPaperFoldersRequest,
    output=FolderListResponse,
    resolve=ops.own_account,
)
def list_folders(request: ListPaperFoldersRequest, call: ops.OperationCall) -> FolderListResponse:
    records = folder_store.list_folders(call.caller.user.clerk_user_id)
    return _folder_list(call.caller.user, records)


@_paper_folder_write(
    "paper.create_folder",
    description=(
        "Create a paper folder at the end of your list. Repeating the same folder_id returns the folder "
        "already created by that id. Move the folder to the trash to undo creation."
    ),
    input=CreatePaperFolderRequest,
    output=PaperFolderResponse,
    undo="trash",
    resolve=_create_target,
)
def create_folder(request: CreatePaperFolderRequest, call: ops.OperationCall) -> PaperFolderResponse:
    try:
        record = folder_store.create_folder(
            call.target, str(request.folder_id), request.name, request.course_id
        )
    except folder_store.PaperFolderConflictError as exc:
        raise ops.conflict(str(exc)) from exc
    return _response(record)


@_paper_folder_write(
    "paper.update_folder",
    description=(
        "Rename a paper folder or change whether it is collapsed. Pass the version you read as base_version; "
        "a request that repeats the current state succeeds, otherwise a stale version returns a conflict."
    ),
    input=UpdatePaperFolderRequest,
    output=PaperFolderResponse,
    undo="none",
    resolve=_folder_target,
)
def update_folder(request: UpdatePaperFolderRequest, call: ops.OperationCall) -> PaperFolderResponse:
    try:
        record = folder_store.update_folder(
            call.caller.user.clerk_user_id,
            call.target,
            base_version=request.base_version,
            name=request.name,
            is_collapsed=request.is_collapsed,
        )
    except folder_store.PaperFolderNotFoundError as exc:
        raise ops.not_found(str(exc)) from exc
    except folder_store.PaperFolderConflictError as exc:
        raise ops.conflict(str(exc)) from exc
    return _response(record)


@_paper_folder_write(
    "paper.reorder_folders",
    description=(
        "Set the order of your paper folders; the list position becomes each folder's order. "
        "Every folder's version must match its base_version, or nothing changes."
    ),
    input=ReorderPaperFoldersRequest,
    output=FolderListResponse,
    undo="none",
    resolve=ops.own_account,
)
def reorder_folders(request: ReorderPaperFoldersRequest, call: ops.OperationCall) -> FolderListResponse:
    ids = [str(item.folder_id) for item in request.folders]
    if len(ids) != len(set(ids)):
        raise ops.OperationError("invalid_input", 422, "Duplicate folder IDs")
    ordered = [(str(item.folder_id), item.base_version) for item in request.folders]
    try:
        records = folder_store.reorder_folders(call.caller.user.clerk_user_id, ordered)
    except folder_store.PaperFolderNotFoundError as exc:
        raise ops.not_found(str(exc)) from exc
    except folder_store.PaperFolderConflictError as exc:
        raise ops.conflict(str(exc)) from exc
    return _folder_list(call.caller.user, records)


@_paper_folder_write(
    "paper.delete_folder",
    description="Move a paper folder to the trash after checking its version; restore it from the trash within 7 days.",
    input=DeletePaperFolderRequest,
    output=DeletePaperFolderResponse,
    undo="trash",
    idempotent=False,
    resolve=_folder_target,
)
def delete_folder(request: DeletePaperFolderRequest, call: ops.OperationCall) -> DeletePaperFolderResponse:
    owner = call.caller.user.clerk_user_id
    folder = folder_store.get_folder(owner, call.target)
    if folder is None:
        raise ops.not_found("Folder not found")
    if folder.version != request.base_version:
        raise ops.conflict("This folder changed since it was loaded")
    if not trash.trash_container(owner, "paper_folder", call.target):
        raise ops.not_found("Folder not found")
    return DeletePaperFolderResponse(success=True)
