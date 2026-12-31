"""Per-purpose default model routes, mounted at `/api/settings`."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from app.auth.dependencies import CurrentUser, get_current_user

from .model_defaults_schemas import (
    InvalidatedDefaultResponse,
    ModelDefaultEntryResponse,
    ModelDefaultsResponse,
    ModelDefaultUpdateRequest,
    ProfileDefaultUpdateRequest,
)
from .model_defaults_service import (
    ResolvedModelDefault,
    resolve_model_defaults,
    save_model_default,
    save_profile_default,
)

router = APIRouter(prefix="/settings")


def _entry(resolved: ResolvedModelDefault) -> ModelDefaultEntryResponse:
    invalidated = (
        InvalidatedDefaultResponse(
            profile_id=resolved.invalidated.profile_id,
            profile_name=resolved.invalidated.profile_name,
            endpoint_id=resolved.invalidated.endpoint_id,
            model=resolved.invalidated.model,
            reason=resolved.invalidated.reason,  # type: ignore[arg-type]
        )
        if resolved.invalidated is not None
        else None
    )
    return ModelDefaultEntryResponse(
        profile_id=resolved.profile.profile_id if resolved.profile is not None else None,
        profile_name=resolved.profile.name if resolved.profile is not None else None,
        endpoint_id=resolved.endpoint_id,
        model=resolved.model,
        source=resolved.source,  # type: ignore[arg-type]
        invalidated=invalidated,
        thinking=resolved.thinking,
    )


def _response(defaults: dict[str, ResolvedModelDefault]) -> ModelDefaultsResponse:
    return ModelDefaultsResponse(defaults={purpose: _entry(entry) for purpose, entry in defaults.items()})


@router.get("/model-defaults", response_model=ModelDefaultsResponse)
def get_model_defaults(
    current_user: CurrentUser = Depends(get_current_user),
) -> ModelDefaultsResponse:
    return _response(
        resolve_model_defaults(
            current_user.clerk_user_id, current_user.username, role=current_user.effective_role
        )
    )


@router.put("/model-defaults/{purpose}", response_model=ModelDefaultsResponse)
def put_model_default(
    purpose: str,
    request: ModelDefaultUpdateRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> ModelDefaultsResponse:
    role = current_user.effective_role
    try:
        if isinstance(request, ProfileDefaultUpdateRequest):
            defaults = save_profile_default(
                current_user.clerk_user_id, current_user.username, purpose, request.profile_id, role=role
            )
        else:
            defaults = save_model_default(
                current_user.clerk_user_id,
                current_user.username,
                purpose,
                request.endpoint_id,
                request.model,
                request.thinking,
                role=role,
            )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _response(defaults)
