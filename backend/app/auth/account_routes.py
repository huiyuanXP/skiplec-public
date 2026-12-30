"""Self-service account data routes: async export, one-time download, deletion grace period.

Mounted at `/api/account`. Export generation follows the existing task facade: `POST /export`
answers 202 with a task id and the client polls `GET /api/file_parser/task/{task_id}` until the
completed task result carries `export_id`. The download is a capability URL with a one-time,
time-limited token, so the browser can follow it directly; every management route is scoped to
the authenticated owner.
"""

from __future__ import annotations

import os
from collections.abc import Callable
from datetime import datetime
from typing import TypeVar
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import FileResponse, RedirectResponse
from pydantic import BaseModel, Field

from app.auth.account_deletion import (
    DeletionConfirmationError,
    DeletionExpiredError,
    cancel_deletion,
    deletion_status,
    get_lifecycle_store,
    lifecycle_issuer,
    schedule_deletion,
)
from app.auth.account_export import (
    DispatchError,
    ExportGoneError,
    ExportTokenInvalidError,
    consume_download_token,
    create_download_token,
    export_archive_path,
    signed_export_archive_url,
    start_export,
    validate_download_token,
)
from app.auth.account_store import (
    AccountDeletionBlockedError,
    AccountExportRecord,
    AccountNotFoundError,
)
from app.auth.database_errors import account_database_error, account_database_unavailable
from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.shared.content_disposition import content_disposition
from app.shared.logger import get_logger
from app.shared.storage_utils import use_object_storage

logger = get_logger(__name__)

router = APIRouter()
T = TypeVar("T")
_KNOWN_ACCOUNT_ERRORS = (
    AccountDeletionBlockedError,
    AccountNotFoundError,
    DeletionConfirmationError,
    DeletionExpiredError,
    DispatchError,
    ExportGoneError,
    ExportTokenInvalidError,
)


def _run_store_call(
    operation: Callable[[], T],
    *,
    error_factory: Callable[[Exception], HTTPException],
) -> T:
    """Map account store failures to a 503 response; known outcomes propagate."""
    try:
        return operation()
    except HTTPException:
        raise
    except _KNOWN_ACCOUNT_ERRORS:
        raise
    except Exception as exc:
        logger.error(
            "Account storage request failed",
            exc_info=True,
            extra={"event_domain": "account", "event_action": "storage", "event_outcome": "failure"},
        )
        raise error_factory(exc) from exc


def _store_read(operation: Callable[[], T]) -> T:
    """Run a store read; a resuming database is retryable because nothing was written."""
    return _run_store_call(operation, error_factory=account_database_error)


def _store_write(operation: Callable[[], T]) -> T:
    """Run a store write; any failure is final because the write may have started."""
    return _run_store_call(operation, error_factory=lambda _exc: account_database_unavailable())


class DeletionStatusResponse(BaseModel):
    scheduled: bool
    requested_at: str | None = None
    purge_after: str | None = None
    days_left: int | None = None


class DeletionRequest(BaseModel):
    confirmation: str = Field(..., min_length=1, max_length=320)


class DeletionScheduledResponse(BaseModel):
    scheduled: bool = True
    requested_at: str
    purge_after: str


class DeletionCancelledResponse(BaseModel):
    scheduled: bool = False


class ExportStartedResponse(BaseModel):
    task_id: str
    status: str
    existing: bool


class ExportSummaryResponse(BaseModel):
    id: str
    file_name: str
    size_bytes: int
    manifest_version: int
    counts: dict[str, int]
    created_at: str
    completed_at: str | None = None
    expires_at: str | None = None
    downloaded: bool


class DownloadLinkResponse(BaseModel):
    url: str
    expires_at: str


def _iso_z(value: datetime | None) -> str | None:
    return value.isoformat() + "Z" if value is not None else None


def _account_for(current_user: CurrentUser):
    def load():
        store = get_lifecycle_store()
        issuer = lifecycle_issuer()
        return store, store.get(issuer, current_user.clerk_user_id)

    store, account = _store_read(load)
    if account is None:
        raise HTTPException(status_code=401, detail="Account not found")
    return store, account


def _owned_export(current_user: CurrentUser, export_id: str) -> AccountExportRecord:
    record = _store_read(lambda: get_lifecycle_store().get_export(export_id))
    if (
        record is None
        or record.clerk_user_id != current_user.clerk_user_id
        or record.issuer != current_user.issuer
    ):
        raise HTTPException(status_code=404, detail="Export not found")
    return record


def _summary(record: AccountExportRecord) -> ExportSummaryResponse:
    return ExportSummaryResponse(
        id=record.id,
        file_name=record.file_name,
        size_bytes=record.size_bytes,
        manifest_version=record.manifest_version,
        counts=record.counts,
        created_at=_iso_z(record.created_at) or "",
        completed_at=_iso_z(record.completed_at),
        expires_at=_iso_z(record.expires_at),
        downloaded=record.downloaded_at is not None,
    )


def _clear_auth_cookie(response: Response) -> None:
    response.delete_cookie(
        key=settings.AUTH_COOKIE_NAME,
        path="/",
        samesite=settings.AUTH_COOKIE_SAMESITE,  # type: ignore[arg-type]
        secure=settings.AUTH_COOKIE_SECURE,
    )


@router.get("/deletion", response_model=DeletionStatusResponse)
def get_deletion_status(current_user: CurrentUser = Depends(get_current_user)) -> DeletionStatusResponse:
    """The account's pending deletion schedule and remaining grace days."""
    _, account = _account_for(current_user)
    return DeletionStatusResponse.model_validate(deletion_status(account))


@router.post("/deletion", response_model=DeletionScheduledResponse)
def request_deletion(
    body: DeletionRequest,
    response: Response,
    current_user: CurrentUser = Depends(get_current_user),
) -> DeletionScheduledResponse:
    """Schedule account deletion after the seven-day grace period; revoke sessions immediately."""
    try:
        account = _store_write(lambda: schedule_deletion(current_user, body.confirmation))
    except DeletionConfirmationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except AccountNotFoundError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except AccountDeletionBlockedError as exc:
        raise HTTPException(
            status_code=409,
            detail="This account holds a legacy recovery claim and cannot be deleted.",
        ) from exc
    _clear_auth_cookie(response)
    assert account.deletion_requested_at is not None and account.deletion_purge_after is not None
    return DeletionScheduledResponse(
        requested_at=_iso_z(account.deletion_requested_at) or "",
        purge_after=_iso_z(account.deletion_purge_after) or "",
    )


@router.post("/deletion/cancel", response_model=DeletionCancelledResponse)
def cancel_account_deletion(
    current_user: CurrentUser = Depends(get_current_user),
) -> DeletionCancelledResponse:
    """Cancel a pending deletion during the grace period."""
    try:
        _store_write(lambda: cancel_deletion(current_user))
    except AccountNotFoundError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except DeletionExpiredError as exc:
        raise HTTPException(status_code=410, detail=str(exc)) from exc
    return DeletionCancelledResponse()


@router.post("/export", response_model=ExportStartedResponse, status_code=202)
def start_account_export(
    current_user: CurrentUser = Depends(get_current_user),
) -> ExportStartedResponse:
    """Queue a data export; an in-flight export for the same user is reused."""
    _account_for(current_user)
    try:
        started = _store_write(lambda: start_export(current_user.clerk_user_id))
    except DispatchError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return ExportStartedResponse(
        task_id=started.task_id,
        status=started.status,
        existing=started.existing,
    )


@router.get("/exports/{export_id}", response_model=ExportSummaryResponse)
def get_account_export(
    export_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> ExportSummaryResponse:
    """Metadata of one completed export owned by the current user."""
    return _summary(_owned_export(current_user, export_id))


@router.post("/exports/{export_id}/download-link", response_model=DownloadLinkResponse)
def create_account_export_download_link(
    export_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> DownloadLinkResponse:
    """Issue a one-time, time-limited download URL for an unexpired export."""
    record = _owned_export(current_user, export_id)
    store = _store_read(get_lifecycle_store)
    try:
        token, expires_at = _store_write(lambda: create_download_token(store, record))
    except ExportGoneError as exc:
        raise HTTPException(status_code=410, detail=str(exc)) from exc
    url = f"/api/account/exports/{export_id}/download?token={quote(token, safe='')}"
    return DownloadLinkResponse(url=url, expires_at=_iso_z(expires_at) or "")


@router.get("/exports/{export_id}/download")
def download_account_export(
    export_id: str,
    token: str = Query(..., min_length=1, max_length=256),
) -> Response:
    """Consume the one-time link and stream or redirect to the ZIP archive."""
    store = _store_read(get_lifecycle_store)
    record = _store_read(lambda: store.get_export(export_id))
    if record is None:
        raise HTTPException(status_code=404, detail="Export not found")
    try:
        validate_download_token(record, token)
    except ExportGoneError as exc:
        raise HTTPException(status_code=410, detail=str(exc)) from exc
    except ExportTokenInvalidError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc

    file_name = record.file_name
    if not file_name.lower().endswith(".zip"):
        file_name += ".zip"
    disposition = content_disposition(file_name, fallback=f"skiplec-export-{export_id}")
    object_mode = use_object_storage()
    local_path = export_archive_path(record.username, export_id)
    location: str | None = None
    if object_mode:
        try:
            location = signed_export_archive_url(record, content_disposition=disposition)
        except Exception as exc:
            logger.error(
                "Export download URL signing failed",
                exc_info=True,
                extra={
                    "event_domain": "account",
                    "event_action": "export_download_url",
                    "event_outcome": "failure",
                    "fields": {"export_id": export_id},
                },
            )
            raise HTTPException(
                status_code=503, detail="Export storage temporarily unavailable"
            ) from exc
        if location is None:
            raise HTTPException(status_code=410, detail="Export archive is no longer available")
    elif not os.path.isfile(local_path):
        raise HTTPException(status_code=410, detail="Export archive is no longer available")

    try:
        _store_write(lambda: consume_download_token(store, record, token))
    except ExportGoneError as exc:
        raise HTTPException(status_code=410, detail=str(exc)) from exc
    except ExportTokenInvalidError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc

    headers = {
        "Content-Disposition": disposition,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    }
    if object_mode:
        assert location is not None
        return RedirectResponse(url=location, status_code=302, headers=headers)
    return FileResponse(
        path=local_path,
        media_type="application/zip",
        headers=headers,
    )
