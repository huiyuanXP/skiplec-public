"""Reading toolbar preference routes, mounted at `/api/settings/toolbar-preferences`."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from app.auth.dependencies import CurrentUser, get_current_user
from app.shared.logger import get_logger
from app.shared.toolbar_preferences import (
    ToolbarPreferences,
    ToolbarPreferencesResponse,
    ToolbarPreferencesStorageError,
    read_toolbar_preferences,
    write_toolbar_preferences,
)

logger = get_logger(__name__)
router = APIRouter(prefix="/settings")


def _unavailable(exc: Exception, action: str) -> HTTPException:
    logger.error("Failed to %s toolbar preferences: %s", action, exc, exc_info=True)
    return HTTPException(
        status_code=503,
        detail="Toolbar preferences are temporarily unavailable",
        headers={"Retry-After": "1"},
    )


@router.get("/toolbar-preferences", response_model=ToolbarPreferencesResponse)
def get_toolbar_preferences(
    current_user: CurrentUser = Depends(get_current_user),
) -> ToolbarPreferencesResponse:
    try:
        return ToolbarPreferencesResponse(preferences=read_toolbar_preferences(current_user.username))
    except ToolbarPreferencesStorageError as exc:
        raise _unavailable(exc, "read") from exc


@router.put("/toolbar-preferences", response_model=ToolbarPreferencesResponse)
def put_toolbar_preferences(
    request: ToolbarPreferences,
    current_user: CurrentUser = Depends(get_current_user),
) -> ToolbarPreferencesResponse:
    try:
        saved = write_toolbar_preferences(current_user.username, request)
    except ToolbarPreferencesStorageError as exc:
        raise _unavailable(exc, "save") from exc
    return ToolbarPreferencesResponse(preferences=saved)
