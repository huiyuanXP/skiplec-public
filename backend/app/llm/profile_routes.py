"""Profile CRUD routes, mounted at `/api/settings`."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel

from app.auth.dependencies import CurrentUser, get_current_user

from . import profile_service, profile_store
from .profile_store import Profile

router = APIRouter(prefix="/settings")


class ProfileWriteRequest(BaseModel):
    name: str
    provider_id: str
    model: str
    endpoint_id: str = ""
    mode: str = ""
    thinking: str = ""
    system_prompt: str = ""


class ProfileResponse(BaseModel):
    profile_id: str
    name: str
    provider_id: str
    endpoint_id: str
    model: str
    mode: str
    thinking: str
    system_prompt: str


class ProfileListResponse(BaseModel):
    profiles: list[ProfileResponse]


def _profile_response(profile: Profile) -> ProfileResponse:
    return ProfileResponse(
        profile_id=profile.profile_id,
        name=profile.name,
        provider_id=profile.provider_id,
        endpoint_id=profile.endpoint_id,
        model=profile.model,
        mode=profile.mode,
        thinking=profile.thinking,
        system_prompt=profile.system_prompt,
    )


@router.get("/profiles", response_model=ProfileListResponse)
def get_profiles(current_user: CurrentUser = Depends(get_current_user)) -> ProfileListResponse:
    return ProfileListResponse(
        profiles=[
            _profile_response(profile)
            for profile in profile_store.list_profiles(current_user.clerk_user_id)
        ]
    )


@router.post("/profiles", response_model=ProfileResponse)
def post_profile(
    request: ProfileWriteRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> ProfileResponse:
    try:
        profile = profile_service.create_profile(
            current_user.clerk_user_id, **request.model_dump()
        )
    except profile_service.ProfileValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _profile_response(profile)


@router.put("/profiles/{profile_id}", response_model=ProfileResponse)
def put_profile(
    profile_id: str,
    request: ProfileWriteRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> ProfileResponse:
    try:
        profile = profile_service.update_profile(
            current_user.clerk_user_id, profile_id, **request.model_dump()
        )
    except profile_service.ProfileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except profile_service.ProfileValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _profile_response(profile)


@router.delete("/profiles/{profile_id}", status_code=204)
def delete_profile(
    profile_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> Response:
    try:
        profile_service.delete_profile(current_user.clerk_user_id, profile_id)
    except profile_service.ProfileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return Response(status_code=204)
