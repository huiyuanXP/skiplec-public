"""Persistent cheat sheets: one Markdown file plus a JSON metadata sidecar per sheet.

Sheets live in the owner's namespace at `users/<username>/cheatsheets/<id>.md|json` and go
through `UniversalFileHandler`, so local disk and object storage behave the same. The JSON
sidecar is written last and marks the sheet as complete: listing reads sidecars only.
"""

from __future__ import annotations

import json
import os
import re
import secrets
from dataclasses import asdict, dataclass
from datetime import datetime, timezone

from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import get_user_app_dir

logger = get_logger(__name__)

SHEET_DIR = "cheatsheets"
LIST_LIMIT = 100
SHEET_ID = re.compile(r"^\d{8}T\d{6}-[0-9a-f]{6}$")


class ArtifactError(RuntimeError):
    """A cheat sheet could not be written to storage."""


@dataclass(frozen=True)
class SheetMeta:
    id: str
    scope_type: str
    scope_id: str
    title: str
    model: str
    created_at: str
    total_tokens: int
    note_count: int
    point_count: int
    omitted_points: int
    # False when no knowledge point of the user appears in the notes.
    personalized: bool
    # True when notes were cut to fit the source budget.
    sources_truncated: bool


def new_sheet_id(now: datetime) -> str:
    return f"{now.astimezone(timezone.utc):%Y%m%dT%H%M%S}-{secrets.token_hex(3)}"


class SheetArtifacts:
    """Sheets of one user; the username fixes the namespace."""

    def __init__(self, username: str) -> None:
        self._username = username

    def _path(self, sheet_id: str, extension: str) -> str:
        if not SHEET_ID.fullmatch(sheet_id):
            raise ValueError(f"Invalid cheat sheet id: {sheet_id!r}")
        return os.path.join(get_user_app_dir(self._username, SHEET_DIR), f"{sheet_id}.{extension}")

    def save(self, meta: SheetMeta, markdown: str) -> None:
        markdown_path, meta_path = self._path(meta.id, "md"), self._path(meta.id, "json")
        if not UniversalFileHandler.write_file(markdown_path, markdown, require_s3_sync=True):
            raise ArtifactError("Failed to store the cheat sheet")
        if not UniversalFileHandler.write_file(meta_path, json.dumps(asdict(meta)), require_s3_sync=True):
            UniversalFileHandler.remove(markdown_path)
            raise ArtifactError("Failed to store the cheat sheet")

    def _read_meta(self, sheet_id: str) -> SheetMeta | None:
        raw = UniversalFileHandler.read_file(self._path(sheet_id, "json"))
        if raw is None:
            return None
        try:
            return SheetMeta(**json.loads(raw))
        except (ValueError, TypeError):
            logger.warning(
                "Unreadable cheat sheet metadata",
                extra={"event_domain": "cheatsheet", "event_action": "meta_read", "event_outcome": "failure"},
            )
            return None

    def read_strict(self, sheet_id: str) -> tuple[SheetMeta | None, str | None]:
        """Read the sidecar and body from the authoritative store for task recovery.

        A None member is confirmed absent; a failed or unreadable read raises ArtifactError.
        """
        if not SHEET_ID.fullmatch(sheet_id):
            raise ValueError(f"Invalid cheat sheet id: {sheet_id!r}")
        try:
            meta_raw = UniversalFileHandler.read_file(self._path(sheet_id, "json"), strict=True)
            markdown = UniversalFileHandler.read_file(self._path(sheet_id, "md"), strict=True)
        except Exception as exc:
            raise ArtifactError("Failed to read the cheat sheet") from exc
        if meta_raw is None:
            return None, markdown
        try:
            return SheetMeta(**json.loads(meta_raw)), markdown
        except (ValueError, TypeError) as exc:
            raise ArtifactError("Unreadable cheat sheet metadata") from exc

    def remove(self, sheet_id: str) -> bool:
        """Delete a sheet, metadata first so it leaves the listing at once; False when either file stayed."""
        removed = True
        for extension in ("json", "md"):
            try:
                ok = UniversalFileHandler.remove(self._path(sheet_id, extension), strict=True)
            except Exception:
                logger.exception(
                    "Cheat sheet file removal raised",
                    extra={"event_domain": "cheatsheet", "event_action": "delete", "event_outcome": "failure"},
                )
                ok = False
            removed = ok and removed
        return removed

    def recent(self, limit: int = LIST_LIMIT) -> list[SheetMeta]:
        """Newest sheets first; ids start with a UTC timestamp, so name order is time order."""
        directory = get_user_app_dir(self._username, SHEET_DIR)
        names = sorted(
            (os.path.basename(path)[: -len(".json")] for path in UniversalFileHandler.list_files(directory, "*.json")),
            reverse=True,
        )
        found: list[SheetMeta] = []
        for name in names:
            meta = self._read_meta(name) if SHEET_ID.fullmatch(name) else None
            if meta is not None:
                found.append(meta)
            if len(found) == limit:
                break
        return found

    def get(self, sheet_id: str) -> tuple[SheetMeta, str] | None:
        if not SHEET_ID.fullmatch(sheet_id):
            return None
        meta = self._read_meta(sheet_id)
        markdown = UniversalFileHandler.read_file(self._path(sheet_id, "md")) if meta else None
        if meta is None or markdown is None:
            return None
        return meta, markdown
