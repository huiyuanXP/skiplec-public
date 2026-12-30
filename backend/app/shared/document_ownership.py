"""The single ownership rule separating the notes and papers subsystems.

A document belongs to exactly one subsystem by its creation source:

- A paper is uploaded into the user's `PaperReader` namespace and marked by
  `paper_reader_metadata.json`.
- A note is created in the user's tasks namespace as a root Markdown or HTML file.

Lists, search and document access use this rule so an uploaded paper never
appears in notes and a generated note never appears in the paper library.
"""

from __future__ import annotations

import os
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.shared.path_helper import get_app_path
from app.shared.s3_service import S3Service
from app.shared.storage_utils import use_object_storage
from app.shared.user_paths import is_task_folder_name, validate_username

PAPER_READER_DIR_NAME = "PaperReader"
PAPER_READER_METADATA_FILE = "paper_reader_metadata.json"
# Every uploaded paper has one Markdown document in its own namespace.
PAPER_READER_MARKDOWN_FILE = "note.md"
# A paper chat's note id is this prefix followed by the paper task id.
PAPER_CHAT_KEY_PREFIX = "paper/"
# Remote listings are shared briefly across requests so note autosaves and asset
# bursts reuse one scan; paper writes invalidate the owner's entry immediately.
PAPER_DOCUMENT_IDS_CACHE_TTL_SECONDS = 5.0

_REMOTE_CACHE_LOCK = threading.Lock()
_REMOTE_CACHE: dict[str, tuple[float, frozenset[str]]] = {}


class DocumentOwnershipStorageError(RuntimeError):
    """Uploaded-paper ownership metadata could not be scanned from storage."""


@dataclass
class _RequestOwnershipState:
    s3_service: S3Service | None = None


_request_state: ContextVar[_RequestOwnershipState | None] = ContextVar(
    "document_ownership_request_state", default=None
)


@contextmanager
def document_ownership_request_scope() -> Iterator[None]:
    """One ownership scope per HTTP request, sharing one S3 client across checks."""
    token = _request_state.set(_RequestOwnershipState())
    try:
        yield
    finally:
        _request_state.reset(token)


class DocumentOwnershipMiddleware:
    """Open the request ownership scope for every HTTP request."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        with document_ownership_request_scope():
            await self.app(scope, receive, send)


def _s3_service() -> S3Service:
    state = _request_state.get()
    if state is None:
        return S3Service()
    if state.s3_service is None:
        state.s3_service = S3Service()
    return state.s3_service


def invalidate_paper_document_ids(username: str | None = None) -> None:
    """Drop cached remote paper listings after a paper write or delete."""
    with _REMOTE_CACHE_LOCK:
        if username is None:
            _REMOTE_CACHE.clear()
            return
        try:
            safe_username = validate_username(username)
        except ValueError:
            safe_username = username
        _REMOTE_CACHE.pop(safe_username, None)


def clear_paper_document_ids_cache() -> None:
    """Clear cached remote paper listings; used between test cases."""
    invalidate_paper_document_ids()


def is_valid_document_id(document_id: str) -> bool:
    """Whether `document_id` names exactly one folder of its own.

    Task folder resolution strips surrounding whitespace, so a padded id would reach another folder.
    """
    return document_id == document_id.strip() and is_task_folder_name(document_id)


def paper_reader_root_dir(username: str) -> Path:
    """The user's paper library path; it exists once the first paper is stored."""
    return Path(get_app_path(os.path.join("users", validate_username(username), PAPER_READER_DIR_NAME)))


def paper_document_exists(
    *,
    document_dir: Path,
    use_s3: bool,
    read_remote_metadata: Callable[[], dict[str, Any] | None],
) -> bool:
    """The ownership decision: a paper exists when its PaperReader metadata marker exists.

    When object storage is active, the shared object copy is authoritative and the
    local directory is only a per-instance cache; a local marker without a remote
    metadata object belongs to a paper another instance deleted.
    """
    if use_s3:
        try:
            return read_remote_metadata() is not None
        except Exception:
            return False
    return Path(document_dir, PAPER_READER_METADATA_FILE).is_file()


def _local_paper_document_ids(safe_username: str) -> set[str]:
    try:
        root_dir = paper_reader_root_dir(safe_username)
        if not root_dir.is_dir():
            return set()
        return {
            entry.name
            for entry in root_dir.iterdir()
            if is_valid_document_id(entry.name) and (entry / PAPER_READER_METADATA_FILE).is_file()
        }
    except OSError as exc:
        raise DocumentOwnershipStorageError("Failed to list local uploaded papers") from exc


def _remote_paper_document_ids(safe_username: str) -> set[str]:
    now = time.monotonic()
    with _REMOTE_CACHE_LOCK:
        cached = _REMOTE_CACHE.get(safe_username)
        if cached is not None and cached[0] > now:
            return set(cached[1])
    prefix = f"users/{safe_username}/{PAPER_READER_DIR_NAME}/"
    try:
        items = _s3_service().list_files_strict(prefix=prefix)
    except Exception as exc:
        raise DocumentOwnershipStorageError("Failed to list uploaded papers") from exc
    try:
        remote_ids = set()
        for item in items:
            key = item.get("name") or ""
            if not key.startswith(prefix):
                continue
            parts = key[len(prefix) :].split("/")
            if len(parts) == 2 and parts[1] == PAPER_READER_METADATA_FILE and is_valid_document_id(parts[0]):
                remote_ids.add(parts[0])
    except Exception as exc:
        raise DocumentOwnershipStorageError("Failed to read uploaded paper listing") from exc
    with _REMOTE_CACHE_LOCK:
        _REMOTE_CACHE[safe_username] = (
            time.monotonic() + PAPER_DOCUMENT_IDS_CACHE_TTL_SECONDS,
            frozenset(remote_ids),
        )
    return remote_ids


def paper_document_ids(username: str) -> set[str]:
    """Every uploaded paper id owned by `username`; raises when a listing fails."""
    try:
        safe_username = validate_username(username)
    except ValueError:
        return set()
    if use_object_storage():
        return _remote_paper_document_ids(safe_username)
    return _local_paper_document_ids(safe_username)
