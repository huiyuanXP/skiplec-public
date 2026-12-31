"""Source materials of finished notes: listing, replacing, deleting and source-change state.

A note's source materials are persisted in `.source_materials.json` inside its task folder.
`source_materials_state.ensure_state` builds that file once for notes created before it existed,
from parse task inputs or the recognised material files in the folder root, and every reader
uses the stored entries as the single source of truth.

Replacing a material swaps the stored file, updates the stored entry and the task input keys
while the note body stays unchanged. Replacing, deleting or restoring a material records its
kind in `.source_change.json` inside the task folder so the note can show the "sources changed"
banner. `clear_source_change(user, task_folder, expected_changed_at=...)` is called when stepwise
regeneration starts or retries; the timestamp comparison and removal share the folder lock so a
newer source change recorded during regeneration stays pending.

Deletion commits a verified Trash copy and marker before removing the original under a second
folder lock. The Trash sidecar tracks deleting, trashed and restoring so retries can reuse a
staged copy or recognize an interrupted restore. Restoration keeps the copy until the marker
removal commits.

Adding a recording copies its staged or inline upload under the next free root name and adds
the media entry (with its subtitle) to `.source_materials.json`; stored files and earlier
recordings stay untouched.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
import uuid
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import HTTPException

from app.auth.dependencies import CurrentUser
from app.core.errors import capture_error
from app.document_parsing.description_carryover import preserve_slide_deck
from app.document_parsing.presigned_upload import (
    MAX_PRESIGNED_FILE_SIZE,
    added_material_staging_filename,
    material_staging_filename,
    validate_s3_key,
)
from app.document_parsing.source_files import (
    SUBTITLE_UNREADABLE,
    available_source_name,
    check_upload_type,
    decode_uploaded_subtitle,
    is_reserved_source_name,
)
from app.document_parsing.task_service import Task, task_manager
from app.document_parsing.unfinished_folders import has_finished_note, task_folder_inventory
from app.kernel.artifact_legacy import (
    ensure_task_artifacts,
    register_source_artifacts,
    uploaded_source_reference,
)
from app.kernel.artifacts import (
    best_effort_record,
    pin_source_references,
    supersede_artifact_head,
    workspace_for_task_folder,
)
from app.notes import source_materials_state, trash_store
from app.notes.course_store import get_course_store
from app.notes.note_helpers import _get_task_lock
from app.notes.routes import list_user_notes
from app.notes.source_materials_state import (
    _ROLE_KIND,
    _ROLE_ORDER,
    MaterialEntry,
    MaterialKind,
    MaterialRole,
)
from app.notes.source_materials_state import (
    task_belongs_to_folder as _task_belongs_to_folder,
)
from app.notes.trash_store import get_trash_store
from app.persistence.locking import named_lock
from app.shared.document_ownership import paper_document_ids
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler, build_s3_key
from app.shared.pdf_manifest import PdfManifestDamaged, pdf_hash_for_name, read_pdf_manifest
from app.shared.s3_service import S3Service
from app.shared.storage_utils import use_object_storage
from app.shared.user_paths import get_user_app_path, resolve_user_task_folder

logger = get_logger(__name__)

SOURCE_CHANGE_FILE = ".source_change.json"
TRASH_ROOT = ".trash/materials"
_SOURCE_ARTIFACT_KINDS: dict[str, str] = {
    "slides": "source.slides",
    "media": "source.recording",
    "subtitle": "source.subtitle",
}
_TRASH_ITEM_PATTERN = re.compile(r"^[a-f0-9]{32}$")
_EXPECTED_CHANGED_AT_UNSET = object()


@dataclass(frozen=True)
class Material:
    id: str
    name: str
    kind: MaterialKind
    role: MaterialRole
    relative_path: str
    source_keys: tuple[str, ...] = field(default_factory=tuple)

    def as_dict(self) -> dict[str, str]:
        return {"id": self.id, "name": self.name, "kind": self.kind, "role": self.role}


@dataclass(frozen=True)
class AddedRecording:
    media_key: str
    media_name: str
    subtitle_key: str | None = None


# --- Paths and locking ----------------------------------------------------------------


def _validate_folder_name(task_folder: str) -> str:
    if not task_folder or task_folder in (".", "..") or task_folder.startswith("."):
        raise HTTPException(status_code=400, detail="Invalid task folder")
    if "/" in task_folder or "\\" in task_folder or ".." in task_folder:
        raise HTTPException(status_code=400, detail="Invalid task folder")
    return task_folder


def _folder_path(username: str, task_folder: str) -> str:
    _validate_folder_name(task_folder)
    try:
        return resolve_user_task_folder(username, task_folder)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@contextmanager
def _folder_lock(username: str, task_folder: str) -> Iterator[None]:
    with _get_task_lock(username, task_folder), named_lock(f"materials:{username}:{task_folder}"):
        yield


def _material_id(role: str, relative_path: str) -> str:
    return hashlib.sha256(f"{role}:{relative_path}".encode()).hexdigest()[:24]


# --- Enumerating materials --------------------------------------------------------------


def enumerate_materials(
    username: str,
    task_folder: str,
    *,
    files: set[str] | None = None,
    tasks: Mapping[str, Task] | None = None,
) -> list[Material]:
    """List the note folder's source materials in a stable order."""
    if files is None:
        files = task_folder_inventory(username).get(task_folder, set())
    all_tasks = tasks if tasks is not None else task_manager.get_all_tasks()
    entries = source_materials_state.ensure_state(
        username=username,
        task_folder=task_folder,
        folder_path=_folder_path(username, task_folder),
        files=files,
        tasks=all_tasks,
    )
    return _materials_from_entries(entries, files)


def _materials_from_entries(entries: list[MaterialEntry], files: set[str]) -> list[Material]:
    materials = [
        Material(
            id=_material_id(entry.role, entry.relative_path),
            name=entry.original_name,
            kind=_ROLE_KIND[entry.role],
            role=entry.role,
            relative_path=entry.relative_path,
            source_keys=entry.keys,
        )
        for entry in entries
        if entry.relative_path in files
    ]
    return sorted(materials, key=_sort_key)


def _sort_key(material: Material) -> tuple[int, str]:
    return (_ROLE_ORDER.get(material.role, 9), material.relative_path.lower())


def require_note(
    current_user: CurrentUser,
    task_folder: str,
    *,
    inventory: dict[str, set[str]] | None = None,
) -> set[str]:
    """Resolve a finished note's folder for the current user or answer 400/404."""
    return _require_note_inventory(current_user, task_folder, inventory)


def _require_note_inventory(
    current_user: CurrentUser, task_folder: str, inventory: dict[str, set[str]] | None = None
) -> set[str]:
    _folder_path(current_user.username, task_folder)
    if task_folder in paper_document_ids(current_user.username):
        raise HTTPException(status_code=404, detail="Note not found")
    task_inventory = inventory if inventory is not None else task_folder_inventory(current_user.username)
    files = task_inventory.get(task_folder)
    if files is None or not has_finished_note(files):
        raise HTTPException(status_code=404, detail="Note not found")
    return files


# --- Source-change state ----------------------------------------------------------------


def _source_change_path(username: str, task_folder: str) -> str:
    return os.path.join(_folder_path(username, task_folder), SOURCE_CHANGE_FILE)


def _empty_source_change() -> dict[str, Any]:
    return {"changed": False, "kinds": [], "changed_at": None}


def _normalize_kinds(values: Iterable[Any]) -> list[MaterialKind]:
    kinds = {value for value in values if value in _ROLE_KIND.values()}
    return [kind for kind in ("slides", "media") if kind in kinds]


def _kinds_from_json(value: Any) -> list[MaterialKind]:
    if not isinstance(value, list):
        return []
    return _normalize_kinds(value)


def _read_source_change(username: str, task_folder: str) -> dict[str, Any]:
    raw = UniversalFileHandler.read_file(_source_change_path(username, task_folder), strict=True)
    if not raw:
        return _empty_source_change()
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return _empty_source_change()
    if not isinstance(data, dict):
        return _empty_source_change()
    kinds = _kinds_from_json(data.get("kinds"))
    changed_at = data.get("changed_at")
    if not kinds:
        return _empty_source_change()
    return {
        "changed": True,
        "kinds": kinds,
        "changed_at": changed_at if isinstance(changed_at, str) and changed_at else None,
    }


def _write_source_change(username: str, task_folder: str, kinds: list[MaterialKind], changed_at: str) -> bool:
    payload = {"changed": True, "kinds": kinds, "changed_at": changed_at}
    return UniversalFileHandler.write_file(
        _source_change_path(username, task_folder),
        json.dumps(payload, ensure_ascii=False),
        require_s3_sync=True,
        sync_search_index=False,
    )


def _record_source_change_locked(username: str, task_folder: str, kind: MaterialKind) -> dict[str, Any]:
    current = _read_source_change(username, task_folder)
    kinds = _normalize_kinds([*current["kinds"], kind])
    changed_at = datetime.now(UTC).isoformat()
    if not _write_source_change(username, task_folder, kinds, changed_at):
        raise HTTPException(status_code=503, detail="Failed to save the source-change state")
    return {"changed": True, "kinds": kinds, "changed_at": changed_at}


def _restore_source_change_snapshot(username: str, task_folder: str, snapshot: dict[str, Any]) -> None:
    """Best-effort rollback of the sidecar after a material change fails."""
    try:
        if snapshot.get("changed"):
            kinds = _kinds_from_json(snapshot.get("kinds"))
            changed_at = snapshot.get("changed_at") or datetime.now(UTC).isoformat()
            if not _write_source_change(username, task_folder, kinds, str(changed_at)):
                raise RuntimeError("The source-change state could not be written")
        elif not UniversalFileHandler.remove(
            _source_change_path(username, task_folder), strict=use_object_storage()
        ):
            raise RuntimeError("The source-change state could not be removed")
    except Exception:
        logger.error("Failed to restore source-change state after material change", exc_info=True)


def get_source_change(current_user: CurrentUser, task_folder: str) -> dict[str, Any]:
    """The persisted source-change state of one of the user's notes."""
    _validate_folder_name(task_folder)
    return _read_source_change(current_user.username, task_folder)


def clear_source_change(
    current_user: CurrentUser,
    task_folder: str,
    *,
    expected_changed_at: str | None | object = _EXPECTED_CHANGED_AT_UNSET,
) -> dict[str, Any]:
    """Clear a note's source-change state under the folder lock.

    With ``expected_changed_at`` set, the lock-held comparison and removal are one step: a
    source change recorded with a different timestamp is kept and returned. Idempotent:
    clearing an already-clear note returns the cleared state.
    """
    _validate_folder_name(task_folder)
    path = _source_change_path(current_user.username, task_folder)
    with _folder_lock(current_user.username, task_folder):
        if expected_changed_at is not _EXPECTED_CHANGED_AT_UNSET:
            current = _read_source_change(current_user.username, task_folder)
            if current.get("changed_at") != expected_changed_at:
                return current
        strict = use_object_storage()
        if not UniversalFileHandler.remove(path, strict=strict):
            raise HTTPException(status_code=503, detail="Failed to clear the source-change state")
    return _empty_source_change()


# --- Library listing --------------------------------------------------------------------


def materials_library(current_user: CurrentUser) -> dict[str, Any]:
    """Per-course, per-note source materials for the `/resource-management` page."""
    username = current_user.username
    notes = list_user_notes(current_user)
    courses = get_course_store().list_courses(current_user.clerk_user_id)
    course_names = {course.id: course.name for course in courses}
    inventory = task_folder_inventory(username)
    tasks = task_manager.get_all_tasks(current_user.clerk_user_id)
    grouped: dict[str | None, list[dict[str, Any]]] = {}
    for note in notes:
        files = inventory.get(note.task_id)
        if not files:
            continue
        materials = enumerate_materials(username, note.task_id, files=files, tasks=tasks)
        if not materials:
            continue
        course_id = note.course_id if note.course_id in course_names else None
        grouped.setdefault(course_id, []).append(
            {
                "task_id": note.task_id,
                "title": note.display_name or os.path.splitext(note.file_name)[0],
                "course_id": course_id,
                "materials": [material.as_dict() for material in materials],
            }
        )
    groups: list[dict[str, Any]] = []
    for course in courses:
        note_rows = grouped.get(course.id)
        if note_rows:
            groups.append({"id": course.id, "name": course.name, "notes": note_rows})
    uncategorized = grouped.get(None)
    if uncategorized:
        groups.append({"id": None, "name": None, "notes": uncategorized})
    return {"courses": groups}


# --- File movement helpers --------------------------------------------------------------


def _trash_item_dir(username: str, item_id: str) -> str:
    if not _TRASH_ITEM_PATTERN.fullmatch(item_id):
        raise ValueError("Invalid material trash id")
    return get_user_app_path(username, f"{TRASH_ROOT}/{item_id}")


def _trash_meta_path(username: str, item_id: str) -> str:
    return os.path.join(_trash_item_dir(username, item_id), "meta.json")


def _trash_file_path(username: str, item_id: str, relative_path: str) -> str:
    return os.path.join(_trash_item_dir(username, item_id), relative_path)


def _read_trash_meta(username: str, item_id: str) -> dict[str, Any] | None:
    try:
        raw = UniversalFileHandler.read_file(_trash_meta_path(username, item_id), strict=True)
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Failed to read material Trash metadata") from exc
    if raw is None:
        return None
    try:
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError("Expected a material metadata object")
        folder = data.get("task_folder")
        if not isinstance(folder, str):
            raise ValueError("Missing material folder")
        _validate_folder_name(folder)
        if not source_materials_state._safe_relative(data.get("relative_path")):
            raise ValueError("Invalid material path")
        if data.get("role") not in _ROLE_KIND or data.get("kind") not in _ROLE_KIND.values():
            raise ValueError("Invalid material role or kind")
        if data.setdefault("phase", "trashed") not in ("deleting", "trashed", "restoring"):
            raise ValueError("Invalid material Trash phase")
        restored_as = data.get("restored_as")
        if restored_as is not None and not source_materials_state._safe_relative(restored_as):
            raise ValueError("Invalid restored material name")
        return data
    except (ValueError, HTTPException):
        # One damaged sidecar must not block deleting or purging every other material.
        logger.warning("Ignoring damaged material Trash metadata for %s", item_id, exc_info=True)
        return None


def _write_trash_meta(
    username: str, item_id: str, meta: dict[str, Any], phase: Literal["deleting", "trashed", "restoring"]
) -> None:
    if not UniversalFileHandler.write_file(
        _trash_meta_path(username, item_id),
        json.dumps({**meta, "phase": phase}, ensure_ascii=False),
        require_s3_sync=True,
        sync_search_index=False,
    ):
        raise StorageWriteError("Failed to save material Trash metadata")


def _copy_s3_object(source_key: str, destination_key: str) -> bool:
    service = S3Service()
    try:
        service.s3_client.copy_object(
            Bucket=service.bucket_name,
            CopySource={"Bucket": service.bucket_name, "Key": source_key},
            Key=destination_key,
        )
        return True
    except Exception:
        logger.error(
            "Failed to copy object in material storage",
            exc_info=True,
            extra={
                "event_domain": "storage",
                "event_action": "material_object_copy",
                "event_outcome": "failure",
                "fields": {"source_key": source_key, "destination_key": destination_key},
            },
        )
        return False


def _write_local_atomic(source_file: str, destination_path: str) -> bool:
    try:
        parent = os.path.dirname(destination_path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        descriptor, temporary = tempfile.mkstemp(dir=parent or None, prefix=".material.", suffix=".tmp")
        os.close(descriptor)
        try:
            shutil.copyfile(source_file, temporary)
            os.replace(temporary, destination_path)
            return True
        finally:
            if os.path.exists(temporary):
                os.remove(temporary)
    except Exception:
        logger.error("Failed to write material file", exc_info=True)
        return False


def _remove_trash_item_files(username: str, item_id: str) -> bool:
    """Strictly remove one material's trash directory (files and sidecar)."""
    try:
        item_dir = _trash_item_dir(username, item_id)
    except ValueError:
        return False
    if use_object_storage():
        service = S3Service()
        prefix = f"users/{username}/{TRASH_ROOT}/{item_id}/"
        try:
            objects = service.list_files_strict(prefix=prefix)
            for obj in objects:
                key = obj.get("name")
                if key and not service.delete_file(key, missing_ok=True):
                    return False
        except Exception:
            logger.error("Failed to remove material trash objects", exc_info=True)
            return False
        if os.path.isdir(item_dir):
            shutil.rmtree(item_dir, ignore_errors=True)
        return True
    try:
        if os.path.isdir(item_dir):
            shutil.rmtree(item_dir)
        return True
    except OSError:
        logger.error("Failed to remove material trash directory", exc_info=True)
        return False


def _trash_item_ids(username: str) -> list[str]:
    if use_object_storage():
        service = S3Service()
        prefix = f"users/{username}/{TRASH_ROOT}/"
        ids: set[str] = set()
        try:
            for obj in service.list_files_strict(prefix=prefix):
                key = obj.get("name") or ""
                if not key.startswith(prefix):
                    continue
                segment = key[len(prefix):].split("/", 1)[0]
                if _TRASH_ITEM_PATTERN.fullmatch(segment):
                    ids.add(segment)
        except Exception:
            logger.error("Failed to list material trash objects", exc_info=True)
            raise
        return sorted(ids)
    root = get_user_app_path(username, TRASH_ROOT)
    if not os.path.isdir(root):
        return []
    return sorted(
        entry
        for entry in os.listdir(root)
        if _TRASH_ITEM_PATTERN.fullmatch(entry) and os.path.isdir(os.path.join(root, entry))
    )


def trashed_slide_paths(folder: str) -> Iterator[str]:
    """Look up retained uploads for this note when the original source has moved."""
    workspace = workspace_for_task_folder(folder).split("/")
    if len(workspace) != 4 or workspace[0] != "users" or workspace[2] not in {"tasks", "task"}:
        return
    _, username, _, task_folder = workspace
    for item_id in _trash_item_ids(username):
        try:
            meta = _read_trash_meta(username, item_id)
        except HTTPException as exc:
            raise StorageReadError(exc.detail) from exc
        if meta and meta["task_folder"] == task_folder and meta["role"] == "slides":
            yield _trash_file_path(username, item_id, meta["relative_path"])


def _cleanup_trash_copy(username: str, item_id: str) -> None:
    try:
        if not _remove_trash_item_files(username, item_id):
            logger.warning("Could not clean up material Trash files for %s", item_id)
    except Exception:
        logger.warning("Could not clean up material Trash files for %s", item_id, exc_info=True)


def _copy_material(source: str, destination: str) -> None:
    info = UniversalFileHandler.get_file_info(source, strict=True)
    if info is None:
        raise StorageReadError("Missing material source")
    if use_object_storage():
        key = UniversalFileHandler._get_s3_key_from_path(destination)
        if not key or not _copy_s3_object(info["key"], key):
            raise StorageWriteError("Failed to copy material object")
    elif not _write_local_atomic(source, destination):
        raise StorageWriteError("Failed to copy material file")
    copied = UniversalFileHandler.get_file_info(destination, strict=True)
    if copied is None or copied["size"] != info["size"]:
        raise StorageWriteError("Incomplete material copy")


def _lock_material_marker(clerk_user_id: str, item_id: str) -> bool | None:
    """Lock against a purge claim and distinguish an expired marker from a rolled-back insert."""
    with trash_store._transaction() as transaction:
        rows = transaction.query(
            f"""SELECT {trash_store._WITHIN_RETENTION} AS restorable FROM artifact_trash
                WHERE clerk_user_id = :user AND kind = 'material' AND item_id = :item_id FOR UPDATE""",
            {"user": clerk_user_id, "item_id": item_id},
        )
    return bool(rows[0]["restorable"]) if rows else None


def _material_hash(path: str) -> tuple[str, int]:
    # A browser upload can supersede the local cache that hash_file reads first.
    if use_object_storage() and os.path.isfile(path):
        info = UniversalFileHandler.get_file_info(path, strict=True)
        if info is None:
            raise StorageReadError("Missing material object")
        digest = hashlib.sha256()
        size = 0
        for chunk in S3Service().iter_object_chunks(info["key"]):
            digest.update(chunk)
            size += len(chunk)
        if size != info["size"]:
            raise StorageReadError("Incomplete material read")
        return digest.hexdigest(), size
    result = UniversalFileHandler.hash_file(path, allow_storage=True)
    if result is None:
        raise StorageReadError("Failed to read material for comparison")
    return result


def _matches_staged_source(source: str, copy: str) -> bool:
    if use_object_storage():
        # A matching ETag avoids downloading both copies of a large recording. Multipart
        # uploads can acquire a different ETag on server-side copy, so compare bytes then.
        service = S3Service()

        def etag(path: str) -> str:
            info = UniversalFileHandler.get_file_info(path, strict=True)
            if info is None:
                raise StorageReadError("Missing material during deletion")
            head = service.s3_client.head_object(Bucket=service.bucket_name, Key=info["key"])
            return str(head["ETag"])

        if etag(source) == etag(copy):
            return True
    return _material_hash(source) == _material_hash(copy)


def _pending_deletion(current_user: CurrentUser, task_folder: str, material: Material) -> str | None:
    username = current_user.username
    for item_id in _trash_item_ids(username):
        meta = _read_trash_meta(username, item_id)
        if (
            meta is None
            or meta["phase"] != "deleting"
            or meta["task_folder"] != task_folder
            or meta["relative_path"] != material.relative_path
            or meta["role"] != material.role
        ):
            continue
        active = _lock_material_marker(current_user.clerk_user_id, item_id)
        if active is None:
            return item_id
        if active:
            source = os.path.join(_folder_path(username, task_folder), material.relative_path)
            if _matches_staged_source(source, _trash_file_path(username, item_id, material.relative_path)):
                return item_id
            # The previous deletion completed and a new upload occupies its name.
            _write_trash_meta(username, item_id, meta, "trashed")
    return None


def _stage_material_in_trash(current_user: CurrentUser, task_folder: str, material: Material) -> str:
    username = current_user.username
    pending = _pending_deletion(current_user, task_folder, material)
    item_id = pending or uuid.uuid4().hex
    meta = {
        "task_folder": task_folder,
        "relative_path": material.relative_path,
        "name": material.name,
        "kind": material.kind,
        "role": material.role,
    }
    source_path = os.path.join(_folder_path(username, task_folder), material.relative_path)
    try:
        _copy_material(source_path, _trash_file_path(username, item_id, material.relative_path))
        _write_trash_meta(username, item_id, meta, "deleting")
    except Exception:
        # A previous attempt may already have committed the marker for this copy.
        if pending is None:
            _cleanup_trash_copy(username, item_id)
        raise
    return item_id


def _move_staged_from_source(
    username: str, task_folder: str, material: Material, copy: str
) -> dict[str, Any] | None:
    """Return the change on success, or None when the original is known to remain."""
    source_path = os.path.join(_folder_path(username, task_folder), material.relative_path)
    try:
        previous = _read_source_change(username, task_folder)
        change = _record_source_change_locked(username, task_folder, material.kind)
    except Exception:
        logger.error("Failed to record the source change before material deletion", exc_info=True)
        return None
    try:
        if UniversalFileHandler.remove(source_path, strict=True):
            return change
    except Exception:
        logger.warning("Checking material after interrupted removal", exc_info=True)
    # An inconclusive lookup leaves the committed marker and copy available for retry.
    if UniversalFileHandler.get_file_info(source_path, strict=True) is None:
        return change
    # A failed delete can remove the primary object and expose a different legacy-layout file.
    if not _matches_staged_source(source_path, copy):
        return change
    _restore_source_change_snapshot(username, task_folder, previous)
    return None


def _material_path_changed_key_updates(
    tasks: Mapping[str, Task],
    task_folder: str,
    old_keys: tuple[str, ...],
    new_key: str,
) -> dict[str, tuple[Task, dict[str, Any]]]:
    """Task rows whose inputs reference the old material key, with their updated inputs."""
    updates: dict[str, tuple[Task, dict[str, Any]]] = {}
    if not old_keys:
        return updates
    old_set = set(old_keys)
    for task in tasks.values():
        if not _task_belongs_to_folder(task, task_folder):
            continue
        result = task.result if isinstance(task.result, dict) else {}
        inputs = result.get("inputs") if isinstance(result, dict) else None
        if not isinstance(inputs, dict):
            continue
        updated: dict[str, Any] = {}
        changed = False
        for field_name, value in inputs.items():
            if field_name == "keys" and isinstance(value, list):
                replaced = []
                for item in value:
                    if isinstance(item, str) and item in old_set:
                        # A legacy task can reference both the original and its reader copy.
                        if new_key in replaced:
                            continue
                        item = new_key
                    replaced.append(item)
                updated[field_name] = replaced
                changed |= replaced != value
            elif isinstance(value, str) and value in old_set and value != new_key:
                updated[field_name] = new_key
                changed = True
            else:
                updated[field_name] = value
        if changed:
            updates[task.id] = (task, updated)
    return updates


def _apply_task_input_updates(updates: Mapping[str, tuple[Task, dict[str, Any]]]) -> bool:
    applied: dict[str, tuple[Task, dict[str, Any]]] = {}
    try:
        for task_id, (task, inputs) in updates.items():
            if not task_manager.update_task_status(task.id, task.status, result={"inputs": inputs}):
                logger.error(
                    "Failed to update task inputs after material replacement",
                    extra={
                        "event_domain": "notes",
                        "event_action": "material_replace",
                        "event_outcome": "failure",
                        "fields": {"task_id": task.id},
                    },
                )
                _restore_task_inputs(applied)
                return False
            applied[task_id] = (task, inputs)
    except Exception:
        logger.error(
            "Failed to update task inputs after material replacement",
            exc_info=True,
            extra={
                "event_domain": "notes",
                "event_action": "material_replace",
                "event_outcome": "failure",
            },
        )
        _restore_task_inputs(applied)
        return False
    return True


def _restore_task_inputs(updates: Mapping[str, tuple[Task, dict[str, Any]]]) -> None:
    for task, _ in updates.values():
        result = task.result if isinstance(task.result, dict) else {}
        inputs = result.get("inputs") if isinstance(result, dict) else None
        if not isinstance(inputs, dict):
            continue
        try:
            restored = task_manager.update_task_status(task.id, task.status, result={"inputs": inputs})
        except Exception:
            restored = False
        if not restored:
            logger.error(
                "Failed to restore task inputs after material replacement",
                extra={
                    "event_domain": "notes",
                    "event_action": "material_replace",
                    "event_outcome": "failure",
                    "fields": {"task_id": task.id},
                },
            )


# --- Replace ----------------------------------------------------------------------------


def _clean_filename(raw: str) -> str:
    name = (raw or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="Filename is required")
    if "/" in name or "\\" in name or ".." in name:
        raise HTTPException(status_code=400, detail="Invalid filename")
    if name.startswith(".") or len(name) > 255:
        raise HTTPException(status_code=400, detail="Invalid filename")
    if is_reserved_source_name(name):
        raise HTTPException(status_code=400, detail="Reserved filename")
    return name


def _validate_uploaded_key(username: str, task_folder: str, key: str) -> str:
    """Validate a presigned upload key and return its staged filename.

    Staging uploads live only under the note's dedicated material staging prefix,
    so stored materials and notes can never be accepted as replacement uploads.
    """
    validate_s3_key(key, username)
    staging_name = material_staging_filename(username, task_folder, key, allow_added=False)
    if staging_name is None:
        raise HTTPException(status_code=400, detail="Uploaded file is not in this note's replacement staging area")
    return staging_name


def _task_input_keys(tasks: Mapping[str, Task]) -> set[str]:
    keys: set[str] = set()

    def collect(value: Any) -> None:
        if isinstance(value, str):
            keys.add(value)
        elif isinstance(value, list):
            for item in value:
                collect(item)

    for task in tasks.values():
        result = task.result if isinstance(task.result, dict) else {}
        inputs = result.get("inputs") if isinstance(result, dict) else None
        if isinstance(inputs, dict):
            for value in inputs.values():
                collect(value)
    return keys


def _reject_existing_input_key(
    username: str,
    task_folder: str,
    uploaded_s3_key: str,
    materials: Iterable[Material],
    tasks: Mapping[str, Task],
) -> None:
    existing = _task_input_keys(tasks)
    for material in materials:
        existing.add(build_s3_key(username, task_folder, material.relative_path))
        existing.update(material.source_keys)
    if uploaded_s3_key in existing:
        raise HTTPException(status_code=400, detail="Uploaded file is already part of this note")


def _validate_presigned_object(uploaded_s3_key: str, *, empty_detail: str = "File is empty") -> None:
    metadata = S3Service().get_object_metadata(uploaded_s3_key)
    if metadata is None:
        raise HTTPException(status_code=404, detail="Uploaded file was not found in storage")
    size = int(metadata.get("size") or 0)
    if size <= 0:
        raise HTTPException(status_code=400, detail=empty_detail)
    if size > MAX_PRESIGNED_FILE_SIZE:
        raise HTTPException(status_code=400, detail="File size exceeds maximum allowed")


def _validate_uploaded_subtitle_encoding(uploaded_s3_key: str) -> None:
    """Reject an uploaded subtitle whose text encoding cannot be recognized."""
    try:
        data = S3Service().get_object_bytes(uploaded_s3_key, strict=True)
    except Exception as exc:
        raise StorageReadError("Failed to read the uploaded subtitle") from exc
    if data is None:
        raise HTTPException(status_code=404, detail="Uploaded file was not found in storage")
    decode_uploaded_subtitle(data)


def _delete_staging_object(uploaded_s3_key: str, reason: str) -> None:
    try:
        S3Service().delete_file(uploaded_s3_key, missing_ok=True)
    except Exception:
        logger.warning("Failed to remove presigned staging object %s", reason, exc_info=True)


def _save_presigned_upload(
    username: str,
    task_folder: str,
    target_relative: str,
    uploaded_s3_key: str,
) -> str:
    """Copy a validated presigned upload to the target material path; returns its S3 key."""
    service = S3Service()
    target_key = build_s3_key(username, task_folder, target_relative)
    folder_path = _folder_path(username, task_folder)
    target_path = os.path.join(folder_path, target_relative)
    if use_object_storage():
        if uploaded_s3_key != target_key and not _copy_s3_object(uploaded_s3_key, target_key):
            raise HTTPException(status_code=503, detail="Failed to store the material")
        if os.path.isfile(target_path):
            try:
                os.remove(target_path)
            except OSError:
                logger.warning("Could not clear the local cache for %s", target_path)
        return target_key
    # Without object storage, presigned uploads are copied down to the local file.
    temporary: str | None = None
    try:
        parent = os.path.dirname(target_path)
        os.makedirs(parent, exist_ok=True)
        descriptor, temporary = tempfile.mkstemp(dir=parent or None, prefix=".material-download.", suffix=".tmp")
        os.close(descriptor)
        if not service.download_file(uploaded_s3_key, temporary):
            raise HTTPException(status_code=503, detail="Failed to store the material")
        os.replace(temporary, target_path)
        temporary = None
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Failed to store the material") from exc
    finally:
        if temporary:
            try:
                os.remove(temporary)
            except OSError:
                logger.warning("Could not remove temporary material download %s", temporary)
    return target_key


def _register_source_file_artifact(
    folder_path: str, role: MaterialRole, target_name: str, *, operation: str
) -> None:
    """Register one stored material file as its source artifact."""
    kind = _SOURCE_ARTIFACT_KINDS.get(role)
    if kind is None:
        return
    sha256, size = uploaded_source_reference(folder_path, target_name)
    if size is None:
        logger.warning(
            "Could not hash material for artifact registration",
            extra={
                "event_domain": "artifacts",
                "event_action": operation,
                "event_outcome": "failure",
                "fields": {"role": role, "filename": target_name},
            },
        )
        return
    best_effort_record(
        operation,
        lambda: register_source_artifacts(
            folder_path,
            [
                {
                    "kind": kind,
                    "key": target_name,
                    "path": target_name,
                    "filename": target_name,
                    "size": size,
                    "sha256": sha256,
                }
            ],
            producer="user",
        ),
        task_folder=folder_path,
        filename=target_name,
    )


def _register_replaced_source_artifact(folder_path: str, material: Material, target_name: str) -> None:
    """Register the replaced material file as its source artifact and retire a renamed old key."""
    if _SOURCE_ARTIFACT_KINDS.get(material.role) is None:
        return
    if target_name != material.relative_path:
        best_effort_record(
            "material_replace_supersede",
            lambda: supersede_artifact_head(folder_path, _SOURCE_ARTIFACT_KINDS[material.role], material.relative_path),
            task_folder=folder_path,
            filename=material.relative_path,
        )
    _register_source_file_artifact(folder_path, material.role, target_name, operation="material_replace")


def _replace_key_cleanup(username: str, task_folder: str, task_path: str) -> None:
    if use_object_storage():
        if not UniversalFileHandler.remove(task_path, strict=True):
            logger.error("Failed to remove replaced material file: %s", task_path)
    else:
        try:
            os.remove(task_path)
        except FileNotFoundError:
            pass
        except OSError:
            logger.error("Failed to remove replaced material file: %s", task_path, exc_info=True)


def _replacement_entries(
    entries: list[MaterialEntry],
    *,
    role: MaterialRole,
    old_relative: str,
    new_relative: str,
    original_name: str,
    new_key: str,
) -> list[MaterialEntry]:
    updated: list[MaterialEntry] = []
    for entry in entries:
        if entry.role == role and entry.relative_path == old_relative:
            updated.append(
                MaterialEntry(
                    role=role,
                    relative_path=new_relative,
                    original_name=original_name,
                    keys=(new_key,),
                )
            )
        elif (entry.role, entry.relative_path) != (role, new_relative):
            # A material in the Trash keeps its entry. The replacement now owns that name, and a
            # state file that lists one name twice counts as invalid and is rebuilt.
            updated.append(entry)
    return updated


def _save_material_state(
    folder_path: str,
    entries: list[MaterialEntry],
    pdf_hash_aliases: Mapping[str, str] | None = None,
) -> bool:
    try:
        return source_materials_state.write_state(folder_path, entries, pdf_hash_aliases=pdf_hash_aliases)
    except Exception:
        logger.error("Failed to save the source material state", exc_info=True)
        return False


def _restore_material_state(
    folder_path: str,
    entries: list[MaterialEntry],
    pdf_hash_aliases: Mapping[str, str] | None = None,
) -> None:
    if _save_material_state(folder_path, entries, pdf_hash_aliases):
        return
    logger.error("Failed to restore the source material state after a replacement rollback")


def _material_pdf_hash(folder_path: str, material: Material) -> str:
    try:
        manifest = read_pdf_manifest(folder_path)
    except PdfManifestDamaged:
        manifest = {}
    relative = material.relative_path.lower()
    for hash_id, entry in manifest.items():
        hash_name = entry.get("hash_name")
        original_name = entry.get("original_name")
        if isinstance(hash_name, str) and hash_name.lower() == relative:
            return hash_id.strip().lower()
        if isinstance(original_name, str) and original_name.strip() == material.name:
            return hash_id.strip().lower()
    return pdf_hash_for_name(material.name)


def _replacement_pdf_aliases(
    folder_path: str,
    material: Material,
    target_name: str,
    current_aliases: Mapping[str, str],
) -> dict[str, str]:
    """Record the replaced PDF's hash so the next manifest sync maps old citations to the new PDF."""
    if material.role != "slides":
        return dict(current_aliases)
    if not material.relative_path.lower().endswith(".pdf") or not target_name.lower().endswith(".pdf"):
        return dict(current_aliases)
    old_hash = _material_pdf_hash(folder_path, material)
    new_hash = pdf_hash_for_name(target_name)
    updated = dict(current_aliases)
    if old_hash != new_hash:
        updated[old_hash] = new_hash
    return updated


def _pin_material_sources(folder_path: str, *paths: str) -> None:
    workspace = workspace_for_task_folder(folder_path)
    try:
        for path in dict.fromkeys(paths):
            pin_source_references(workspace, path)
    except StorageWriteError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


def _preserve_slides(
    folder: str, path: str | None, files: set[str], entries: list[MaterialEntry] | None = None
) -> None:
    try:
        if entries is None:
            entries = source_materials_state.read_state(folder) or []
        slides = source_materials_state.current_materials(entries, "slides", files)
        preserve_slide_deck(folder, path, [item.relative_path for item in slides])
    except (StorageReadError, StorageWriteError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


def replace_material(
    current_user: CurrentUser,
    task_folder: str,
    material_id: str,
    *,
    uploaded_s3_key: str | None = None,
    uploaded_filename: str | None = None,
) -> dict[str, Any]:
    """Replace a material's stored file; the note body stays unchanged."""
    username = current_user.username
    if not uploaded_s3_key:
        raise HTTPException(status_code=400, detail="uploaded_s3_key is required")
    _validate_folder_name(task_folder)
    # Validate all request inputs before storage-dependent checks or writes.
    _validate_uploaded_key(username, task_folder, uploaded_s3_key)
    target_name = _clean_filename(uploaded_filename or uploaded_s3_key.rsplit("/", 1)[-1])
    with _folder_lock(username, task_folder):
        folder_path = _folder_path(username, task_folder)
        inventory = task_folder_inventory(username)
        files = require_note(current_user, task_folder, inventory=inventory)
        tasks = task_manager.get_all_tasks(current_user.clerk_user_id)
        try:
            previous_entries = source_materials_state.read_state(folder_path)
            migrating = previous_entries is None
            if previous_entries is None:
                # A later lookup of the replaced PDF can still fail. Keep migration in memory until then.
                previous_entries = source_materials_state.migrate_entries(username, task_folder, folder_path, files, tasks)
            materials = _materials_from_entries(previous_entries, files)
            material = next((item for item in materials if item.id == material_id), None)
            if material is None:
                raise HTTPException(status_code=404, detail="Material not found")
            check_upload_type(target_name, material.role)
            _reject_existing_input_key(username, task_folder, uploaded_s3_key, materials, tasks)
            if material.role == "subtitle":
                try:
                    _validate_presigned_object(uploaded_s3_key, empty_detail=SUBTITLE_UNREADABLE)
                    _validate_uploaded_subtitle_encoding(uploaded_s3_key)
                except HTTPException:
                    _delete_staging_object(uploaded_s3_key, "after rejecting a subtitle")
                    raise
            else:
                _validate_presigned_object(uploaded_s3_key)
            previous_aliases = source_materials_state.read_pdf_hash_aliases(folder_path)
            path_changed = target_name != material.relative_path
            if path_changed and (
                target_name in files
                or UniversalFileHandler.exists(os.path.join(folder_path, target_name))
            ):
                raise HTTPException(status_code=409, detail="A file with this name already exists in the note")
            updated_aliases = _replacement_pdf_aliases(folder_path, material, target_name, previous_aliases)
        except StorageReadError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        best_effort_record(
            "legacy_scan",
            lambda: ensure_task_artifacts(folder_path),
            task_folder=folder_path,
        )
        _pin_material_sources(folder_path, target_name, material.relative_path)
        target_path = os.path.join(folder_path, target_name)
        old_path = os.path.join(folder_path, material.relative_path)
        new_key = build_s3_key(username, task_folder, target_name)
        old_keys = material.source_keys
        input_updates = _material_path_changed_key_updates(tasks, task_folder, old_keys, new_key)
        updated_entries = _replacement_entries(
            previous_entries,
            role=material.role,
            old_relative=material.relative_path,
            new_relative=target_name,
            original_name=target_name,
            new_key=new_key,
        )
        state_changed = migrating or updated_entries != previous_entries or updated_aliases != previous_aliases
        if material.role == "slides" and old_path.lower().endswith(".pdf"):
            _preserve_slides(folder_path, old_path, files, previous_entries)
        if not path_changed:
            previous_source_change = _read_source_change(username, task_folder)
            try:
                source_change = _record_source_change_locked(username, task_folder, material.kind)
            except Exception as exc:
                _restore_source_change_snapshot(username, task_folder, previous_source_change)
                if isinstance(exc, HTTPException):
                    raise
                raise HTTPException(status_code=503, detail="Failed to save the source-change state") from exc
            if not _apply_task_input_updates(input_updates):
                _restore_source_change_snapshot(username, task_folder, previous_source_change)
                raise HTTPException(status_code=503, detail="Failed to update task inputs")
            if state_changed and not _save_material_state(folder_path, updated_entries, updated_aliases):
                _restore_task_inputs(input_updates)
                _restore_source_change_snapshot(username, task_folder, previous_source_change)
                raise HTTPException(status_code=503, detail="Failed to update the source material state")
            try:
                _save_presigned_upload(username, task_folder, target_name, uploaded_s3_key)
            except Exception:
                _restore_task_inputs(input_updates)
                if state_changed:
                    _restore_material_state(folder_path, previous_entries, previous_aliases)
                _restore_source_change_snapshot(username, task_folder, previous_source_change)
                raise
        else:
            _save_presigned_upload(username, task_folder, target_name, uploaded_s3_key)
            if not _apply_task_input_updates(input_updates):
                _replace_key_cleanup(username, task_folder, target_path)
                raise HTTPException(status_code=503, detail="Failed to update task inputs")
            if state_changed and not _save_material_state(folder_path, updated_entries, updated_aliases):
                _restore_task_inputs(input_updates)
                _replace_key_cleanup(username, task_folder, target_path)
                raise HTTPException(status_code=503, detail="Failed to update the source material state")
            try:
                source_change = _record_source_change_locked(username, task_folder, material.kind)
            except Exception as exc:
                _restore_task_inputs(input_updates)
                if state_changed:
                    _restore_material_state(folder_path, previous_entries, previous_aliases)
                _replace_key_cleanup(username, task_folder, target_path)
                if isinstance(exc, HTTPException):
                    raise
                raise HTTPException(status_code=503, detail="Failed to save the source-change state") from exc
            _replace_key_cleanup(username, task_folder, old_path)
        if uploaded_s3_key != new_key:
            try:
                S3Service().delete_file(uploaded_s3_key, missing_ok=True)
            except Exception:
                logger.warning("Failed to remove presigned staging object after replace", exc_info=True)
        _register_replaced_source_artifact(folder_path, material, target_name)
        refreshed_files = task_folder_inventory(username).get(task_folder, set())
        refreshed = enumerate_materials(
            username, task_folder, files=refreshed_files, tasks=task_manager.get_all_tasks(current_user.clerk_user_id)
        )
        new_material = next((item for item in refreshed if item.relative_path == target_name and item.role == material.role), None)
        return {
            "success": True,
            "material": new_material.as_dict() if new_material else None,
            "materials": [item.as_dict() for item in refreshed],
            "source_change": source_change,
        }


# --- Add recording ----------------------------------------------------------------------


def _store_local_upload(source_path: str, destination_path: str) -> None:
    """Stream an uploaded temporary file to its note folder; a failed write leaves nothing behind."""
    try:
        os.makedirs(os.path.dirname(destination_path), exist_ok=True)
        shutil.copyfile(source_path, destination_path)
        stored = UniversalFileHandler.upload_file(destination_path) or not use_object_storage()
    except OSError:
        logger.error("Could not store an added material: %s", destination_path, exc_info=True)
        stored = False
    if not stored:
        try:
            os.remove(destination_path)
        except FileNotFoundError:
            pass
        raise StorageWriteError("Failed to store the material")


def add_recording(
    current_user: CurrentUser,
    task_folder: str,
    *,
    filename: str,
    uploaded_s3_key: str | None = None,
    media_path: str | None = None,
    subtitle_path: str | None = None,
    subtitle_filename: str | None = None,
) -> AddedRecording:
    """Store a recording added to a finished note under its next free name and list it."""
    username = current_user.username
    _validate_folder_name(task_folder)
    if not filename or not filename.strip():
        raise HTTPException(status_code=400, detail="Filename is required")
    if bool(uploaded_s3_key) == bool(media_path):
        raise HTTPException(status_code=400, detail="Provide one recording upload")
    if subtitle_path and not subtitle_filename:
        raise HTTPException(status_code=400, detail="Subtitle filename is required")
    if subtitle_path:
        try:
            with open(subtitle_path, "rb") as subtitle_file:
                subtitle_bytes = subtitle_file.read()
        except OSError as exc:
            raise HTTPException(status_code=503, detail="Failed to read the uploaded subtitle") from exc
        decode_uploaded_subtitle(subtitle_bytes)
    if uploaded_s3_key:
        validate_s3_key(uploaded_s3_key, username)
        if added_material_staging_filename(username, task_folder, uploaded_s3_key) is None:
            raise HTTPException(status_code=400, detail="Uploaded file is not in this note's recording staging area")

    with _folder_lock(username, task_folder):
        folder_path = _folder_path(username, task_folder)
        files = require_note(current_user, task_folder)
        tasks = task_manager.get_all_tasks(current_user.clerk_user_id)
        entries = source_materials_state.ensure_state(
            username=username,
            task_folder=task_folder,
            folder_path=folder_path,
            files=files,
            tasks=tasks,
        )
        taken = {name for name in files if "/" not in name and "\\" not in name}
        taken.update(entry.relative_path for entry in entries)
        media_name = available_source_name(filename, taken)
        subtitle_name = (
            available_source_name(subtitle_filename, taken | {media_name})
            if subtitle_path and subtitle_filename
            else None
        )
        media_key: str | None = None
        subtitle_key: str | None = None
        try:
            if uploaded_s3_key:
                _validate_presigned_object(uploaded_s3_key)
                stored_media_key = _save_presigned_upload(username, task_folder, media_name, uploaded_s3_key)
            else:
                assert media_path is not None
                _store_local_upload(media_path, os.path.join(folder_path, media_name))
                stored_media_key = build_s3_key(username, task_folder, media_name)
            media_key = stored_media_key
            if subtitle_path and subtitle_name:
                _store_local_upload(subtitle_path, os.path.join(folder_path, subtitle_name))
                subtitle_key = build_s3_key(username, task_folder, subtitle_name)
            added = [
                MaterialEntry(
                    role="media",
                    relative_path=media_name,
                    original_name=media_name,
                    keys=(stored_media_key,),
                )
            ]
            if subtitle_key and subtitle_name:
                added.append(
                    MaterialEntry(
                        role="subtitle",
                        relative_path=subtitle_name,
                        original_name=subtitle_name,
                        keys=(subtitle_key,),
                    )
                )
            merged = source_materials_state.with_recordings(entries, added)
            if not _save_material_state(folder_path, merged):
                raise HTTPException(status_code=503, detail="Failed to update the source material state")
        except Exception:
            if media_key:
                _replace_key_cleanup(username, task_folder, os.path.join(folder_path, media_name))
            if subtitle_key and subtitle_name:
                _replace_key_cleanup(username, task_folder, os.path.join(folder_path, subtitle_name))
            raise

    assert media_key is not None
    if uploaded_s3_key:
        try:
            S3Service().delete_file(uploaded_s3_key, missing_ok=True)
        except Exception:
            logger.warning("Failed to remove presigned staging object after adding recording", exc_info=True)
    return AddedRecording(media_key=media_key, media_name=media_name, subtitle_key=subtitle_key)


# --- Delete and trash restore/purge -----------------------------------------------------


def delete_material(current_user: CurrentUser, task_folder: str, material_id: str) -> dict[str, Any]:
    """Commit the Trash marker before removing the original material."""
    username = current_user.username
    clerk_user_id = current_user.clerk_user_id
    _validate_folder_name(task_folder)
    change = None
    try:
        store = get_trash_store()
        with _folder_lock(username, task_folder):
            inventory = task_folder_inventory(username)
            files = require_note(current_user, task_folder, inventory=inventory)
            tasks = task_manager.get_all_tasks(clerk_user_id)
            materials = enumerate_materials(username, task_folder, files=files, tasks=tasks)
            material = next((item for item in materials if item.id == material_id), None)
            if material is None:
                raise HTTPException(status_code=404, detail="Material not found")
            folder_path = _folder_path(username, task_folder)
            _pin_material_sources(folder_path, material.relative_path)
            if material.role == "slides" and material.relative_path.lower().endswith(".pdf"):
                _preserve_slides(folder_path, os.path.join(folder_path, material.relative_path), files)
            item_id = _stage_material_in_trash(current_user, task_folder, material)
            # A lost commit acknowledgement can leave this exact marker in place.
            store.trash(clerk_user_id, "material", item_id, name=material.name)

        with _folder_lock(username, task_folder):
            if not _lock_material_marker(clerk_user_id, item_id):
                raise HTTPException(status_code=503, detail="Material Trash marker unavailable")
            meta = _read_trash_meta(username, item_id)
            if meta is None or meta["phase"] != "deleting":
                raise HTTPException(status_code=409, detail="Material Trash item changed during deletion")
            source = os.path.join(_folder_path(username, task_folder), material.relative_path)
            copy = _trash_file_path(username, item_id, material.relative_path)
            if not _matches_staged_source(source, copy):
                raise HTTPException(status_code=409, detail="The material changed during deletion")
            change = _move_staged_from_source(username, task_folder, material, copy)
            if change is None:
                store.delete_container(clerk_user_id, "material", item_id)
                # The original is back in place. A concurrent delete must use its own copy
                # while we clean up this one after commit.
                _write_trash_meta(username, item_id, meta, "restoring")
            else:
                _write_trash_meta(username, item_id, meta, "trashed")
    except Exception as exc:
        if change is None:
            if isinstance(exc, HTTPException):
                raise
            raise HTTPException(status_code=503, detail="Failed to move the material to Trash") from exc
        # Once the original is gone the committed marker and copy are sufficient for restore.
        logger.warning("Material moved but Trash finalization failed for %s", item_id, exc_info=True)

    if change is None:
        # Keep the copy until the compensating marker deletion commits.
        _cleanup_trash_copy(username, item_id)
        raise HTTPException(status_code=503, detail="Failed to move the material to Trash")
    return {"success": True, "trash_id": item_id, "source_change": change}


def _ensure_restored_material_entry(
    current_user: CurrentUser,
    task_folder: str,
    folder_path: str,
    *,
    role: MaterialRole,
    original: str,
    target_name: str,
) -> bool:
    """Make the restored file listed in the state; return whether the state was written.

    A restore under the original name keeps an existing entry of that name so its order,
    original name and keys stay untouched. Any other restore writes an entry after the
    original entry, removing an entry of the same role and name first.
    """
    username = current_user.username
    entries = source_materials_state.read_state(folder_path)
    if entries is None:
        entries = source_materials_state.migrate_entries(
            username,
            task_folder,
            folder_path,
            task_folder_inventory(username).get(task_folder, set()),
            task_manager.get_all_tasks(current_user.clerk_user_id),
        )
    if target_name == original and any(
        item.role == role and item.relative_path == target_name for item in entries
    ):
        return False
    entry = MaterialEntry(
        role=role,
        relative_path=target_name,
        original_name=target_name,
        keys=(build_s3_key(username, task_folder, target_name),),
    )
    updated = [
        item for item in entries if not (item.role == role and item.relative_path == target_name)
    ]
    index = next(
        (position for position, item in enumerate(updated) if item.role == role and item.relative_path == original),
        None,
    )
    if index is None:
        updated.append(entry)
    else:
        updated.insert(index + 1, entry)
    try:
        written = source_materials_state.write_state(folder_path, updated)
    except Exception as exc:
        raise StorageWriteError("Failed to update the source material state") from exc
    if not written:
        raise StorageWriteError("Failed to update the source material state")
    return True


def restore_material(current_user: CurrentUser, item_id: str, name: str | None = None) -> bool:
    """Restore within the retention window and clean up the copy after commit."""
    username = current_user.username
    clerk_user_id = current_user.clerk_user_id
    if not _TRASH_ITEM_PATTERN.fullmatch(item_id):
        return False
    meta = _read_trash_meta(username, item_id)
    if meta is None:
        return False
    original = meta["relative_path"]
    requested = None
    if name is not None:
        requested = _clean_filename(name)
        if os.path.splitext(requested)[1].lower() != os.path.splitext(original)[1].lower():
            raise HTTPException(status_code=400, detail="The new name must keep the file extension")
    task_folder = meta["task_folder"]
    folder_path = _folder_path(username, task_folder)
    trash_path = _trash_file_path(username, item_id, original)
    try:
        store = get_trash_store()
        with _folder_lock(username, task_folder):
            # Deleting the marker reserves the row against permanent purge until commit.
            restoring = store.restore(clerk_user_id, "material", item_id)
            # The phase can advance while we wait for the folder lock.
            meta = _read_trash_meta(username, item_id)
            if meta is None:
                if restoring:
                    raise StorageReadError("Material Trash metadata disappeared")
                return False
            if not restoring and (
                meta["phase"] != "restoring" or store.is_trashed(clerk_user_id, "material", item_id)
            ):
                return False
            relative = meta["relative_path"]
            restored_as = meta.get("restored_as") or relative
            if not restoring:
                # The previous commit succeeded but its acknowledgement was lost.
                target_name = restored_as
                target_path = os.path.join(folder_path, target_name)
                if UniversalFileHandler.get_file_info(target_path, strict=True) is None or (
                    _material_hash(target_path) != _material_hash(trash_path)
                ):
                    return False
                exists = True
            else:
                target_name = requested if requested is not None else relative
                resumed = False
                if meta["phase"] == "restoring":
                    candidate_path = os.path.join(folder_path, restored_as)
                    if UniversalFileHandler.get_file_info(candidate_path, strict=True) is not None and (
                        _material_hash(candidate_path) == _material_hash(trash_path)
                    ):
                        target_name = restored_as
                        resumed = True
                target_path = os.path.join(folder_path, target_name)
                exists = UniversalFileHandler.get_file_info(target_path, strict=True) is not None
                # An independent upload can have identical bytes. Only an unfinished operation
                # explains why this item already has a copy in the note.
                interrupted_delete = (
                    meta["phase"] == "deleting"
                    and target_name == relative
                    and exists
                    and _material_hash(target_path) == _material_hash(trash_path)
                )
                if exists and not resumed and not interrupted_delete:
                    raise HTTPException(status_code=409, detail="A file with this name already exists in the note")
            renamed = target_name != relative
            if renamed and not exists:
                _pin_material_sources(folder_path, target_name)
            if not exists and meta["role"] == "slides" and target_name.lower().endswith(".pdf"):
                _preserve_slides(folder_path, None, task_folder_inventory(username).get(task_folder, set()))
            if restoring and (meta["phase"] != "restoring" or meta.get("restored_as") != target_name):
                _write_trash_meta(username, item_id, {**meta, "restored_as": target_name}, "restoring")
            if not exists:
                _copy_material(trash_path, target_path)
            wrote_entry = _ensure_restored_material_entry(
                current_user,
                task_folder,
                folder_path,
                role=meta["role"],
                original=relative,
                target_name=target_name,
            )
            if restoring:
                try:
                    _record_source_change_locked(username, task_folder, meta["kind"])
                except Exception as exc:
                    logger.error("Restored material but failed to record the source change", exc_info=True)
                    capture_error(exc, context="source-materials-restore")
            if renamed or wrote_entry:
                _register_source_file_artifact(folder_path, meta["role"], target_name, operation="material_restore")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Failed to restore the material") from exc
    _cleanup_trash_copy(username, item_id)
    return True


def purge_material(username: str, item_id: str) -> bool:
    """Remove a material's trash files for good. False when storage could not be cleared."""
    if not _TRASH_ITEM_PATTERN.fullmatch(item_id):
        return False
    return _remove_trash_item_files(username, item_id)


def purge_task_materials(username: str, clerk_user_id: str, task_folder: str) -> None:
    """Remove trashed materials belonging to a note that is being purged for good."""
    _validate_folder_name(task_folder)
    with _folder_lock(username, task_folder):
        for item_id in _trash_item_ids(username):
            meta = _read_trash_meta(username, item_id)
            if meta is None or meta["task_folder"] != task_folder:
                continue
            if not purge_material(username, item_id):
                raise RuntimeError(f"Failed to purge trashed material {item_id}")
            get_trash_store().delete_container(clerk_user_id, "material", item_id)
