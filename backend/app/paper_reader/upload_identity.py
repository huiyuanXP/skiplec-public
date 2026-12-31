"""Pick and settle the storage slot of an uploaded paper.

A paper id is derived from its title, file name and bytes, so a re-upload asks for
the same base id. That slot may still hold the trashed paper, an expired or
half-purged paper, or a note's task folder. The slot is chosen under the parse lock
for the base id; restoration or purge then runs under the selected id's lock before
the caller writes files or creates a parse task. A paper restored by this upload
moves to the chosen folder or course under the same lock.
"""

from __future__ import annotations

import re
import stat
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from pathlib import Path

from app.document_parsing.unfinished_folders import PAPER_READER_SIDECAR_FILES
from app.kernel.artifacts import FileArtifactError
from app.notes.trash_store import _transaction, get_trash_store
from app.shared import storage_utils
from app.shared.document_ownership import invalidate_paper_document_ids, paper_document_ids
from app.shared.path_helper import StorageReadError, UniversalFileHandler, get_app_path
from app.shared.user_paths import task_storage_prefixes

from .placement_operations import resolve_upload_placement
from .storage_service import (
    get_document_metadata,
    locked_paper_parse,
    move_paper_reader_document,
    placement_from_metadata,
)

_PAPER_ARTIFACT_PREFIXES = (
    ".artifacts/structured/paper.translation/",
    ".artifacts/structured/paper.annotations/",
)
_NOTE_OCCUPANCY_SQL = """
SELECT 1 AS found
FROM note_trash
WHERE clerk_user_id = :clerk_user_id AND task_id = :folder
UNION ALL
SELECT 1 AS found
FROM task_jobs
WHERE clerk_user_id = :clerk_user_id
  AND (short_id = :folder OR id = :folder)
  AND COALESCE(type, '') <> 'paper_parse'
LIMIT 1
""".strip()


def _is_paper_attachment(relative_path: str) -> bool:
    return relative_path in PAPER_READER_SIDECAR_FILES or relative_path.startswith(
        _PAPER_ARTIFACT_PREFIXES
    )


def _walk_local_files(directory: Path) -> list[str]:
    files: list[str] = []
    pending: list[tuple[Path, str]] = [(directory, "")]
    while pending:
        current, prefix = pending.pop()
        try:
            entries = UniversalFileHandler.list_local_entries_strict(str(current))
        except FileNotFoundError:
            continue
        for name, is_directory in entries:
            relative = f"{prefix}{name}"
            if is_directory:
                pending.append((current / name, f"{relative}/"))
            else:
                files.append(relative)
    return files


def _local_task_folder_has_note_files(username: str, task_folder: str) -> bool:
    data_root = Path(get_app_path())
    for prefix in task_storage_prefixes(username):
        root = Path(get_app_path(prefix))
        if root.is_relative_to(data_root):
            root = data_root.resolve() / root.relative_to(data_root)
        try:
            root_stat = root.lstat()
        except FileNotFoundError:
            continue
        except OSError as exc:
            raise StorageReadError("Could not check the note folder; try again later") from exc
        if stat.S_ISLNK(root_stat.st_mode) or not stat.S_ISDIR(root_stat.st_mode):
            continue
        folder = root / task_folder
        try:
            folder_stat = folder.lstat()
        except FileNotFoundError:
            continue
        except OSError as exc:
            raise StorageReadError("Could not check the note folder; try again later") from exc
        if not stat.S_ISDIR(folder_stat.st_mode):
            continue
        try:
            files = _walk_local_files(folder)
        except OSError as exc:
            raise StorageReadError("Could not check the note folder; try again later") from exc
        if any(not _is_paper_attachment(relative) for relative in files):
            return True
    return False


def _remote_task_folder_has_note_files(username: str, task_folder: str) -> bool:
    from app.shared.s3_service import S3Service

    try:
        storage = S3Service()
        for prefix in task_storage_prefixes(username):
            folder_prefix = f"{prefix}{task_folder}/"
            for item in storage.list_files_strict(prefix=folder_prefix):
                key = str(item.get("name") or "")
                if key.startswith(folder_prefix) and not _is_paper_attachment(key[len(folder_prefix) :]):
                    return True
    except Exception as exc:
        raise StorageReadError("Could not check the note folder; try again later") from exc
    return False


def _task_folder_has_note_files(username: str, task_folder: str) -> bool:
    if storage_utils.use_object_storage():
        return _remote_task_folder_has_note_files(username, task_folder)
    return _local_task_folder_has_note_files(username, task_folder)


def _note_occupies_slot(username: str, clerk_user_id: str, task_folder: str) -> bool:
    with _transaction() as transaction:
        rows = transaction.query(
            _NOTE_OCCUPANCY_SQL,
            {"clerk_user_id": clerk_user_id, "folder": task_folder},
        )
    if rows:
        return True
    return _task_folder_has_note_files(username, task_folder)


def _choose_upload_id(username: str, clerk_user_id: str, base_id: str) -> str:
    invalidate_paper_document_ids(username)
    known_ids = paper_document_ids(username) | get_trash_store().trashed_ids_of_owner(username, "paper")
    if base_id in known_ids:
        return base_id
    suffix_pattern = re.compile(rf"^{re.escape(base_id)}-(\d+)$")
    suffixes = [int(match.group(1)) for known in known_ids if (match := suffix_pattern.match(known))]
    if suffixes:
        return f"{base_id}-{min(suffixes)}"
    suffix = 1
    candidate = base_id
    while _note_occupies_slot(username, clerk_user_id, candidate):
        suffix += 1
        candidate = f"{base_id}-{suffix}"
    return candidate


def _purge_trashed_paper(username: str, clerk_user_id: str, document_id: str) -> None:
    from .trash_service import purge_paper

    try:
        if not get_trash_store().claim_item(clerk_user_id, "paper", document_id):
            return
        purge_paper(username, clerk_user_id, document_id)
    except FileArtifactError as exc:
        raise StorageReadError("Could not clear the paper; try again later") from exc


def _settle_upload_id(username: str, clerk_user_id: str, document_id: str) -> bool:
    """Settle the slot's trash state; True when this call restored the trashed paper."""
    store = get_trash_store()
    has_metadata = document_id in paper_document_ids(username)
    if has_metadata:
        if not store.is_trashed(clerk_user_id, "paper", document_id):
            return False
        if store.restore(clerk_user_id, "paper", document_id):
            return True
        if not store.is_trashed(clerk_user_id, "paper", document_id):
            return False
        _purge_trashed_paper(username, clerk_user_id, document_id)
        return False
    if store.is_trashed(clerk_user_id, "paper", document_id):
        _purge_trashed_paper(username, clerk_user_id, document_id)
    return False


def _place_restored_paper(
    username: str,
    clerk_user_id: str,
    document_id: str,
    folder_id: str | None,
    course_id: str | None,
) -> None:
    """Move a paper restored by this upload to the chosen folder or course."""
    target_folder_id, target_course_id = resolve_upload_placement(clerk_user_id, folder_id, course_id)
    metadata = get_document_metadata(username, document_id)
    move_paper_reader_document(
        username,
        document_id,
        base_version=placement_from_metadata(metadata).placement_version,
        folder_id=target_folder_id,
        course_id=target_course_id,
        keep_course=False,
    )


@contextmanager
def upload_slot(
    username: str,
    clerk_user_id: str,
    base_id: str,
    folder_id: str | None = None,
    course_id: str | None = None,
) -> Iterator[str]:
    """Yield the selected document id with its parse lock held and trash state settled."""
    with locked_paper_parse(username, base_id):
        candidate = _choose_upload_id(username, clerk_user_id, base_id)
        with ExitStack() as stack:
            if candidate != base_id:
                stack.enter_context(locked_paper_parse(username, candidate))
            restored = _settle_upload_id(username, clerk_user_id, candidate)
            if restored and (folder_id or course_id):
                _place_restored_paper(username, clerk_user_id, candidate, folder_id, course_id)
            yield candidate
