"""Per-user settings documents stored through UniversalFileHandler.

Each caller keeps its own path, model and error wording; this module owns the shared
read, JSON decode, validation and normalized write steps.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, TypeVar

from pydantic import BaseModel, StringConstraints

from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import get_user_app_path, validate_username

ModelT = TypeVar("ModelT", bound=BaseModel)

SlugId = Annotated[str, StringConstraints(pattern=r"^[a-z0-9][a-z0-9-]{0,63}$")]


class UserDocumentError(RuntimeError):
    """A per-user settings document could not be read, validated or written."""

    def __init__(self, reason: str, message: str) -> None:
        self.reason = reason
        super().__init__(message)


def user_settings_file(username: str, file_name: str) -> str:
    return str(Path(get_user_app_path(validate_username(username), "settings"), file_name))


def read_user_document(
    path: str,
    model: type[ModelT],
    *,
    label: str,
    handler: type[UniversalFileHandler] = UniversalFileHandler,
) -> ModelT | None:
    try:
        content = handler.read_file(path, strict=True)
    except Exception as exc:
        raise UserDocumentError("read", f"The stored {label} could not be read") from exc
    if content is None:
        return None
    try:
        raw = json.loads(content)
    except json.JSONDecodeError as exc:
        raise UserDocumentError("json", f"The stored {label} is not valid JSON") from exc
    if not isinstance(raw, dict):
        raise UserDocumentError("object", f"The stored {label} is not a JSON object")
    try:
        return model.model_validate(raw)
    except ValueError as exc:
        raise UserDocumentError("invalid", f"The stored {label} is invalid") from exc


def write_user_document(
    path: str,
    document: ModelT,
    *,
    label: str,
    require_s3_sync: bool,
    handler: type[UniversalFileHandler] = UniversalFileHandler,
) -> ModelT:
    normalized = type(document).model_validate(document.model_dump())
    content = json.dumps(normalized.model_dump(), ensure_ascii=False, indent=2, sort_keys=True)
    try:
        written = handler.write_file(
            path,
            content,
            require_s3_sync=require_s3_sync,
            sync_search_index=False,
            content_type="application/json",
        )
    except Exception as exc:
        raise UserDocumentError("save", f"Failed to save {label}") from exc
    if not written:
        raise UserDocumentError("save", f"Failed to save {label}")
    return normalized
