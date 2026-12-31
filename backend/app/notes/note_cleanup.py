"""Hard-delete cleanup of one note: the single place that removes a note for good.

Used by the sweep of a claimed note and by the trash purge. Each run reports how much it removed,
so a clean repeat is distinguishable from a run that still found files or rows written late.
"""

from __future__ import annotations

from app.document_parsing.task_service import task_manager
from app.kernel.artifacts import delete_artifact_workspaces, get_artifact_store, workspace_for_task_folder
from app.notes.note_helpers import _get_task_lock
from app.persistence.locking import named_lock
from app.persistence.plugin_documents import release_links
from app.shared.logger import get_logger
from app.shared.user_paths import resolve_user_task_folder, task_storage_prefixes

logger = get_logger(__name__)


def task_s3_prefix_candidates(username: str, task_id: str) -> list[str]:
    """Return task folder prefixes for new and legacy S3 key layouts."""
    return [f"{prefix}{task_id}/" for prefix in task_storage_prefixes(username)]


def delete_task_files_s3(username: str, task_id: str) -> int:
    """Delete all S3 objects under a task folder prefix.

    Raises when storage leaves an object behind, so the trash claim keeps the retry.
    """
    from app.shared.s3_service import S3Service

    s3 = S3Service()
    to_delete: set[str] = set()

    for prefix in task_s3_prefix_candidates(username, task_id):
        files = s3.list_files_strict(prefix=prefix)
        for obj in files:
            key = obj.get("name")
            if key and key.startswith(prefix):
                to_delete.add(key)

    if not to_delete:
        return 0

    for key in sorted(to_delete):
        if not s3.delete_file(key, missing_ok=True):
            raise RuntimeError("Failed to delete note storage")
    return len(to_delete)


def _delete_task_files(username: str, task_id: str) -> int:
    from app.document_parsing.celery_tasks import _delete_folder_from_local
    from app.shared.storage_utils import use_object_storage

    # Object-backed checkpoints also leave a local copy on the writing worker.
    deleted = delete_task_files_s3(username, task_id) if use_object_storage() else 0
    return deleted + _delete_folder_from_local(username, task_id)


def purge_note(username: str, clerk_user_id: str, task_id: str) -> int:
    """Delete a note's storage files, task rows, search projection, Vibe Study files, reading progress,
    quiz sets and chat conversations. Knowledge answers stay as evidence of their knowledge points.

    Returns the number of files, rows and registered artifact workspaces removed this round; a
    clean note returns 0. Raises when a step fails so the caller keeps the item for the next sweep.
    """
    from app.chat.attachments import delete_unreferenced_attachments
    from app.chat.service import conversation_service
    from app.learning.progress_routes import get_progress_store
    from app.learning.quiz_backend import get_quiz_store
    from app.notes import search_index
    from app.notes.chat_identity import migrate_chat_note_ids, retire_chat_aliases
    from app.notes.note_store import NOTE_LOCK_TIMEOUT_SECONDS
    from app.notes.trash import _purge_released_documents
    from app.notes.trash_store import _transaction, get_trash_store
    from app.paper_reader.translation_service import (
        clear_translation_trash,
        delete_translation_store,
        locked_translation,
    )
    from app.vibe_study.branches import purge_note_study

    migrate_chat_note_ids(username, clerk_user_id, retiring_key=task_id)
    logger.info("Purging note: user=%s folder=%s", username, task_id)
    # The per-task in-process lock serializes with note saves in this process.
    with _get_task_lock(username, task_id):
        # Share creation and note saves take the same database lock across processes, so a
        # concurrent upsert cannot pass its title check and recreate the share after deletion.
        # The wait is bounded: the scheduled purge repeats a sweep that timed out.
        with named_lock(f"note:{username}:{task_id}", timeout=NOTE_LOCK_TIMEOUT_SECONDS):
            get_trash_store().delete_note_share(clerk_user_id, task_id)
            # A concurrent translation save must see the file and its markers together.
            with locked_translation(username, task_id):
                if not delete_translation_store(username, task_id):
                    raise RuntimeError("Failed to delete note translation cache")
                clear_translation_trash(clerk_user_id, task_id)
            from app.notes.source_materials import purge_task_materials

            purge_task_materials(username, clerk_user_id, task_id)
            deleted = _delete_task_files(username, task_id)
            retire_chat_aliases(clerk_user_id, task_id)
            with _transaction() as tx:
                removed = release_links(tx, clerk_user_id, "note", task_id)
        # Commit the claims before file cleanup so a failed deletion can be retried independently.
        removed += _purge_released_documents(username, clerk_user_id)
        purge_note_study(username, clerk_user_id, task_id)
        get_progress_store().delete_note(clerk_user_id, task_id)
        get_quiz_store().delete_note(clerk_user_id, task_id)
        attachment_ids = conversation_service.note_conversation_attachment_ids(clerk_user_id, task_id)
        conversation_service.delete_note_conversations(clerk_user_id, task_id)
        delete_unreferenced_attachments(username, clerk_user_id, sorted(attachment_ids))
        search_index.delete_note(username, task_id)
        removed += task_manager.delete_tasks_by_folder(task_id, clerk_user_id)
        try:
            note_folder = resolve_user_task_folder(username, task_id)
        except Exception:
            note_folder = ""
        workspaces = {prefix + task_id for prefix in task_storage_prefixes(username)}
        if note_folder:
            workspaces.add(workspace_for_task_folder(note_folder))
        prefixes = tuple(f"{workspace}/" for workspace in workspaces)
        registered = {
            workspace
            for workspace in get_artifact_store().list_workspaces_for_owner(username)
            if workspace in workspaces or workspace.startswith(prefixes)
        }
        delete_artifact_workspaces(sorted(registered))
    logger.info(
        "Purge complete: folder=%s files=%d db_records=%d artifact_workspaces=%d",
        task_id,
        deleted,
        removed,
        len(registered),
    )
    return deleted + removed + len(registered)
