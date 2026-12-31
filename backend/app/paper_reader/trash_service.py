"""Soft delete and permanent purge of uploaded papers.

A trashed paper keeps every file in place; its `artifact_trash` marker hides it from the
library and every paper route. Purging removes only the paper's own files and rows, leaving
same-id note files, history and task rows in `tasks/<id>/` untouched.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

from app.document_parsing.execution import stop_dispatched_task
from app.document_parsing.task_service import TaskType, task_manager
from app.kernel.artifacts import (
    FileArtifactError,
    delete_artifact_workspaces,
    purge_artifact_kind,
    workspace_for_task_folder,
)
from app.kernel.history_usage import StoredFiles
from app.learning.progress_store import ProgressStoreError
from app.notes.chat_identity import migrate_chat_note_ids, paper_chat_key, retire_chat_aliases
from app.notes.trash_store import get_trash_store
from app.shared.document_ownership import (
    PAPER_READER_METADATA_FILE,
    invalidate_paper_document_ids,
)
from app.shared.logger import get_logger
from app.shared.s3_service import S3Service
from app.shared.storage_utils import use_object_storage
from app.shared.user_paths import resolve_user_task_folder

from .lens_service import PAPER_HIGHLIGHT_TRACK, delete_lens_workspace, get_lens_workspace_path, locked_lens
from .parse_job import cancel_paper_parse_task
from .parse_tasks import find_active_paper_parse
from .storage_service import (
    PaperReaderStorageError,
    build_paper_reader_s3_key,
    build_paper_reader_s3_prefix,
    get_document_metadata,
    is_paper_reader_document,
    locked_paper_parse,
    resolve_document_dir,
)
from .translation_service import (
    clear_translation_trash,
    delete_translation_store,
    get_translation_store_path,
    locked_translation,
)

logger = get_logger(__name__)


def trash_paper(username: str, clerk_user_id: str, document_id: str) -> bool:
    """Move a paper to the trash and cancel its active parse; False when it is not in the library."""
    from app.notes import trash

    with locked_paper_parse(username, document_id):
        if not is_paper_reader_document(username, document_id, strict=True):
            return False
        metadata = get_document_metadata(username, document_id)
        while (task := find_active_paper_parse(clerk_user_id, document_id)) is not None:
            try:
                stop_dispatched_task(task)
            except Exception as exc:
                logger.warning("Failed to stop distributed task %s: %s", task.id, exc)
            if not cancel_paper_parse_task(task.id):
                break
        if find_active_paper_parse(clerk_user_id, document_id) is not None:
            raise PaperReaderStorageError("Failed to cancel the paper parse")
        name = str(metadata.get("display_name") or document_id)
        return trash.trash_artifact(clerk_user_id, "paper", document_id, name)


def _purge_paper_chat(username: str, clerk_user_id: str, chat_key: str) -> None:
    from app.chat.attachments import delete_unreferenced_attachments
    from app.chat.service import conversation_service

    try:
        attachment_ids = conversation_service.note_conversation_attachment_ids(clerk_user_id, chat_key)
        conversation_service.delete_note_conversations(clerk_user_id, chat_key)
        delete_unreferenced_attachments(username, clerk_user_id, sorted(attachment_ids))
    finally:
        retire_chat_aliases(clerk_user_id, chat_key)


def _remove_empty_task_dirs(tasks_dir: str) -> None:
    """Remove the translation artifact folder and each now-empty parent up to the task folder."""
    task_dir = Path(tasks_dir)
    current = task_dir / ".artifacts" / "structured"
    while True:
        try:
            current.rmdir()
        except FileNotFoundError:
            pass
        except OSError:
            return
        if current == task_dir:
            return
        current = current.parent


def _delete_paper_files(username: str, document_id: str, paper_dir: str) -> None:
    if use_object_storage():
        s3 = S3Service()
        prefix = f"{build_paper_reader_s3_prefix(username, document_id)}/"
        try:
            files = s3.list_files_strict(prefix=prefix)
        except Exception as exc:
            raise FileArtifactError("Failed to list the paper files for deletion") from exc
        metadata_key = build_paper_reader_s3_key(username, document_id, PAPER_READER_METADATA_FILE)
        keys = sorted({str(file.get("name") or "") for file in files} - {metadata_key, ""})
        for key in keys:
            if not s3.delete_file(key, missing_ok=True):
                raise FileArtifactError(f"Failed to delete paper object {key}")
        if not s3.delete_file(metadata_key, missing_ok=True):
            raise FileArtifactError("Failed to delete the paper metadata object")
    try:
        shutil.rmtree(paper_dir)
    except FileNotFoundError:
        pass
    except OSError as exc:
        raise FileArtifactError("Failed to delete the paper directory") from exc


def _delete_paper_progress(clerk_user_id: str, document_id: str) -> None:
    from app.learning.progress_routes import get_progress_store

    try:
        get_progress_store().delete_note(clerk_user_id, document_id)
    except ProgressStoreError as exc:
        raise FileArtifactError("Failed to delete the paper progress") from exc


def purge_paper(username: str, clerk_user_id: str, document_id: str) -> bool:
    """Delete a trashed paper's own files and rows; False when another purge already finished it.

    The caller has claimed the trash marker. Any failed step raises `FileArtifactError` and keeps
    the marker, so the next run repeats the purge from the start.
    """
    store = get_trash_store()
    chat_key = paper_chat_key(document_id)
    try:
        migrate_chat_note_ids(username, clerk_user_id, retiring_key=chat_key)
    except Exception as exc:
        raise FileArtifactError("Failed to migrate the paper chat keys") from exc
    try:
        with locked_paper_parse(username, document_id):
            if not store.is_trashed(clerk_user_id, "paper", document_id):
                return False
            try:
                tasks_dir = resolve_user_task_folder(username, document_id)
                paper_dir = str(resolve_document_dir(username, document_id))
                try:
                    task_manager.delete_tasks_by_folder(
                        document_id, clerk_user_id, task_types=[TaskType.PAPER_PARSE]
                    )
                except Exception as exc:
                    raise FileArtifactError("Failed to delete the paper parse tasks") from exc
                with locked_translation(username, document_id):
                    if not delete_translation_store(username, document_id):
                        raise FileArtifactError("Failed to delete the paper translation")
                    try:
                        clear_translation_trash(clerk_user_id, document_id)
                    except Exception as exc:
                        raise FileArtifactError("Failed to clear the paper translation trash entry") from exc
                    try:
                        purge_artifact_kind(workspace_for_task_folder(tasks_dir), "paper.translation")
                    except Exception as exc:
                        raise FileArtifactError("Failed to delete the paper translation artifacts") from exc
                with locked_lens(username, document_id):
                    if not delete_lens_workspace(username, document_id):
                        raise FileArtifactError("Failed to delete the Lens workspace")
                    try:
                        purge_artifact_kind(workspace_for_task_folder(tasks_dir), PAPER_HIGHLIGHT_TRACK.kind)
                    except Exception as exc:
                        raise FileArtifactError("Failed to delete the paper annotation artifacts") from exc
                try:
                    _purge_paper_chat(username, clerk_user_id, chat_key)
                except FileArtifactError:
                    raise
                except Exception as exc:
                    raise FileArtifactError("Failed to delete the paper conversations") from exc
                try:
                    delete_artifact_workspaces([workspace_for_task_folder(paper_dir)])
                except Exception as exc:
                    raise FileArtifactError("Failed to delete the paper artifact rows") from exc
                _delete_paper_files(username, document_id, paper_dir)
                _delete_paper_progress(clerk_user_id, document_id)
                _remove_empty_task_dirs(tasks_dir)
                return store.delete_container(clerk_user_id, "paper", document_id)
            except FileArtifactError:
                raise
            except Exception as exc:
                raise FileArtifactError("Failed to delete the paper") from exc
            finally:
                invalidate_paper_document_ids(username)
    except FileArtifactError:
        raise
    except Exception as exc:
        raise FileArtifactError("Failed to delete the paper") from exc


def paper_trash_files(stored: StoredFiles, username: str, document_id: str) -> dict[str, int]:
    """The paper's files and its own artifacts in the shared task directory."""
    files = stored.tree(str(resolve_document_dir(username, document_id)))
    files.update(stored.file(get_translation_store_path(username, document_id)))
    files.update(stored.file(get_lens_workspace_path(username, document_id)))
    tasks_dir = resolve_user_task_folder(username, document_id)
    for kind in ("paper.translation", PAPER_HIGHLIGHT_TRACK.kind):
        files.update(stored.tree(os.path.join(tasks_dir, ".artifacts", "structured", kind)))
    return files
