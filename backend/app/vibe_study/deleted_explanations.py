"""Deleted Vibe Study explanations, each deletion kept as its own snapshot until its marker expires.

A deletion id is `<task_id>.<12 lowercase hex>`. The marker row in `artifact_trash` carries that id
and `deleted_explanations/<deletion id>.json` holds the whole explanation document, including its
`previous` version. Saving a new explanation writes only `explanations/<task_id>.json`, so the
deleted content stays restorable for the retention window and two deletions of one note remain
independent. A snapshot whose cleanup failed after its marker was removed is still removed with
the rest of the note's snapshots by `purge_all_of_note`.
"""

from __future__ import annotations

import os
import re

from app.kernel.artifacts import FileArtifactError
from app.notes.trash_store import _WITHIN_RETENTION, TrashStore, _transaction, get_trash_store
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import get_user_app_dir
from app.vibe_study.artifacts import (
    DELETED_EXPLANATION_ID,
    ROOT_DIR,
    TASK_ID,
    VibeArtifacts,
    deleted_explanation_task_id,
    locked_explanation,
    new_deleted_explanation_id,
)

logger = get_logger(__name__)

_HEADING = re.compile(r"^#[ \t]+(.+?)[ \t]*$", re.MULTILINE)
_SNAPSHOT_EVENT = {
    "event_domain": "vibe_study",
    "event_action": "delete_explanation_snapshot",
    "event_outcome": "failure",
}


def explanation_title(text: str, task_id: str) -> str:
    """The note title the trash shows: its first Markdown heading, or the note id."""
    match = _HEADING.search(text)
    return (match.group(1).strip() if match else task_id)[:160]


def delete(username: str, clerk_user_id: str, task_id: str, name: str) -> str | None:
    """Move the note's current explanation into the trash as its own snapshot.

    Returns the deletion id, or None when the note has no current explanation. The current file
    stays readable until the snapshot and marker exist, and a failed final removal rolls both back.
    """
    if not TASK_ID.fullmatch(task_id):
        return None
    artifacts = VibeArtifacts(username)
    store = get_trash_store()
    with locked_explanation(username, task_id):
        document = artifacts.read_explanation(task_id)
        if document is None:
            return None
        delete_id = new_deleted_explanation_id(task_id)
        artifacts.write_deleted_explanation(delete_id, document)
        try:
            recorded = store.trash(clerk_user_id, "explanation", delete_id, name=name)
        except Exception as exc:
            _discard_snapshot(artifacts, delete_id)
            raise FileArtifactError("Failed to record the deleted explanation") from exc
        if not recorded:
            _discard_snapshot(artifacts, delete_id)
            raise FileArtifactError("Failed to record the deleted explanation")
        try:
            artifacts.delete_explanation(task_id)
        except FileArtifactError:
            _discard_marker(store, clerk_user_id, delete_id)
            _discard_snapshot(artifacts, delete_id)
            raise
        return delete_id


def restore(username: str, clerk_user_id: str, delete_id: str) -> bool:
    """Bring a deleted explanation back as the current one within the retention window.

    A newer current explanation is kept as its own deletion first, so the two can still be
    swapped by restoring either one. Once the marker is removed the restoration is complete;
    removing the restored snapshot file afterwards is cleanup whose failure only logs, leaving
    both explanations reachable. When marker removal fails, the overwritten current explanation
    is put back and the displaced snapshot and marker are dropped, so both sides stay as they
    were for a retry.
    """
    task_id = deleted_explanation_task_id(delete_id)
    artifacts = VibeArtifacts(username)
    store = get_trash_store()
    with locked_explanation(username, task_id):
        if not _is_restorable(clerk_user_id, delete_id):
            return False
        snapshot = artifacts.read_deleted_explanation(delete_id)
        if snapshot is None:
            raise FileArtifactError("Failed to read the deleted Vibe Study explanation")
        current = artifacts.read_explanation(task_id)
        displaced_id: str | None = None
        if current is not None:
            displaced_id = new_deleted_explanation_id(task_id)
            artifacts.write_deleted_explanation(displaced_id, current)
            try:
                recorded = store.trash(
                    clerk_user_id,
                    "explanation",
                    displaced_id,
                    name=_note_title(username, task_id),
                )
            except Exception as exc:
                _discard_snapshot(artifacts, displaced_id)
                raise FileArtifactError("Failed to preserve the current explanation") from exc
            if not recorded:
                _discard_snapshot(artifacts, displaced_id)
                raise FileArtifactError("Failed to preserve the current explanation")
        try:
            artifacts.write_explanation(task_id, snapshot)
        except FileArtifactError:
            if displaced_id is not None:
                _discard_marker(store, clerk_user_id, displaced_id)
                _discard_snapshot(artifacts, displaced_id)
            raise
        try:
            restored = store.restore(clerk_user_id, "explanation", delete_id)
        except Exception as exc:
            _undo_restored_current(artifacts, store, clerk_user_id, task_id, current, displaced_id)
            raise FileArtifactError("Failed to restore the deleted explanation") from exc
        if not restored:
            _undo_restored_current(artifacts, store, clerk_user_id, task_id, current, displaced_id)
            raise FileArtifactError("Failed to restore the deleted explanation")
        _discard_snapshot(artifacts, delete_id)
    return True


def _undo_restored_current(
    artifacts: VibeArtifacts,
    store: TrashStore,
    clerk_user_id: str,
    task_id: str,
    current: dict | None,
    displaced_id: str | None,
) -> None:
    """Put back the explanation the failed restore overwrote, then drop the displaced snapshot once that succeeded."""
    try:
        if current is not None:
            artifacts.write_explanation(task_id, current)
        else:
            artifacts.delete_explanation(task_id)
    except FileArtifactError:
        logger.warning(
            "Could not put the current explanation back after a failed restore",
            exc_info=True,
            extra=_SNAPSHOT_EVENT,
        )
        # The displaced snapshot is now the only copy of the current explanation.
        return
    if displaced_id is not None:
        _discard_marker(store, clerk_user_id, displaced_id)
        _discard_snapshot(artifacts, displaced_id)


def purge(username: str, clerk_user_id: str, delete_id: str) -> bool:
    """Permanently delete one trashed explanation: claim its marker, remove the snapshot, then the marker."""
    task_id = deleted_explanation_task_id(delete_id)
    artifacts = VibeArtifacts(username)
    store = get_trash_store()
    with locked_explanation(username, task_id):
        if not store.claim_item(clerk_user_id, "explanation", delete_id):
            return False
        artifacts.delete_deleted_explanation(delete_id)
        return store.delete_container(clerk_user_id, "explanation", delete_id)


def purge_all_of_note(username: str, clerk_user_id: str, task_id: str) -> None:
    """Remove every deleted explanation snapshot file and marker of one note.

    Snapshot files are listed by the exact `<task_id>.` prefix as well as markers, so a
    snapshot whose marker was already removed (for example a failed post-restore cleanup) is
    removed too, while a note with a similar id keeps its files.
    """
    artifacts = VibeArtifacts(username)
    store = get_trash_store()
    prefix = f"{task_id}."
    directory = get_user_app_dir(username, os.path.join(ROOT_DIR, "deleted_explanations"))
    with locked_explanation(username, task_id):
        for path in UniversalFileHandler.list_files(directory, "*.json", strict=True):
            delete_id = os.path.basename(path)[: -len(".json")]
            if not delete_id.startswith(prefix):
                continue
            if DELETED_EXPLANATION_ID.fullmatch(delete_id):
                artifacts.delete_deleted_explanation(delete_id)
            elif not UniversalFileHandler.remove(path, strict=True):
                raise FileArtifactError("Failed to delete the deleted Vibe Study explanation")
        for delete_id in store.trashed_ids(clerk_user_id, "explanation"):
            if not delete_id.startswith(prefix):
                continue
            if DELETED_EXPLANATION_ID.fullmatch(delete_id):
                artifacts.delete_deleted_explanation(delete_id)
            store.delete_container(clerk_user_id, "explanation", delete_id)


def _is_restorable(clerk_user_id: str, delete_id: str) -> bool:
    with _transaction() as transaction:
        rows = transaction.query(
            f"""SELECT 1 AS found FROM artifact_trash
            WHERE clerk_user_id = :user AND kind = 'explanation'
              AND CAST(item_id AS text) = CAST(:id AS text)
              AND {_WITHIN_RETENTION}""",
            {"user": clerk_user_id, "id": delete_id},
        )
    return bool(rows)


def _note_title(username: str, task_id: str) -> str:
    from app.vibe_study.branches import note_text

    try:
        return explanation_title(note_text(username, task_id), task_id)
    except Exception:
        # The title is only the trash label; a missing or unreadable note keeps the note id.
        return task_id


def _discard_marker(store: TrashStore, clerk_user_id: str, delete_id: str) -> None:
    try:
        store.delete_container(clerk_user_id, "explanation", delete_id)
    except Exception:
        logger.warning("Could not remove a deleted explanation marker", exc_info=True, extra=_SNAPSHOT_EVENT)


def _discard_snapshot(artifacts: VibeArtifacts, delete_id: str) -> None:
    try:
        artifacts.delete_deleted_explanation(delete_id)
    except FileArtifactError:
        logger.warning("Could not remove a deleted explanation snapshot", exc_info=True, extra=_SNAPSHOT_EVENT)
