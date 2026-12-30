"""Storage of the Lens workspace: one JSON document per paper in the owner's task namespace.

`users/<username>/tasks/<task_id>/paper_reader_lens_workspace.json` holds
`{version, updated_at, workspace}` and is written through `UniversalFileHandler`, so local disk
and object storage behave the same and the username fixes the tenant. Moving the uploaded paper
to the trash keeps the file; permanently deleting the paper removes it.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path

from pydantic import TypeAdapter

from app.kernel.artifacts import Artifact, get_artifact_store, workspace_for_task_folder
from app.kernel.projection_locks import workspace_owner_task
from app.notes import highlight_undo
from app.notes.note_helpers import _get_task_lock
from app.persistence.locking import NamedLockTimeout, named_lock
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder

from .lens_schemas import MAX_ANNOTATIONS, LensAnnotation, LensWorkspace, LensWorkspaceUndoResponse

logger = get_logger(__name__)

LENS_WORKSPACE_FILE = "paper_reader_lens_workspace.json"
MAX_WORKSPACE_BYTES = 2_000_000


def _intervals(item: dict) -> dict[str, tuple[tuple[int, int], tuple[int, int]]]:
    def position(point: dict) -> tuple[int, int]:
        return (0 if point["part"] == "source" else 1, point["offset"])

    start, end = item["anchor"]["start"], item["anchor"]["end"]
    blocks = set(item["blockIds"]) | {start["blockId"], end["blockId"]}
    # The bound after translation covers an entire intervening block of any length.
    return {
        block: (
            position(start) if block == start["blockId"] else (0, 0),
            position(end) if block == end["blockId"] else (2, 0),
        )
        for block in blocks
    }


def _overlaps(left: dict, right: dict) -> bool:
    if not all(item.get("color") and item.get("anchor") for item in (left, right)):
        return False
    a, b = _intervals(left), _intervals(right)
    return any(max(a[key][0], b[key][0]) < min(a[key][1], b[key][1]) for key in a.keys() & b.keys())


PAPER_HIGHLIGHT_TRACK = highlight_undo.HighlightTrack(
    kind="paper.annotations",
    position_fields=frozenset({"anchor", "blockIds"}),
    overlaps=_overlaps,
    snapshot=TypeAdapter(list[LensAnnotation]),
)


class LensWorkspaceError(RuntimeError):
    """The workspace file could not be written, or holds content this version cannot read."""


class LensWorkspaceConflictError(RuntimeError):
    """The stored version moved past the version the save was based on."""

    def __init__(self, current_version: int) -> None:
        self.current_version = current_version
        super().__init__("The Lens workspace changed since it was loaded")


class LensWorkspacePaperReplacedError(RuntimeError):
    """The paper was deleted and uploaded again; the save carries the old paper's marker."""

    def __init__(self, current_version: int) -> None:
        self.current_version = current_version
        super().__init__("The paper was uploaded again since the workspace was loaded")


class LensWorkspaceTooLargeError(ValueError):
    """The merged workspace exceeds the annotation count or serialized size limit."""


class LensWorkspaceNotFoundError(LookupError):
    """The paper does not exist for the user."""


@contextmanager
def locked_lens(username: str, task_id: str) -> Iterator[None]:
    """Serialize Lens workspace saves and paper deletion for one paper across processes."""
    with _get_task_lock(username, f"lens:{task_id}"), named_lock(f"lens:{username}:{task_id}"):
        yield


def get_lens_workspace_path(username: str, task_id: str) -> str:
    return str(Path(resolve_user_task_folder(username, task_id), LENS_WORKSPACE_FILE))


def read_lens_document(username: str, task_id: str) -> tuple[int, LensWorkspace]:
    """Return version zero and the empty workspace until the first save.

    A file that exists but cannot be read or does not match the schema raises `LensWorkspaceError`:
    reading it as "no workspace" would let the next save overwrite the stored one.
    """
    path = get_lens_workspace_path(username, task_id)
    raw = UniversalFileHandler.read_file(path)
    if not raw:
        if UniversalFileHandler.exists(path):
            raise LensWorkspaceError("The stored Lens workspace could not be read")
        return 0, LensWorkspace()
    try:
        document = json.loads(raw)
        return int(document["version"]), LensWorkspace.model_validate(document["workspace"])
    except (ValueError, KeyError, TypeError) as exc:
        logger.warning(
            "Unreadable Lens workspace file",
            extra={"event_domain": "paper_reader", "event_action": "lens_read", "event_outcome": "failure"},
        )
        raise LensWorkspaceError("The stored Lens workspace does not match the current format") from exc


def read_paper_created_at(username: str, task_id: str) -> str:
    """The paper's upload marker, or "" for metadata written before it existed.

    Raises `FileNotFoundError` when the paper metadata is absent and `LensWorkspaceError` when
    it cannot be read.
    """
    from . import storage_service

    try:
        metadata = storage_service.get_document_metadata(username, task_id)
    except FileNotFoundError:
        raise
    except (storage_service.PaperReaderStorageError, StorageReadError, OSError, ValueError) as exc:
        raise LensWorkspaceError("The paper metadata could not be read") from exc
    created_at = metadata.get("created_at")
    return created_at if isinstance(created_at, str) else ""


def _current_for_write(username: str, task_id: str, paper_created_at: str | None = None) -> tuple[int, LensWorkspace]:
    from .translation_service import translation_source_exists

    if not translation_source_exists(username, task_id):
        raise LensWorkspaceNotFoundError("Paper not found")
    try:
        marker = read_paper_created_at(username, task_id)
    except FileNotFoundError as exc:
        raise LensWorkspaceNotFoundError("Paper not found") from exc
    version, current = read_lens_document(username, task_id)
    if paper_created_at is not None and marker != paper_created_at:
        raise LensWorkspacePaperReplacedError(version)
    return version, current


def _artifact_workspace(username: str, task_id: str) -> str:
    return workspace_for_task_folder(resolve_user_task_folder(username, task_id))


def _annotations(workspace: LensWorkspace) -> list[dict]:
    return [item.model_dump(by_alias=True, mode="json") for item in workspace.annotations]


def _write_next(
    username: str,
    task_id: str,
    version: int,
    workspace: LensWorkspace,
    *,
    previous: LensWorkspace | None,
    undo_group_id: str | None = None,
) -> int:
    payload = workspace.model_dump(by_alias=True, mode="json")
    if len(json.dumps(payload, ensure_ascii=False).encode("utf-8")) > MAX_WORKSPACE_BYTES:
        raise LensWorkspaceTooLargeError(f"The workspace exceeds {MAX_WORKSPACE_BYTES // 1_000_000} MB")
    # Rewind already committed the new artifact head and only needs the file projection.
    if previous is not None and previous.annotations != workspace.annotations:
        try:
            highlight_undo.record_change(
                _artifact_workspace(username, task_id),
                PAPER_HIGHLIGHT_TRACK,
                _annotations(previous),
                payload["annotations"],
                username=username,
                group_id=undo_group_id,
            )
        except NamedLockTimeout:
            raise
        except Exception as exc:
            raise LensWorkspaceError("Failed to store the Lens workspace") from exc

    document = {
        "version": version + 1,
        "updated_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "workspace": payload,
    }
    path = get_lens_workspace_path(username, task_id)
    if not UniversalFileHandler.write_file(path, json.dumps(document, ensure_ascii=False), require_s3_sync=True):
        raise LensWorkspaceError("Failed to store the Lens workspace")
    return version + 1


def save_lens_workspace(
    username: str,
    task_id: str,
    base_version: int,
    workspace: LensWorkspace,
    paper_created_at: str,
    undo_group_id: str | None = None,
) -> int:
    """Check the upload marker before the version so a stale tab cannot edit a replacement paper."""
    with locked_lens(username, task_id):
        version, current = _current_for_write(username, task_id, paper_created_at)
        if base_version != version:
            raise LensWorkspaceConflictError(version)
        return _write_next(username, task_id, version, workspace, previous=current, undo_group_id=undo_group_id)


def _with_annotations(current: LensWorkspace, annotations: list[dict]) -> LensWorkspace:
    # A deletion can be undone after the user has filled the available annotation slots.
    if len(annotations) > MAX_ANNOTATIONS:
        raise LensWorkspaceTooLargeError(f"The workspace exceeds {MAX_ANNOTATIONS} annotations")
    return LensWorkspace.model_validate({**current.model_dump(exclude={"annotations"}), "annotations": annotations})


def undo_lens_annotations(
    username: str, task_id: str, paper_created_at: str, undo_group_id: str
) -> LensWorkspaceUndoResponse:
    with locked_lens(username, task_id):
        version, current = _current_for_write(username, task_id, paper_created_at)
        before = _annotations(current)
        try:
            restored = highlight_undo.undo_change(
                _artifact_workspace(username, task_id), PAPER_HIGHLIGHT_TRACK, undo_group_id, before
            )
        except (highlight_undo.HighlightUndoUnavailable, NamedLockTimeout):
            raise
        except Exception as exc:
            raise LensWorkspaceError("The stored Lens workspace could not be read") from exc
        if restored is not None and restored != before:
            updated = _with_annotations(current, restored)
            version = _write_next(username, task_id, version, updated, previous=current)
            current = updated
        return LensWorkspaceUndoResponse(
            task_id=task_id,
            version=version,
            paper_created_at=paper_created_at,
            workspace=current,
            undone=restored is not None,
        )


def _rewind_owner(workspace: str) -> tuple[str, str]:
    owner = workspace_owner_task(workspace)
    if owner is None:
        raise LensWorkspaceError("Invalid paper annotations workspace")
    return owner


def rewind_lock(workspace: str):
    return locked_lens(*_rewind_owner(workspace))


def apply_rewind(workspace: str, artifact: Artifact) -> None:
    username, task_id = _rewind_owner(workspace)
    version, current = _current_for_write(username, task_id)
    updated = _with_annotations(current, get_artifact_store().read_json(artifact))
    if updated.annotations != current.annotations:
        _write_next(username, task_id, version, updated, previous=None)


def delete_lens_workspace(username: str, task_id: str) -> bool:
    return UniversalFileHandler.remove(get_lens_workspace_path(username, task_id), strict=True)
