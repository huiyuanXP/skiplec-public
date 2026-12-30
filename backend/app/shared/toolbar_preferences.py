"""Per-user reading toolbar preferences stored in the user settings directory.

The API is deliberately action-id agnostic: the frontend registry owns the available actions and
their defaults, while the server stores only the user's saved versioned preference document.
Missing preferences return ``None`` so the client can apply its own defaults; unreadable or
unwritable storage fails explicitly instead of silently resetting the user's choices.
"""

from __future__ import annotations

from pydantic import BaseModel, Field, field_validator

from app.shared.path_helper import UniversalFileHandler
from app.shared.storage_utils import use_object_storage
from app.shared.user_documents import (
    SlugId,
    UserDocumentError,
    read_user_document,
    user_settings_file,
    write_user_document,
)

TOOLBAR_PREFERENCES_FILE = "toolbar_preferences.json"
MAX_TOOLBAR_PREFERENCES_VERSION = 1000
MAX_TOOLBAR_ACTIONS = 200

ToolbarActionId = SlugId

_READ_ERRORS = {
    "read": "The stored toolbar preferences could not be read",
    "json": "The stored toolbar preferences are not valid JSON",
    "object": "The stored toolbar preferences are not a JSON object",
    "invalid": "The stored toolbar preferences are invalid",
}


def _unique_ids(values: list[str]) -> list[str]:
    if len(set(values)) != len(values):
        raise ValueError("Action ids must be unique")
    return values


class ToolbarPreferences(BaseModel):
    version: int = Field(default=1, ge=1, le=MAX_TOOLBAR_PREFERENCES_VERSION)
    top: list[ToolbarActionId] = Field(default_factory=list, max_length=MAX_TOOLBAR_ACTIONS)
    floating: list[ToolbarActionId] = Field(default_factory=list, max_length=MAX_TOOLBAR_ACTIONS)
    hidden: list[ToolbarActionId] = Field(default_factory=list, max_length=MAX_TOOLBAR_ACTIONS)

    @field_validator("top", "floating", "hidden")
    @classmethod
    def ids_are_unique(cls, value: list[str]) -> list[str]:
        return _unique_ids(value)


class ToolbarPreferencesResponse(BaseModel):
    preferences: ToolbarPreferences | None = None


class ToolbarPreferencesStorageError(RuntimeError):
    """The stored toolbar preferences could not be read or written."""


def get_toolbar_preferences_path(username: str) -> str:
    return user_settings_file(username, TOOLBAR_PREFERENCES_FILE)


def read_toolbar_preferences(username: str) -> ToolbarPreferences | None:
    try:
        return read_user_document(
            get_toolbar_preferences_path(username),
            ToolbarPreferences,
            label="toolbar preferences",
            handler=UniversalFileHandler,
        )
    except UserDocumentError as exc:
        raise ToolbarPreferencesStorageError(_READ_ERRORS.get(exc.reason, str(exc))) from exc


def write_toolbar_preferences(username: str, preferences: ToolbarPreferences) -> ToolbarPreferences:
    try:
        return write_user_document(
            get_toolbar_preferences_path(username),
            preferences,
            label="toolbar preferences",
            require_s3_sync=use_object_storage(),
            handler=UniversalFileHandler,
        )
    except UserDocumentError as exc:
        raise ToolbarPreferencesStorageError("Failed to save toolbar preferences") from exc
