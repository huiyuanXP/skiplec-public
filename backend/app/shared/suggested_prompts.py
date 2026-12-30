"""Per-user suggested questions for Chat stored in the user settings directory.

Missing preferences return ``None`` so the client applies its own defaults; unreadable or
unwritable storage fails explicitly instead of silently resetting the user's prompts.
"""

from __future__ import annotations

from typing import Annotated

from pydantic import BaseModel, Field, field_validator

from app.kernel import operations as ops
from app.persistence.locking import named_lock
from app.shared.logger import get_logger
from app.shared.storage_utils import use_object_storage
from app.shared.user_documents import (
    SlugId,
    UserDocumentError,
    read_user_document,
    user_settings_file,
    write_user_document,
)

logger = get_logger(__name__)
Revision = Annotated[int, Field(strict=True, ge=0)]
SUGGESTED_PROMPTS_FILE = "suggested_prompts.json"
MAX_SUGGESTED_PROMPTS_VERSION = 1000
MAX_SUGGESTED_PROMPTS = 20
MAX_PROMPT_TEXT_CHARS = 300


class SuggestedPrompt(BaseModel):
    id: SlugId
    text: str = Field(..., min_length=1, max_length=MAX_PROMPT_TEXT_CHARS)

    @field_validator("text", mode="before")
    @classmethod
    def strip_text(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value


class SuggestedPrompts(BaseModel):
    version: int = Field(default=1, ge=1, le=MAX_SUGGESTED_PROMPTS_VERSION)
    from_chapters: bool = True
    prompts: list[SuggestedPrompt] = Field(default_factory=list, max_length=MAX_SUGGESTED_PROMPTS)

    @field_validator("prompts")
    @classmethod
    def ids_are_unique(cls, value: list[SuggestedPrompt]) -> list[SuggestedPrompt]:
        if len({prompt.id for prompt in value}) != len(value):
            raise ValueError("Prompt ids must be unique")
        return value


class SaveSuggestedPrompts(SuggestedPrompts, ops.OperationInput):
    base_version: Revision


class SuggestedPromptsDocument(SuggestedPrompts):
    revision: Revision = 0


class SuggestedPromptsResponse(BaseModel):
    preferences: SuggestedPrompts | None
    base_version: Revision


def get_suggested_prompts_path(username: str) -> str:
    return user_settings_file(username, SUGGESTED_PROMPTS_FILE)


def suggested_prompts(username: str, update: SaveSuggestedPrompts | None = None) -> SuggestedPromptsResponse:
    """Read a snapshot, optionally replacing it if the caller edited the current revision."""
    path = get_suggested_prompts_path(username)
    try:
        with named_lock(f"suggested-prompts:{username}"):
            document = read_user_document(path, SuggestedPromptsDocument, label="suggested prompts")
            revision = document.revision if document else 0
            if update is not None:
                if update.base_version != revision:
                    raise ops.conflict("Suggested prompts have changed. Reload before saving.")
                document = write_user_document(
                    path,
                    SuggestedPromptsDocument(**update.model_dump(exclude={"base_version"}), revision=revision + 1),
                    label="suggested prompts",
                    require_s3_sync=use_object_storage(),
                )
    except UserDocumentError as exc:
        logger.error("Suggested prompts storage failed: %s", exc, exc_info=True)
        raise ops.OperationError(
            "unavailable", 503, "Suggested prompts are temporarily unavailable", headers={"Retry-After": "1"}
        ) from exc
    if document is None:
        return SuggestedPromptsResponse(preferences=None, base_version=0)
    return SuggestedPromptsResponse(
        preferences=SuggestedPrompts.model_validate(document.model_dump(exclude={"revision"})),
        base_version=document.revision,
    )
