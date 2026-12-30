"""Suggested question preference routes, mounted at `/api/settings/suggested-prompts`."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from app.auth.dependencies import CurrentUser, get_current_user
from app.kernel.operations import OperationCaller, execute_operation
from app.shared.suggested_prompts import SaveSuggestedPrompts, SuggestedPromptsResponse

router = APIRouter(prefix="/settings")


@router.get("/suggested-prompts", response_model=SuggestedPromptsResponse)
def get_suggested_prompts(
    current_user: CurrentUser = Depends(get_current_user),
) -> SuggestedPromptsResponse:
    return execute_operation("settings.get_suggested_prompts", {}, OperationCaller.session(current_user))


@router.put("/suggested-prompts", response_model=SuggestedPromptsResponse)
def put_suggested_prompts(
    request: SaveSuggestedPrompts,
    current_user: CurrentUser = Depends(get_current_user),
) -> SuggestedPromptsResponse:
    return execute_operation("settings.save_suggested_prompts", request, OperationCaller.session(current_user))
