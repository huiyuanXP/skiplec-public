"""Storage quota setting mounted at `/api/settings/storage-quota`."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.kernel.storage_quota import (
    DEFAULT_STORAGE_QUOTA_BYTES,
    StorageQuotaError,
    get_storage_quota_bytes,
    set_storage_quota_bytes,
)

router = APIRouter(prefix="/settings")


class StorageQuotaResponse(BaseModel):
    quota_bytes: int
    default_quota_bytes: int
    editable: bool


class StorageQuotaRequest(BaseModel):
    quota_bytes: int = Field(..., ge=1)


def _editable(current_user: CurrentUser) -> bool:
    return bool(settings.is_local_mode or current_user.effective_role == "admin")


@router.get("/storage-quota", response_model=StorageQuotaResponse)
def get_storage_quota(
    current_user: CurrentUser = Depends(get_current_user),
) -> StorageQuotaResponse:
    return StorageQuotaResponse(
        quota_bytes=get_storage_quota_bytes(current_user.clerk_user_id),
        default_quota_bytes=DEFAULT_STORAGE_QUOTA_BYTES,
        editable=_editable(current_user),
    )


@router.put("/storage-quota", response_model=StorageQuotaResponse)
def put_storage_quota(
    request: StorageQuotaRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> StorageQuotaResponse:
    if not _editable(current_user):
        raise HTTPException(status_code=403, detail="Only the self-hosted owner or an administrator can change storage quota")
    try:
        value = set_storage_quota_bytes(current_user.clerk_user_id, request.quota_bytes)
    except StorageQuotaError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return StorageQuotaResponse(
        quota_bytes=value,
        default_quota_bytes=DEFAULT_STORAGE_QUOTA_BYTES,
        editable=True,
    )
