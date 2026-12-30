"""Per-user custom chat instruction routes."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator

from app.auth.dependencies import CurrentUser, get_current_user
from app.chat.instructions import (
    DEFAULT_CHAT_INSTRUCTION,
    delete_user_instruction,
    get_user_instruction,
    normalize_chat_instruction,
    set_user_instruction,
)
from app.chat.schemas import MAX_CHAT_INSTRUCTION_LENGTH

router = APIRouter()


class ChatInstructionRequest(BaseModel):
    instruction: str = Field(max_length=MAX_CHAT_INSTRUCTION_LENGTH)

    @field_validator("instruction", mode="before")
    @classmethod
    def _clean(cls, value):
        if not isinstance(value, str):
            raise ValueError("Chat instruction must be a string")
        return normalize_chat_instruction(value)


class ChatInstructionResponse(BaseModel):
    instruction: str
    default_instruction: str
    is_custom: bool
    max_length: int


def _response(stored: str | None) -> ChatInstructionResponse:
    return ChatInstructionResponse(
        instruction=stored if stored is not None else DEFAULT_CHAT_INSTRUCTION,
        default_instruction=DEFAULT_CHAT_INSTRUCTION,
        is_custom=stored is not None,
        max_length=MAX_CHAT_INSTRUCTION_LENGTH,
    )


@router.get("/instruction", response_model=ChatInstructionResponse)
def get_chat_instruction(current_user: CurrentUser = Depends(get_current_user)):
    """Return the caller's chat instruction, or the built-in default when none is stored."""
    return _response(get_user_instruction(current_user.clerk_user_id))


@router.put("/instruction", response_model=ChatInstructionResponse)
def put_chat_instruction(
    request: ChatInstructionRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Store a custom chat instruction for the caller."""
    try:
        saved = set_user_instruction(current_user.clerk_user_id, request.instruction)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    return _response(saved)


@router.delete("/instruction", response_model=ChatInstructionResponse)
def clear_chat_instruction(current_user: CurrentUser = Depends(get_current_user)):
    """Remove the caller's custom chat instruction so the default applies."""
    delete_user_instruction(current_user.clerk_user_id)
    return _response(None)
