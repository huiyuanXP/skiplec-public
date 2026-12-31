"""Trash: user deletions are soft deletes, restorable for `RETENTION_DAYS`, purged afterwards.

This module is the one place where trash rules are enforced:

- `trash_note`, `trash_container`, `restore`, `purge_item`, `empty_trash`, `list_trash` are the
  user-facing operations behind the delete routes and `/trash` routes.
- `visible_notes` and `visible_folders` keep trashed items out of every list that is built on
  the note listing (sidebar, search backfill, knowledge maps, progress, cheat sheets); the folder
  and course stores filter their own trashed rows.
- `LiveNoteRoute` answers 404 for any route with a `{task_id}` / `{task_folder}` path parameter
  when that note is in the trash; `ensure_live_note` answers the same for a route that names the
  note in its request body.
- `NoteRoute` adds the notes-subsystem ownership guard: a route naming an uploaded paper's id
  answers 404, so every notes route rejects paper documents in one shared dependency.
- `purge_expired` hard-deletes expired items; Celery beat and the scheduled Lambda run it for
  every user, while a user's own trash requests run it only for their unclaimed items.

Membership. Trashing a folder or course keeps `folder_id` / `course_id` on its notes. While the
folder or course is in the trash its notes show as unfiled / uncategorized, so a deletion never
hides a note; restoring the folder or course brings back every note that still points at it.
Purging it clears the pointer (`ON DELETE SET NULL`).

Notes. A note with finished content is trashed and restorable for the retention window. A note
without one has nothing to restore: deleting it claims its `note_trash` row and cancels its tasks
in one transaction, then sweeps its files in a background task. An expired or permanently deleted
note is claimed the same way and swept in a background task. The `note_trash` row is the deletion
marker: it stays until a sweep removes nothing and the claim has settled for `SETTLE_HOURS`, so
late writers from cancelled tasks cannot leave files or rows behind.
"""

from __future__ import annotations

import json
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import Depends, HTTPException, Request
from fastapi.routing import APIRoute

from app.agent_sessions import store as turn_store
from app.auth.access_tokens import purge_session_tokens
from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.errors import capture_error
from app.document_parsing.task_service import TaskType
from app.kernel.artifacts import FileArtifactError
from app.kernel.history_usage import StoredFiles
from app.kernel.retention import RETENTION_DAYS
from app.kernel.trash_registry import (
    get_trash_kind,
    get_trash_purge_handler,
    register_trash_purge,
    trash_kind_names,
)
from app.learning.explanations import PointExplanations
from app.notes import search_index, trash_store
from app.notes.note_cleanup import purge_note
from app.notes.note_helpers import NoteItem, _find_note_md_file, _is_note_file
from app.notes.trash_kinds import register_builtin_trash_kinds
from app.notes.trash_store import (
    Kind,
    PurgeTarget,
    TrashSnapshot,
    get_trash_store,
)
from app.persistence.plugin_documents import claimed_ids, release_links
from app.shared.document_ownership import paper_document_ids
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from app.vibe_study import deleted_explanations
from app.vibe_study.artifacts import (
    DELETED_EXPLANATION_ID,
    TASK_ID,
    TreeScope,
    VibeArtifacts,
)
from app.vibe_study.branches import change_trashed_branch

logger = get_logger(__name__)


def __getattr__(name: str) -> tuple[str, ...]:
    if name == "KINDS":
        return trash_kind_names()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = [
    "RETENTION_DAYS",
    "LiveNoteRoute",
    "NoteRoute",
    "PurgeOutcome",
    "TrashEntry",
    "empty_trash",
    "ensure_live_note",
    "ensure_live_task",
    "item_files",
    "list_trash",
    "purge_expired",
    "purge_item",
    "purge_one",
    "delete_unfinished_note",
    "restore",
    "sweep_notes",
    "restore_notes",
    "task_is_trashed",
    "trash_artifact",
    "trash_container",
    "trash_note",
    "trash_notes",
    "trash_kind_names",
    "visible_folders",
    "visible_notes",
    "visible_tasks",
]

_NOTE_PATH_PARAMETERS = ("task_id", "task_folder")


@dataclass(frozen=True)
class PurgeOutcome:
    """How many expired items a purge run removed and how many it could not remove."""

    purged: int = 0
    failed: int = 0


@dataclass(frozen=True)
class TrashEntry:
    kind: Kind
    id: str
    name: str
    deleted_at: datetime
    expires_at: datetime
    days_left: int


# --- Deleting and restoring ------------------------------------------------------------


def trash_note(username: str, clerk_user_id: str, task_id: str) -> bool:
    """Move a note to the trash and drop it from search. False when it is missing or already trashed."""
    if not get_trash_store().trash(clerk_user_id, "note", task_id):
        return False
    search_index.sync_projection(search_index.delete_note, username, task_id)
    return True


def trash_notes(username: str, clerk_user_id: str, task_ids: Sequence[str]) -> tuple[set[str], set[str]]:
    """Move notes to the trash in one transaction and drop newly trashed notes from search.

    Returns (newly trashed, already trashed).
    """
    newly, already = get_trash_store().trash_notes(clerk_user_id, task_ids)
    if newly:
        search_index.sync_projection(search_index.delete_notes, username, sorted(newly))
    return newly, already


def restore_notes(
    current_user: CurrentUser, task_ids: Sequence[str], file_names: Mapping[str, str]
) -> tuple[set[str], set[str]]:
    """Restore notes within the retention window in one transaction; return (restored, still trashed)."""
    restored, still_trashed = get_trash_store().restore_notes(current_user.clerk_user_id, task_ids)
    if restored:
        # The tombstone written at deletion would keep the notes out of search; mark them for re-indexing.
        search_index.sync_projection(
            search_index.begin_updates,
            current_user.username,
            [(task_id, file_names.get(task_id, "note.md")) for task_id in sorted(restored)],
        )
    return restored, still_trashed


def trash_container(clerk_user_id: str, kind: Kind, item_id: str) -> bool:
    """Move a folder or course to the trash. False when it is missing, not the user's, or already trashed."""
    return get_trash_store().trash(clerk_user_id, kind, item_id)


def _artifact_spec(kind: Kind):
    spec = get_trash_kind(kind)
    if spec is None or not spec.artifact:
        raise ValueError(f"Not an artifact kind: {kind}")
    return spec


def trash_artifact(clerk_user_id: str, kind: Kind, item_id: str, name: str) -> bool:
    """Move a file-backed artifact to the trash. False when it is already trashed."""
    _artifact_spec(kind)
    return get_trash_store().trash(clerk_user_id, kind, item_id, name=name)


def restore(current_user: CurrentUser, kind: Kind, item_id: str, name: str | None = None) -> bool:
    """Restore an item within the retention window. False when there is nothing to restore."""
    if name is not None and kind != "material":
        raise HTTPException(status_code=422, detail="Only source materials can be restored under a new name")
    if kind == "study_branch":
        return change_trashed_branch(current_user.username, current_user.clerk_user_id, item_id, restore=True)
    if kind == "material":
        from app.notes import source_materials

        return source_materials.restore_material(current_user, item_id, name=name)
    if kind == "knowledge_relation":
        return _restore_relation(current_user.clerk_user_id, item_id)
    if kind == "knowledge_merge":
        return _restore_knowledge_merge(current_user, item_id)
    if kind == "explanation":
        try:
            return deleted_explanations.restore(current_user.username, current_user.clerk_user_id, item_id)
        except FileArtifactError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
    if kind == "translation":
        from app.llm.translation_errors import TranslationError
        from app.paper_reader.translation_service import restore_translations

        try:
            return restore_translations(current_user.clerk_user_id, current_user.username, item_id)
        except TranslationError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
    store = get_trash_store()
    if kind == "plugin_document":
        from app.kernel.plugin_documents import restorable

        if not store.is_trashed(current_user.clerk_user_id, kind, item_id):
            return False
        if not restorable(current_user.clerk_user_id, item_id):
            raise HTTPException(status_code=409, detail="Restore a linked note, knowledge point or course first")
    if not store.restore(current_user.clerk_user_id, kind, item_id):
        return False
    if kind == "note":
        # The tombstone written at deletion would keep the note out of search; mark it for re-indexing.
        from app.notes import note_store

        note_store.reindex_note(
            current_user.username,
            item_id,
            _find_note_md_file(current_user.username, item_id),
        )
    return True


def _restore_relation(clerk_user_id: str, item_id: str) -> bool:
    from app.learning.relation_routes import get_relation_service
    from app.learning.relation_service import RelationNotFoundError, RestoreRefusedError

    try:
        get_relation_service().restore_relation(clerk_user_id, item_id)
    except RelationNotFoundError:
        return False
    except RestoreRefusedError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return True


def _restore_knowledge_merge(current_user: CurrentUser, item_id: str) -> bool:
    from app.learning.knowledge_backend import get_change_store
    from app.learning.knowledge_change_operations import undo_change_for
    from app.learning.point_changes import ChangeConflictError, ChangeNotFoundError

    if get_change_store().merge_source(current_user.clerk_user_id, item_id) is None:
        return False
    try:
        undo_change_for(current_user, item_id)
    except ChangeNotFoundError:
        return False
    except ChangeConflictError as exc:
        raise HTTPException(status_code=409, detail={"message": str(exc), "reason": exc.reason}) from exc
    return True


def delete_unfinished_note(username: str, clerk_user_id: str, task_id: str) -> None:
    """Claim a note with no finished content for cleanup and drop it from search."""
    get_trash_store().begin_purge(clerk_user_id, task_id)
    search_index.sync_projection(search_index.delete_note, username, task_id)


def sweep_notes(username: str, clerk_user_id: str, task_ids: Sequence[str]) -> None:
    """Sweep claimed notes in a background task; a failure leaves the row for the schedule."""
    for task_id in task_ids:
        try:
            _purge_note(username, clerk_user_id, task_id)
        except Exception as exc:
            capture_error(exc, context="note-purge-sweep")
            logger.error("Background note sweep failed for folder %s: %s", task_id, exc)


def purge_item(current_user: CurrentUser, kind: Kind, item_id: str) -> bool:
    """Delete one trashed item for good (the user's "Delete permanently").

    A note is only claimed here: the route's background sweep removes its files and rows.
    """
    if kind == "note":
        return get_trash_store().claim_note(current_user.clerk_user_id, item_id)
    return _purge(PurgeTarget(current_user.clerk_user_id, kind, item_id), current_user.username)


def empty_trash(current_user: CurrentUser) -> tuple[int, list[str]]:
    """Delete the user's trash for good; returns (claimed or purged count, notes for the sweep)."""
    store = get_trash_store()
    purged = 0
    note_ids: list[str] = []
    for kind in trash_kind_names():
        for item_id in store.trashed_ids(current_user.clerk_user_id, kind):
            if kind == "note":
                if store.claim_note(current_user.clerk_user_id, item_id):
                    purged += 1
                    note_ids.append(item_id)
            elif _purge(PurgeTarget(current_user.clerk_user_id, kind, item_id), current_user.username):
                purged += 1
    return purged, note_ids


def _delete_artifact_files(owner: str, clerk_user_id: str, kind: Kind, item_id: str) -> bool:
    """Remove the files of one claimed artifact; False when a concurrent save cleared its marker.

    The marker is rechecked under the artifact lock so a save that replaced the trashed content
    keeps its new file. Raises `FileArtifactError` so the purge retries failed deletions.
    """
    store = get_trash_store()
    if kind == "cheatsheet":
        from app.cheatsheet.artifacts import SheetArtifacts

        if not store.is_trashed(clerk_user_id, kind, item_id):
            return False
        if not SheetArtifacts(owner).remove(item_id):
            raise FileArtifactError("Failed to delete the cheat sheet")
        return True
    raise ValueError(f"Unsupported artifact kind: {kind}")


def _resolve_owner(username: str | None, clerk_user_id: str) -> str:
    owner = username or owner_username(clerk_user_id)
    if not owner:
        raise LookupError(f"No storage owner for {clerk_user_id}")
    return owner


def _explanation_key(clerk_user_id: str, point_id: str) -> str | None:
    from app.learning.knowledge_backend import get_knowledge_store

    return get_knowledge_store().explanation_key(clerk_user_id, point_id)


def _purge_study_branch(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    return change_trashed_branch(_resolve_owner(username, clerk_user_id), clerk_user_id, item_id, restore=False)


def _purge_note(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    store = get_trash_store()
    owner = _resolve_owner(username, clerk_user_id)
    if not store.claim_note(clerk_user_id, item_id):
        return False
    from app.learning.knowledge_backend import get_suggestion_store

    removed = purge_note(owner, clerk_user_id, item_id)
    get_suggestion_store().delete_scan(clerk_user_id, item_id)
    if removed > 0:
        return True
    return store.forget_note(clerk_user_id, item_id)


def _purge_plugin_document(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    from app.kernel.plugin_documents import purge

    store = get_trash_store()
    if not store.claim_item(clerk_user_id, "plugin_document", item_id):
        return False
    if not purge(_resolve_owner(username, clerk_user_id), clerk_user_id, item_id):
        return False
    return store.delete_container(clerk_user_id, "plugin_document", item_id)


def _purge_released_documents(username: str | None, clerk_user_id: str) -> int:
    with trash_store._transaction() as tx:
        document_ids = claimed_ids(tx, clerk_user_id)
    purged = 0
    for document_id in document_ids:
        try:
            if _purge_plugin_document(username, clerk_user_id, document_id):
                purged += 1
        except Exception:
            logger.exception(
                "Released plugin document stays claimed for the next purge",
                extra={
                    "event_domain": "trash",
                    "event_action": "purge",
                    "event_outcome": "failure",
                    "fields": {"kind": "plugin_document", "item_id": document_id},
                },
            )
    return purged


def _purge_conversation(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    store = get_trash_store()
    owner = _resolve_owner(username, clerk_user_id)
    if not store.claim_item(clerk_user_id, "conversation", item_id):
        return False
    from app.chat.attachments import delete_unreferenced_attachments
    from app.chat.service import conversation_service

    attachment_ids = conversation_service.conversation_attachment_ids(item_id, clerk_user_id)
    if not store.delete_container(clerk_user_id, "conversation", item_id):
        return False
    delete_unreferenced_attachments(owner, clerk_user_id, sorted(attachment_ids))
    return True


def _purge_container_row(_username: str | None, clerk_user_id: str, kind: str, item_id: str) -> bool:
    store = get_trash_store()
    return store.claim_item(clerk_user_id, kind, item_id) and store.delete_container(clerk_user_id, kind, item_id)


def _purge_folder(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    return _purge_container_row(username, clerk_user_id, "folder", item_id)


def _purge_paper_folder(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    return _purge_container_row(username, clerk_user_id, "paper_folder", item_id)


def _purge_course(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    if not _purge_container_row(username, clerk_user_id, "course", item_id):
        return False
    _purge_released_documents(username, clerk_user_id)
    return True


def _purge_knowledge_relation(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    return _purge_container_row(username, clerk_user_id, "knowledge_relation", item_id)


def _purge_knowledge_merge(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    store = get_trash_store()
    owner = _resolve_owner(username, clerk_user_id)
    from app.learning.knowledge_backend import get_change_store, get_knowledge_store

    source = get_change_store().merge_source(clerk_user_id, item_id)
    if not store.claim_item(clerk_user_id, "knowledge_merge", item_id):
        return False
    if not store.delete_container(clerk_user_id, "knowledge_merge", item_id):
        return False
    if source is None:
        return True
    source_id, key, _ = source
    keys = get_knowledge_store().list_explanation_keys(clerk_user_id)
    if source_id not in keys:
        with trash_store._transaction() as tx:
            release_links(tx, clerk_user_id, "point", source_id)
        _purge_released_documents(owner, clerk_user_id)
        VibeArtifacts(owner).delete_trees([source_id])
    if key and key not in keys.values():
        try:
            PointExplanations(owner).delete(source_id, key)
        except Exception:
            # The change row is already deleted, so any remaining explanation is unreachable.
            logger.warning(
                "Could not delete the explanation of a purged knowledge merge",
                exc_info=True,
                extra={
                    "event_domain": "trash",
                    "event_action": "delete_explanation",
                    "event_outcome": "failure",
                    "fields": {"item_id": item_id},
                },
            )
    return True


def _purge_endpoint(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    return _purge_container_row(username, clerk_user_id, "endpoint", item_id)


def _purge_artifact(username: str | None, clerk_user_id: str, kind: str, item_id: str) -> bool:
    store = get_trash_store()
    owner = _resolve_owner(username, clerk_user_id)
    if not store.claim_item(clerk_user_id, kind, item_id):
        return False
    if not _delete_artifact_files(owner, clerk_user_id, kind, item_id):
        return False
    return store.delete_container(clerk_user_id, kind, item_id)


def _purge_cheatsheet(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    return _purge_artifact(username, clerk_user_id, "cheatsheet", item_id)


def _purge_explanation(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    owner = _resolve_owner(username, clerk_user_id)
    return deleted_explanations.purge(owner, clerk_user_id, item_id)


def _purge_translation(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    from app.paper_reader.translation_service import purge_trashed_translations

    owner = _resolve_owner(username, clerk_user_id)
    if not get_trash_store().claim_item(clerk_user_id, "translation", item_id):
        return False
    return purge_trashed_translations(clerk_user_id, owner, item_id)


def _purge_knowledge_point(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    store = get_trash_store()
    owner = _resolve_owner(username, clerk_user_id)
    if not store.claim_item(clerk_user_id, "knowledge_point", item_id):
        return False
    key = _explanation_key(clerk_user_id, item_id)
    # The row decides whether the item exists, so it goes first: a row that a concurrent re-create
    # revived is no longer the claimed item and keeps its study tree.
    if not store.delete_container(clerk_user_id, "knowledge_point", item_id):
        return False
    _purge_released_documents(owner, clerk_user_id)
    VibeArtifacts(owner).delete_trees([item_id])
    try:
        if key is not None:
            PointExplanations(owner).delete(item_id, key)
    except Exception:
        # The deleted row makes any remaining explanation unreachable.
        logger.warning(
            "Could not delete the explanation of a purged knowledge point",
            exc_info=True,
            extra={
                "event_domain": "trash",
                "event_action": "delete_explanation",
                "event_outcome": "failure",
                "fields": {"item_id": item_id},
            },
        )
    return True


def _purge_material(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    store = get_trash_store()
    owner = _resolve_owner(username, clerk_user_id)
    if not store.claim_item(clerk_user_id, "material", item_id):
        return False
    from app.notes import source_materials

    if not source_materials.purge_material(owner, item_id):
        raise FileArtifactError("Failed to delete the source material")
    return store.delete_container(clerk_user_id, "material", item_id)


def _purge_paper(username: str | None, clerk_user_id: str, item_id: str) -> bool:
    store = get_trash_store()
    owner = _resolve_owner(username, clerk_user_id)
    if not store.claim_item(clerk_user_id, "paper", item_id):
        return False
    from app.paper_reader.trash_service import purge_paper

    return purge_paper(owner, clerk_user_id, item_id)


def register_builtin_trash_purges() -> None:
    register_builtin_trash_kinds()
    register_trash_purge("study_branch", _purge_study_branch)
    register_trash_purge("note", _purge_note)
    register_trash_purge("plugin_document", _purge_plugin_document)
    register_trash_purge("conversation", _purge_conversation)
    register_trash_purge("folder", _purge_folder)
    register_trash_purge("paper_folder", _purge_paper_folder)
    register_trash_purge("course", _purge_course)
    register_trash_purge("cheatsheet", _purge_cheatsheet)
    register_trash_purge("explanation", _purge_explanation)
    register_trash_purge("translation", _purge_translation)
    register_trash_purge("knowledge_point", _purge_knowledge_point)
    register_trash_purge("knowledge_relation", _purge_knowledge_relation)
    register_trash_purge("knowledge_merge", _purge_knowledge_merge)
    register_trash_purge("endpoint", _purge_endpoint)
    register_trash_purge("material", _purge_material)
    register_trash_purge("paper", _purge_paper)


def _purge(target: PurgeTarget, username: str | None = None) -> bool:
    """Permanently delete one trashed item through its registered kind handler."""
    register_builtin_trash_purges()
    handler = get_trash_purge_handler(target.kind)
    if handler is None:
        raise ValueError(f"Unknown trash kind: {target.kind}")
    return handler(username, target.clerk_user_id, target.id)


def _safe_segment(value: str) -> bool:
    return bool(value) and value not in {".", ".."} and "/" not in value and "\\" not in value and "\x00" not in value


def _study_branch_files(stored: StoredFiles, owner: str, clerk_user_id: str, item_id: str) -> dict[str, int]:
    with trash_store._transaction() as transaction:
        rows = transaction.query(
            """SELECT task_id, CAST(point_id AS text) AS point_id, node_id
            FROM study_branch_trash
            WHERE clerk_user_id = :user AND id = CAST(:id AS text)""",
            {"user": clerk_user_id, "id": item_id},
        )
    if not rows:
        return {}
    row = rows[0]
    scope: TreeScope = "note" if row["task_id"] else "point"
    tree_id = row["task_id"] or row["point_id"]
    artifacts = VibeArtifacts(owner)
    path = artifacts._tree_path(tree_id, scope)
    key = next(iter(stored.file(path)), None)
    if key is None:
        return {}
    document = artifacts.read_tree(tree_id, scope=scope)
    if document is None:
        return {}
    nodes = document["nodes"]
    if not isinstance(nodes, list):
        raise ValueError("Invalid study tree nodes")
    node_id = row["node_id"]
    removed = {node_id}
    changed = True
    while changed:
        changed = False
        for node in nodes:
            if not isinstance(node, dict):
                continue
            candidate = str(node.get("id") or "")
            if candidate and candidate not in removed and node.get("parent_id") in removed:
                removed.add(candidate)
                changed = True
    files: dict[str, int] = {}
    last = len(nodes) - 1
    for index, node in enumerate(nodes):
        if not isinstance(node, dict):
            continue
        node_id_value = str(node.get("id") or "")
        if node_id_value not in removed:
            continue
        size = len(json.dumps(node, ensure_ascii=False).encode("utf-8"))
        # Each array element but the last owns its ", " separator in the stored file.
        if index < last:
            size += len(", ")
        files[f"{key}#node:{node_id_value}"] = size
    return files


def _file_bytes(path: str) -> int:
    """Measure the current file under the translation service's projection lock."""
    info = UniversalFileHandler.get_file_info(path, strict=True)
    return int(info["size"]) if info is not None else 0


def _attachment_files(
    stored: StoredFiles, clerk_user_id: str, username: str, kind: Kind, item_id: str
) -> dict[str, int]:
    from app.chat.attachments import _attachment_dir, _validate_attachment_id
    from app.chat.service import conversation_service
    from app.notes.chat_identity import paper_chat_key

    if kind == "conversation":
        ids = conversation_service.conversation_attachment_ids(item_id, clerk_user_id)
    else:
        chat_key = paper_chat_key(item_id) if kind == "paper" else item_id
        ids = conversation_service.note_conversation_attachment_ids(clerk_user_id, chat_key)
    referenced = conversation_service.referenced_attachment_ids(clerk_user_id, sorted(ids), exclude_trashed=True)
    files: dict[str, int] = {}
    for attachment_id in ids - referenced:
        if _validate_attachment_id(attachment_id):
            files.update(stored.tree(_attachment_dir(username, attachment_id)))
    return files


def item_files(
    stored: StoredFiles, clerk_user_id: str, username: str, kind: Kind, item_id: str
) -> dict[str, int]:
    """Files and portions of files attributable to one trash entry."""
    if not _safe_segment(item_id):
        raise ValueError(f"Invalid trash item id: {item_id!r}")
    if kind in ("folder", "paper_folder", "knowledge_relation", "endpoint"):
        return {}
    if kind in ("note", "knowledge_point", "course", "plugin_document"):
        from app.kernel.plugin_documents import trash_files

        files = trash_files(stored, username, clerk_user_id, kind, item_id)
        if kind == "knowledge_point":
            files.update(stored.file(VibeArtifacts(username)._tree_path(item_id, "point")))
            key = _explanation_key(clerk_user_id, item_id)
            if key:
                files.update(stored.file(PointExplanations(username).path(key)))
        if kind == "note":
            files.update(stored.tree(resolve_user_task_folder(username, item_id)))
            if TASK_ID.fullmatch(item_id):
                artifacts = VibeArtifacts(username)
                files.update(stored.file(artifacts._path("explanations", item_id, TASK_ID)))
                files.update(stored.file(artifacts._path("retells", item_id, TASK_ID)))
                files.update(stored.file(artifacts._tree_path(item_id, "note")))
            files.update(_attachment_files(stored, clerk_user_id, username, kind, item_id))
        return files
    if kind == "cheatsheet":
        from app.cheatsheet.artifacts import SheetArtifacts

        sheets = SheetArtifacts(username)
        return stored.file(sheets._path(item_id, "md")) | stored.file(sheets._path(item_id, "json"))
    if kind == "explanation":
        return stored.file(
            VibeArtifacts(username)._path("deleted_explanations", item_id, DELETED_EXPLANATION_ID)
        )
    if kind == "material":
        from app.notes.source_materials import _trash_item_dir

        return stored.tree(_trash_item_dir(username, item_id))
    if kind == "knowledge_merge":
        from app.learning.knowledge_backend import get_change_store, get_knowledge_store

        source = get_change_store().merge_source(clerk_user_id, item_id)
        if source is None:
            return {}
        source_id, key, _ = source
        keys = get_knowledge_store().list_explanation_keys(clerk_user_id)
        files = {}
        if source_id not in keys:
            files.update(stored.file(VibeArtifacts(username)._tree_path(source_id, "point")))
        if key and key not in keys.values():
            files.update(stored.file(PointExplanations(username).path(key)))
        return files
    if kind == "paper":
        from app.paper_reader.trash_service import paper_trash_files

        files = paper_trash_files(stored, username, item_id)
        files.update(_attachment_files(stored, clerk_user_id, username, kind, item_id))
        return files
    if kind == "conversation":
        return _attachment_files(stored, clerk_user_id, username, kind, item_id)
    if kind == "translation":
        from app.paper_reader.translation_layers import parse_trash_item_id
        from app.paper_reader.translation_service import get_translation_store_path, trashed_translation_bytes

        task_id, _ = parse_trash_item_id(item_id)
        key = next(iter(stored.file(get_translation_store_path(username, task_id))), None)
        if key is None:
            return {}
        return {f"{key}#translation:{item_id}": trashed_translation_bytes(clerk_user_id, username, item_id)}
    if kind == "study_branch":
        return _study_branch_files(stored, username, clerk_user_id, item_id)
    raise ValueError(f"Unknown trash kind: {kind}")


def purge_one(clerk_user_id: str, username: str | None, kind: Kind, item_id: str) -> bool:
    """Permanently delete one trashed item of the given kind for quota cleanup."""
    return _purge(PurgeTarget(clerk_user_id, kind, item_id), username)


register_builtin_trash_purges()


def purge_expired(clerk_user_id: str | None = None, *, deadline: float | None = None) -> PurgeOutcome:
    """Hard-delete every trashed item older than the retention window; report purged and failed counts.

    `clerk_user_id` limits the run to one user. A failing item is logged and left in the trash for
    the next run, so one broken item never blocks the rest. `deadline` is a `time.monotonic()`
    value: the run finishes the item it is on and stops before the next one once it passes, so a
    runtime with a time limit leaves the rest for its next run.
    """
    purged = 0
    failed = 0
    for target in get_trash_store().purge_candidates(clerk_user_id):
        if deadline is not None and time.monotonic() >= deadline:
            logger.warning(
                f"Trash purge stopped at its time budget after {purged} purged, {failed} failed;"
                " the rest waits for the next run",
                extra={
                    "event_domain": "trash",
                    "event_action": "purge",
                    "event_outcome": "time_budget",
                    "fields": {"purged": purged, "failed": failed},
                },
            )
            break
        try:
            if _purge(target):
                purged += 1
        except Exception:
            failed += 1
            logger.exception(
                "Trash purge failed for an item; it stays in the trash",
                extra={
                    "event_domain": "trash",
                    "event_action": "purge",
                    "event_outcome": "failure",
                    "fields": {"kind": target.kind, "item_id": target.id},
                },
            )
    if clerk_user_id is None and (deadline is None or time.monotonic() < deadline):
        try:
            turn_store.cleanup()
            purge_session_tokens()
            # Celery and Lambda run retention without loading API routers.
            from app.agent_sessions.kinds import register_kind
            from app.agent_sessions.runtime import settle_expired
            from app.chat.turns import ChatTurnKind

            register_kind(ChatTurnKind())
            for turn in turn_store.expired():
                settle_expired(turn)
        except Exception:
            logger.exception(
                "Agent turn cleanup failed",
                extra={"event_domain": "chat", "event_action": "turn_cleanup", "event_outcome": "failure"},
            )
    return PurgeOutcome(purged=purged, failed=failed)


def owner_username(clerk_user_id: str) -> str | None:
    """The storage owner key (username) of an account, for purging files without a request."""
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        from app.auth import runtime as auth_runtime

        account = auth_runtime.get_account_store().get(settings.CLERK_ISSUER, clerk_user_id)
        return account.storage_owner_key if account else None
    from sqlmodel import Session

    from app.core.db import engine
    from app.notes.share_helpers import get_note_owner_username

    with Session(engine) as session:
        return get_note_owner_username(session, clerk_user_id)


# --- Listing ----------------------------------------------------------------------------


def list_trash(current_user: CurrentUser) -> list[TrashEntry]:
    """The user's trash, newest deletion first. Notes are named after their note file."""
    items = get_trash_store().list_items(current_user.clerk_user_id)
    paper_ids = paper_document_ids(current_user.username) if any(item.kind == "note" for item in items) else set()
    items = [item for item in items if item.kind != "note" or item.id not in paper_ids]
    note_names = _note_names(current_user.username, paper_ids) if any(item.kind == "note" for item in items) else {}
    now = datetime.now(UTC)
    entries = []
    for item in items:
        deleted_at = now - timedelta(seconds=item.age_seconds)
        entries.append(
            TrashEntry(
                kind=item.kind,
                id=item.id,
                name=item.name or note_names.get(item.id) or item.id,
                deleted_at=deleted_at,
                expires_at=deleted_at + timedelta(days=RETENTION_DAYS),
                days_left=-(-(RETENTION_DAYS * 86400 - item.age_seconds) // 86400),
            )
        )
    return entries


def _note_names(username: str, paper_ids: set[str] | None = None) -> dict[str, str]:
    from app.document_parsing.unfinished_folders import task_folder_inventory

    try:
        inventory = task_folder_inventory(username)
    except Exception:
        logger.warning("Could not read note titles for the trash list", exc_info=True)
        return {}
    owned_paper_ids = paper_document_ids(username) if paper_ids is None else paper_ids
    names: dict[str, str] = {}
    for task_id, files in inventory.items():
        if task_id in owned_paper_ids:
            continue
        roots = sorted(name for name in files if "/" not in name and _is_note_file(name))
        if roots:
            preferred = next((name for name in roots if name.lower().endswith(".md")), roots[0])
            names[task_id] = preferred.rsplit(".", 1)[0]
    return names


# --- Hiding trashed items everywhere else -----------------------------------------------


def visible_notes(current_user: CurrentUser, notes: list[NoteItem]) -> list[NoteItem]:
    """Drop trashed notes; notes in a trashed folder or course show as unfiled / uncategorized."""
    snapshot = get_trash_store().snapshot(current_user.clerk_user_id)
    return _apply_snapshot(notes, snapshot)


def visible_folders(current_user: CurrentUser, folders: list[Any]) -> list[Any]:
    """Folders of a trashed course show as uncategorized (anything with a `course_id` attribute)."""
    snapshot = get_trash_store().snapshot(current_user.clerk_user_id)
    for folder in folders:
        if folder.course_id in snapshot.course_ids:
            folder.course_id = None
    return folders


def _apply_snapshot(notes: list[NoteItem], snapshot: TrashSnapshot) -> list[NoteItem]:
    if snapshot.empty:
        return notes
    visible_ids = snapshot.visible_task_ids(note.task_id for note in notes)
    visible = [note for note in notes if note.task_id in visible_ids]
    for note in visible:
        if note.folder_id in snapshot.folder_ids:
            note.folder_id = None
        if note.course_id in snapshot.course_ids:
            note.course_id = None
    return visible


# --- Route guard --------------------------------------------------------------------------


def ensure_live_note(clerk_user_id: str, task_id: str | None) -> None:
    """404 when `task_id` names one of the user's notes that sits in the trash."""
    if task_id and get_trash_store().is_note_trashed(clerk_user_id, task_id):
        raise HTTPException(status_code=404, detail="Note not found")


def _task_short_id(task: Any) -> str | None:
    value = task.get("short_id") if isinstance(task, dict) else getattr(task, "short_id", None)
    return str(value) if value else None


def _task_type_value(task: Any) -> str | None:
    value = task.get("type") if isinstance(task, dict) else getattr(task, "type", None)
    if value is None:
        return None
    return str(getattr(value, "value", value))


def _task_trashed_ids(task: Any, snapshot: TrashSnapshot) -> frozenset[str]:
    if _task_type_value(task) == TaskType.PAPER_PARSE.value:
        return snapshot.paper_ids
    return snapshot.note_ids


def task_is_trashed(clerk_user_id: str, task: Any) -> bool:
    """Whether a task belongs to a paper or note (its `short_id`) that sits in the trash."""
    short_id = _task_short_id(task)
    if not short_id:
        return False
    snapshot = get_trash_store().snapshot(clerk_user_id)
    return short_id in _task_trashed_ids(task, snapshot)


def ensure_live_task(clerk_user_id: str, task: Any) -> None:
    """404 when a task belongs to a paper or note that sits in the trash."""
    if task_is_trashed(clerk_user_id, task):
        raise HTTPException(status_code=404, detail="Task not found")


def visible_tasks(current_user: CurrentUser, tasks: Iterable[Any]) -> list[Any]:
    """Drop tasks whose paper or note sits in the trash."""
    snapshot = get_trash_store().snapshot(current_user.clerk_user_id)
    return [task for task in tasks if _task_short_id(task) not in _task_trashed_ids(task, snapshot)]


def require_live_note(request: Request, current_user: CurrentUser = Depends(get_current_user)) -> None:
    """Dependency: 404 when the note named in the path is in the trash."""
    for parameter in _NOTE_PATH_PARAMETERS:
        ensure_live_note(current_user.clerk_user_id, request.path_params.get(parameter))


def require_note_owned(request: Request, current_user: CurrentUser = Depends(get_current_user)) -> None:
    """Dependency: 404 when the path names an uploaded paper instead of a note."""
    for parameter in _NOTE_PATH_PARAMETERS:
        task_id = request.path_params.get(parameter)
        if isinstance(task_id, str) and task_id in paper_document_ids(current_user.username):
            raise HTTPException(status_code=404, detail="Note not found")


class LiveNoteRoute(APIRoute):
    """Route class for routers with note paths: `{task_id}` / `{task_folder}` routes skip trashed notes."""

    def __init__(self, path: str, endpoint: Callable[..., Any], *, dependencies: Any = None, **kwargs: Any) -> None:
        if any("{" + parameter + "}" in path or "{" + parameter + ":" in path for parameter in _NOTE_PATH_PARAMETERS):
            dependencies = [*(dependencies or []), Depends(require_live_note)]
        super().__init__(path, endpoint, dependencies=dependencies, **kwargs)


class NoteRoute(LiveNoteRoute):
    """Route class for notes routers: note paths skip trashed notes and reject uploaded papers."""

    def __init__(self, path: str, endpoint: Callable[..., Any], *, dependencies: Any = None, **kwargs: Any) -> None:
        if any("{" + parameter + "}" in path or "{" + parameter + ":" in path for parameter in _NOTE_PATH_PARAMETERS):
            dependencies = [*(dependencies or []), Depends(require_note_owned)]
        super().__init__(path, endpoint, dependencies=dependencies, **kwargs)
