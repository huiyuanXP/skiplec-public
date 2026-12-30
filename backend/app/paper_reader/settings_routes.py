from fastapi import APIRouter, Depends, HTTPException

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings

from .mineru_settings import resolve_mineru_token, write_local_mineru_token
from .settings_schemas import (
    MinerUSettingsResponse,
    MinerUSettingsUpdate,
    PaperReaderTranslationOptions,
)
from .settings_service import read_translation_options, write_translation_options

router = APIRouter(prefix="/settings")


@router.get("/translation-options", response_model=PaperReaderTranslationOptions)
def get_paper_reader_translation_options(
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperReaderTranslationOptions:
    """Return the user's translation options, migrating legacy defaults first.

    An unreadable stored settings file propagates StorageReadError and answers 503.
    """
    from app.llm.model_defaults_service import migrate_legacy_translation_default

    migrate_legacy_translation_default(current_user.clerk_user_id, current_user.username)
    return read_translation_options(current_user.username)


@router.put("/translation-options", response_model=PaperReaderTranslationOptions)
def save_paper_reader_translation_options(
    request: PaperReaderTranslationOptions,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperReaderTranslationOptions:
    """Update only the fields present in the request and return the complete settings.

    An unreadable stored settings file propagates StorageReadError and answers 503 without writing.
    """
    from app.llm.model_defaults_service import migrate_legacy_translation_default

    migrate_legacy_translation_default(current_user.clerk_user_id, current_user.username)
    try:
        return write_translation_options(current_user.username, request)
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.get("/mineru", response_model=MinerUSettingsResponse)
def get_mineru_settings(
    current_user: CurrentUser = Depends(get_current_user),
) -> MinerUSettingsResponse:
    """Report whether a MinerU token is available; the token itself is never returned."""
    return MinerUSettingsResponse(
        api_token_configured=bool(resolve_mineru_token(current_user.username)),
        editable=settings.is_local_mode,
    )


@router.put("/mineru", response_model=MinerUSettingsResponse)
def save_mineru_settings(
    request: MinerUSettingsUpdate,
    current_user: CurrentUser = Depends(get_current_user),
) -> MinerUSettingsResponse:
    """Store a self-hosted MinerU token; the hosted edition keeps credentials server-side."""
    if not settings.is_local_mode:
        raise HTTPException(status_code=403, detail="MinerU settings are managed by the server in the hosted edition")
    try:
        write_local_mineru_token(current_user.username, request.api_token)
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return MinerUSettingsResponse(
        api_token_configured=bool(resolve_mineru_token(current_user.username)),
        editable=True,
    )
