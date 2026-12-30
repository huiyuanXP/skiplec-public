"""The one note save path: lock, artifact version history, write, version bump and search projection.

Every ``note.md`` / ``note.html`` write in the application goes through ``save_note`` (or
``save_note_in_folder`` for generators that only know a task folder). The module owns:

- the per-task in-process lock plus the database ``named_lock("note:{username}:{task_id}")``
  so API workers and background jobs serialize saves on one note;
- the optimistic ``.note_version`` check and bump, advanced before the body so a fresh body
  never sits under an old version;
- compensation of the body and version for any failure before the new ``note.final``
  checkpoint is recorded, and the current body recorded in history before a write or rewind
  replaces it;
- retrying the same content after a lost response or killed process finishes the pending
  checkpoint of that save;
- the keyword search projection update;
- ``note.final`` versions and OpRecord checkpoints, coalescing consecutive edits by one writer,
  and legacy registration on first read;
- one body file per note after a projection;
- legacy ``note_history/`` snapshots are migrated once into artifact checkpoints.
"""

from __future__ import annotations

import hashlib
import os
import threading
from collections import OrderedDict
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from app.core.config import settings
from app.kernel.artifact_legacy import record_note_final
from app.kernel.artifacts import (
    Artifact,
    ArtifactStoreError,
    OpContext,
    best_effort_record,
    current_write_context,
    get_artifact_store,
    workspace_for_task_folder,
    write_context,
)
from app.notes import (
    note_helpers,
    note_rewind,  # noqa: F401  (registers built-in rewind hooks)
)
from app.notes.note_history import (
    Snapshot,
    SnapshotContent,
    file_unchanged_since,
    list_versions,
    migrate_legacy_note_history,
    read_version,
)
from app.notes.note_history import text_at as history_text_at
from app.persistence.locking import active_transaction, named_lock
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler, get_app_dir

logger = get_logger(__name__)

NOTE_LOCK_TIMEOUT_SECONDS = 10

SnapshotSource = Literal["edit", "enrichment", "restore", "rename", "generate", "import", "replace"]
SNAPSHOT_SOURCES: tuple[str, ...] = (
    "edit",
    "enrichment",
    "restore",
    "rename",
    "generate",
    "import",
    "replace",
)

_LEGACY_NOTE_CHECKED: OrderedDict[str, None] = OrderedDict()
_LEGACY_NOTE_CHECKED_LIMIT = 1024
_GENERATED_NOTE_SOURCES = frozenset({"generate", "enrichment"})
_MARKED_NOTE_SOURCES = frozenset({"edit", "restore", "replace"})
_LEGACY_NOTE_CHECKED_LOCK = threading.Lock()
_NOTE_WORKSPACE_OWNERS: OrderedDict[str, tuple[str, str]] = OrderedDict()
_NOTE_WORKSPACE_OWNERS_LIMIT = 1024
_NOTE_WORKSPACE_OWNERS_LOCK = threading.Lock()


def _remember_note_workspace(workspace: str, username: str, task_id: str) -> None:
    with _NOTE_WORKSPACE_OWNERS_LOCK:
        _NOTE_WORKSPACE_OWNERS.pop(workspace, None)
        _NOTE_WORKSPACE_OWNERS[workspace] = (username, task_id)
        while len(_NOTE_WORKSPACE_OWNERS) > _NOTE_WORKSPACE_OWNERS_LIMIT:
            _NOTE_WORKSPACE_OWNERS.popitem(last=False)


def _note_owner_for_workspace(workspace: str) -> tuple[str, str] | None:
    with _NOTE_WORKSPACE_OWNERS_LOCK:
        owner = _NOTE_WORKSPACE_OWNERS.get(workspace)
    if owner is not None:
        return owner
    normalized = workspace.replace("\\", "/").strip("/")
    parts = normalized.split("/")
    if len(parts) == 4 and parts[0] == "users" and parts[2] == "tasks":
        return parts[1], parts[3]
    return None


def _mark_note_artifact_checked(workspace: str) -> None:
    with _LEGACY_NOTE_CHECKED_LOCK:
        _LEGACY_NOTE_CHECKED.pop(workspace, None)
        _LEGACY_NOTE_CHECKED[workspace] = None
        while len(_LEGACY_NOTE_CHECKED) > _LEGACY_NOTE_CHECKED_LIMIT:
            _LEGACY_NOTE_CHECKED.popitem(last=False)


def _note_artifact_checked(workspace: str) -> bool:
    with _LEGACY_NOTE_CHECKED_LOCK:
        if workspace not in _LEGACY_NOTE_CHECKED:
            return False
        _LEGACY_NOTE_CHECKED.move_to_end(workspace)
        return True


class NoteVersionConflict(RuntimeError):
    """The stored note version differs from the version the writer started from."""

    def __init__(self, server_version: int):
        self.server_version = server_version
        super().__init__(f"Version conflict: server version is {server_version}")


class NoteFileChanged(RuntimeError):
    """The current note file name differs from the file the writer started from."""

    def __init__(self, current_file: str):
        self.current_file = current_file
        super().__init__(f"Note file changed to {current_file}")


class NoteWriteError(RuntimeError):
    """The note content could not be stored."""


class SnapshotNotFound(LookupError):
    """No version with that id exists for the note."""


class SnapshotFormatMismatch(ValueError):
    """The version's note format differs from the note being restored."""


@dataclass(frozen=True)
class CurrentNote:
    """The note body with the version a save based on it has to name."""

    file_name: str
    content: str
    version: int


@dataclass(frozen=True)
class SavedNote:
    version: int
    file_name: str
    saved_at: datetime


@dataclass(frozen=True)
class RestoredSnapshot:
    version: int
    content: str
    saved_at: datetime


def _utc(now: datetime | None) -> datetime:
    current = now or datetime.now(UTC)
    if current.tzinfo is None:
        return current.replace(tzinfo=UTC)
    return current.astimezone(UTC)


def _validate_task_id(task_id: str) -> None:
    if (
        not task_id
        or task_id in {".", ".."}
        or ".." in task_id
        or "/" in task_id
        or "\\" in task_id
        or "\x00" in task_id
    ):
        raise ValueError("Invalid task ID")


def _validate_file_name(file_name: str) -> None:
    if (
        not file_name
        or file_name in {".", ".."}
        or file_name.startswith(".")
        or "/" in file_name
        or "\\" in file_name
        or ".." in file_name
        or "\x00" in file_name
    ):
        raise ValueError("Invalid note file name")


def _note_content_type(file_name: str) -> str:
    if file_name.lower().endswith(".html"):
        return "text/html; charset=utf-8"
    return "text/markdown; charset=utf-8"


def _is_missing_object_error(exc: Exception) -> bool:
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        code = (response.get("Error") or {}).get("Code", "")
        if code in {"NoSuchKey", "NotFound", "404"}:
            return True
    return getattr(exc, "status_code", None) == 404


def _list_note_file_candidates(username: str, task_id: str) -> list[tuple[float, str]]:
    candidates: list[tuple[float, str]] = []
    if note_helpers._use_object_storage():
        s3 = note_helpers.S3Service()
        prefix = f"{note_helpers._get_s3_key_for_task_file(username, task_id)}/"
        for obj in s3.list_files_strict(prefix=prefix):
            key = obj.get("name") or ""
            if not key.startswith(prefix):
                continue
            file_name = key[len(prefix) :]
            if "/" in file_name or file_name.startswith("."):
                continue
            if note_helpers._is_auxiliary_note_file(file_name):
                continue
            if not file_name.lower().endswith((".md", ".html")):
                continue
            modified = obj.get("last_modified")
            modified_at = modified.timestamp() if isinstance(modified, datetime) else 0.0
            candidates.append((modified_at, file_name))
        return candidates
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    try:
        names = os.listdir(task_folder)
    except FileNotFoundError:
        return candidates
    for file_name in names:
        if file_name.startswith(".") or note_helpers._is_auxiliary_note_file(file_name):
            continue
        if not file_name.lower().endswith((".md", ".html")):
            continue
        try:
            modified_at = os.path.getmtime(os.path.join(task_folder, file_name))
        except OSError:
            modified_at = 0.0
        candidates.append((modified_at, file_name))
    return candidates


def _find_current_note_file(username: str, task_id: str) -> str:
    candidates = _list_note_file_candidates(username, task_id)
    markdown = [item for item in candidates if item[1].lower().endswith(".md")]
    if markdown:
        return max(markdown)[1]
    html = [item for item in candidates if item[1].lower().endswith(".html")]
    if html:
        return max(html)[1]
    return "note.md"


def _edit_coalesce_window_seconds() -> int:
    return max(0, int(settings.NOTE_EDIT_COALESCE_SECONDS))


@contextmanager
def note_lock(username: str, task_id: str) -> Iterator[None]:
    """Serialize saves and changes that depend on a stable note body."""
    with note_helpers._get_task_lock(username, task_id), named_lock(
        f"note:{username}:{task_id}", timeout=NOTE_LOCK_TIMEOUT_SECONDS
    ):
        yield


@contextmanager
def projection_lock(workspace: str):
    """Serialize note projection with save_note and legacy migrations.

    The active body enters version history first so a rewind or undo cannot replace text
    that was never registered.
    """
    owner = _note_owner_for_workspace(workspace)
    if owner is None:
        with note_helpers._get_task_lock("__rewind__", workspace), named_lock(f"rewind:{workspace}"):
            yield
        return
    username, task_id = owner
    with note_lock(username, task_id):
        _preserve_current_note_text(username, task_id)
        yield


def _acceptance_for_generated_note(
    task_folder: str, content: str, *, language: str | None
) -> dict[str, Any] | None:
    """Validate generated Markdown without holding the note lock."""
    try:
        import app.validator_catalog  # noqa: F401  register validators in every process
        from app.kernel.validation import Candidate, ValidationOptions, acceptance, validation_context
    except Exception:
        logger.warning("Could not load note validators for %s", task_folder, exc_info=True)
        return None
    try:
        workspace = workspace_for_task_folder(task_folder)
        context = validation_context(workspace, ValidationOptions(language=language))
        return acceptance(Candidate("note.final", "note", content, {}, context))
    except Exception:
        logger.warning("Could not validate generated note for %s", task_folder, exc_info=True)
        return None


def _existing_head_acceptance(task_folder: str, content: str) -> dict[str, Any] | None:
    """Reuse the acceptance report when the current head already holds the same content."""
    try:
        store = get_artifact_store()
        head = store.head(workspace_for_task_folder(task_folder), "note.final", "note")
    except Exception:
        logger.warning("Could not read the current note head for %s", task_folder, exc_info=True)
        return None
    if head is None:
        return None
    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
    if (head.content_ref or {}).get("sha256") != digest:
        return None
    report = head.validation_report if isinstance(head.validation_report, dict) else {}
    value = report.get("acceptance")
    return value if isinstance(value, dict) else None


def _generated_note_acceptance(
    task_folder: str,
    content: str,
    *,
    source: str,
    target_file: str | None,
    language: str | None,
    reuse_existing: bool = False,
) -> dict[str, Any] | None:
    if source not in _GENERATED_NOTE_SOURCES:
        return None
    if target_file is not None and not target_file.lower().endswith(".md"):
        return None
    if reuse_existing:
        existing = _existing_head_acceptance(task_folder, content)
        if existing is not None:
            return existing
    return _acceptance_for_generated_note(task_folder, content, language=language)


def _record_note_final_artifact(
    username: str,
    task_id: str,
    content: str,
    file_name: str,
    source: str,
    *,
    when: datetime | None = None,
    input_lineage: dict[str, Any] | list[Any] | None = None,
    acceptance: dict[str, Any] | None = None,
    coalesce: bool = True,
    version: int | None = None,
) -> Artifact:
    """Record a save as a new ``note.final`` version; a failed write fails the save."""
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    workspace = workspace_for_task_folder(task_folder)
    _remember_note_workspace(workspace, username, task_id)
    store = get_artifact_store()
    context = current_write_context()
    writer_type = context.writer_type if context else "user"
    writer_id = context.writer_id if context else username
    if version is not None:
        # A retried save whose earlier checkpoint commit lost its receipt already owns this
        # version as head; keep that checkpoint instead of recording an identical one.
        head = store.head(workspace, "note.final", "note")
        if (
            head is not None
            and head.version == version
            and (head.validation_report or {}).get("file_name") == file_name
            and (head.content_ref or {}).get("sha256") == hashlib.sha256(content.encode("utf-8")).hexdigest()
        ):
            _mark_note_artifact_checked(workspace)
            return head
    if source == "edit" and coalesce:
        window = _edit_coalesce_window_seconds()
        head = store.head(workspace, "note.final", "note")
        if head is not None and head.producer == "user:edit" and window > 0:
            elapsed = _utc(when) - _utc(head.created_at)
            if timedelta(0) <= elapsed < timedelta(seconds=window):
                writer = store.latest_artifact_writer(workspace, head.id)
                if writer == (writer_type, writer_id):
                    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
                    if (head.content_ref or {}).get("sha256") == digest:
                        return head
                    try:
                        updated = store.amend_text(
                            workspace,
                            head,
                            content,
                            media_type=_note_content_type(file_name),
                            validation_report={"file_name": file_name},
                            expected_writer_id=writer_id,
                        )
                    except ArtifactStoreError:
                        logger.warning(
                            "Note head changed before coalescing edit for %s/%s; recording a new version",
                            username,
                            task_id,
                            exc_info=True,
                        )
                    else:
                        _mark_note_artifact_checked(workspace)
                        return updated
    try:
        artifact = record_note_final(
            task_folder,
            content,
            file_name=file_name,
            producer=f"user:{source}",
            input_lineage=input_lineage,
            force_new=True,
            created_at=when,
            writer_type=writer_type,
            writer_id=writer_id,
            run_id=context.run_id if context else None,
            acceptance=acceptance,
        )
    except Exception as exc:
        logger.error(
            "Could not record note.final artifact for %s/%s",
            username,
            task_id,
            exc_info=True,
        )
        raise NoteWriteError(f"Could not record checkpoint for {file_name}") from exc
    _mark_note_artifact_checked(workspace)
    return artifact


def _baseline_context() -> OpContext | None:
    """Give existing text and history their own group so undo restores the pre-save body."""
    current = current_write_context()
    if current is None:
        return None
    return OpContext(current.writer_type, current.writer_id, current.run_id)


def register_legacy_note_final(username: str, task_id: str, file_name: str, content: str) -> None:
    """Migrate legacy snapshots and register a legacy note body once per process."""
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    workspace = workspace_for_task_folder(task_folder)
    if _note_artifact_checked(workspace):
        return

    def register() -> object | None:
        migrate_legacy_note_history(task_folder)
        if get_artifact_store().head(workspace, "note.final", "note") is not None:
            return True
        return record_note_final(
            task_folder,
            content,
            file_name=file_name,
            producer="legacy",
            force_new=False,
        )

    with write_context(_baseline_context()):
        result = best_effort_record(
            "note.final", register, username=username, task_id=task_id, file_name=file_name
        )
    if result is not None:
        _mark_note_artifact_checked(workspace)


def _preserve_source_file(username: str, task_id: str, name: str, content: str, source: str) -> None:
    """Keep the exact basename even when identical bodies share a snapshot or its name is shortened."""
    folder = note_helpers.resolve_user_task_folder(username, task_id)
    workspace = workspace_for_task_folder(folder)
    head = get_artifact_store().head(workspace, "note.final", "note")
    if (
        head is not None
        and (head.validation_report or {}).get("file_name") == name
        and (head.content_ref or {}).get("sha256") == hashlib.sha256(content.encode()).hexdigest()
    ):
        return
    # This checkpoint must commit before replacing the file. The read cache only
    # establishes that the workspace has had a head at some point.
    record_note_final(folder, content, file_name=name, producer=f"user:{source}", force_new=True)
    _mark_note_artifact_checked(workspace)


def _recorded_note_texts(workspace: str) -> set[tuple[Any, Any]]:
    """The ``(file_name, sha256)`` pairs held by the note's version history."""
    return {
        ((version.validation_report or {}).get("file_name"), (version.content_ref or {}).get("sha256"))
        for version in get_artifact_store().history(workspace, "note.final", "note")
    }


def _note_text_in_history(workspace: str, file_name: str, content: str) -> bool:
    return (file_name, hashlib.sha256(content.encode("utf-8")).hexdigest()) in _recorded_note_texts(workspace)


def _before_replace_draft_to_record(
    workspace: str,
    file_name: str,
    *,
    source: SnapshotSource,
    before_replace_content: str | None,
    kept_bodies: tuple[str | None, ...],
) -> str | None:
    """The pre-replace draft whose only copy is in the request, or None when history keeps it.

    A replace or generate save carries the user's unsaved draft; it never became a current body,
    so it only belongs in version history.
    """
    if source not in {"replace", "generate"} or not before_replace_content:
        return None
    if before_replace_content in kept_bodies:
        return None
    if _note_text_in_history(workspace, file_name, before_replace_content):
        return None
    return before_replace_content


def _ensure_note_text_recorded(
    username: str,
    task_id: str,
    file_name: str,
    content: str | None,
) -> bool:
    """Record the active body when the head differs from it; return whether edits may coalesce."""
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    workspace = workspace_for_task_folder(task_folder)
    head = get_artifact_store().head(workspace, "note.final", "note")
    if head is None:
        if content is not None:
            register_legacy_note_final(username, task_id, file_name, content)
        return True
    if content is None:
        return False
    if (head.content_ref or {}).get("sha256") == hashlib.sha256(content.encode("utf-8")).hexdigest():
        return True
    if not _note_text_in_history(workspace, file_name, content):
        record_note_final(
            task_folder,
            content,
            file_name=file_name,
            producer="user:edit",
            force_new=True,
        )
        _mark_note_artifact_checked(workspace)
    return False


def _preserve_current_note_text(username: str, task_id: str) -> None:
    """Keep the active note body in version history before a projection replaces it."""
    workspace = workspace_for_task_folder(note_helpers.resolve_user_task_folder(username, task_id))
    if get_artifact_store().head(workspace, "note.final", "note") is None:
        return
    file_name = _find_current_note_file(username, task_id)
    content = _read_note_content(username, task_id, file_name)
    if content is None:
        return
    _ensure_note_text_recorded(username, task_id, file_name, content)


def _replaced_note_files(username: str, task_id: str, kept: set[str]) -> list[str]:
    """Other files of ``kept``'s format whose exact name and text the version history holds.

    A replacement whose old-file deletion failed leaves such a file behind. The note is
    one file, and this one stays restorable from its version.
    """
    extensions = {os.path.splitext(name)[1].lower() for name in kept}
    others = [
        name
        for _, name in _list_note_file_candidates(username, task_id)
        if name not in kept and os.path.splitext(name)[1].lower() in extensions
    ]
    if not others:
        return []
    workspace = workspace_for_task_folder(note_helpers.resolve_user_task_folder(username, task_id))
    recorded = _recorded_note_texts(workspace)
    replaced = []
    for name in others:
        content = _read_note_content(username, task_id, name)
        if content is not None and (name, hashlib.sha256(content.encode("utf-8")).hexdigest()) in recorded:
            replaced.append(name)
    return replaced


def _read_note_content(username: str, task_id: str, file_name: str) -> str | None:
    if not note_helpers._use_object_storage():
        content = note_helpers._read_file_content(username, task_id, file_name)
    else:
        s3 = note_helpers.S3Service()
        key = note_helpers._get_s3_key_for_task_file(username, task_id, file_name)
        try:
            obj = s3.s3_client.get_object(Bucket=s3.bucket_name, Key=key)
        except Exception as exc:
            if _is_missing_object_error(exc):
                return None
            raise
        content = obj["Body"].read().decode("utf-8", errors="replace")
    if content is not None:
        register_legacy_note_final(username, task_id, file_name, content)
    return content


def read_current_note(username: str, task_id: str) -> CurrentNote | None:
    """Read file name, body and version of one save, or None when the note has no body.

    Every caller that later submits an edit reads through here: one lock covers all three, so
    the version never belongs to a newer body than the one returned. Storage failures and
    ``NamedLockTimeout`` propagate; both are safe to retry.
    """
    _validate_task_id(task_id)
    with note_lock(username, task_id):
        file_name = _find_current_note_file(username, task_id)
        content = _read_note_content(username, task_id, file_name)
        if content is None:
            return None
        version = note_helpers._get_note_version(username, task_id, strict=True)
    return CurrentNote(file_name=file_name, content=content, version=version)


def current_note_version(username: str, task_id: str) -> int:
    """The version a generation starts from; 0 while the folder has no saved note."""
    _validate_task_id(task_id)
    with note_lock(username, task_id):
        return note_helpers._get_note_version(username, task_id, strict=True)


def note_body_already_saved(
    username: str,
    task_id: str,
    content: str,
    *,
    resume_from_version: int | None,
    file_name: str,
    current_version: int | None = None,
) -> bool:
    """Whether ``file_name`` already holds ``content`` as the version after ``resume_from_version``."""
    if resume_from_version is None:
        return False
    version = (
        note_helpers._get_note_version(username, task_id, strict=True)
        if current_version is None
        else current_version
    )
    return (
        version == resume_from_version + 1
        and _read_note_content(username, task_id, file_name) == content
    )


def list_snapshots(username: str, task_id: str, *, limit: int = 50, offset: int = 0) -> list[Snapshot]:
    """A page of non-head note.final versions of the current note format, newest first."""
    _validate_task_id(task_id)
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    current_file = _find_current_note_file(username, task_id)
    return list_versions(task_folder, current_file=current_file, limit=limit, offset=offset)


def read_snapshot(username: str, task_id: str, snapshot_id: str) -> SnapshotContent | None:
    _validate_task_id(task_id)
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    return read_version(task_folder, snapshot_id)


def text_at(username: str, task_id: str, when: datetime) -> str | None:
    """Return the note body known to have been current at ``when``, or None if uncertain."""
    _validate_task_id(task_id)
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    try:
        current_file = _find_current_note_file(username, task_id)
    except Exception as exc:
        raise StorageReadError(f"Could not list the notes of {task_id}; try again later") from exc
    path = os.path.join(task_folder, current_file)
    if file_unchanged_since(path, _utc(when)):
        raw = UniversalFileHandler.read_bytes(path, strict=True)
        return raw.decode("utf-8") if raw is not None else None
    return history_text_at(task_folder, current_file=current_file, when=when)


def task_exists(username: str, task_id: str) -> bool:
    _validate_task_id(task_id)
    if note_helpers._use_object_storage():
        return bool(_list_note_file_candidates(username, task_id))
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    return os.path.isdir(task_folder)


def _ensure_note_storage_folder(username: str, task_id: str) -> None:
    """Create the local task folder before the version file is the first write into it."""
    if not note_helpers._use_object_storage():
        os.makedirs(note_helpers.resolve_user_task_folder(username, task_id), exist_ok=True)


def _write_note_content(username: str, task_id: str, file_name: str, content: str) -> None:
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    note_path = os.path.join(task_folder, file_name)
    try:
        written = UniversalFileHandler.write_file(
            note_path,
            content,
            require_s3_sync=note_helpers._use_object_storage(),
            sync_search_index=False,
            content_type=_note_content_type(file_name),
        )
    except Exception as exc:
        raise NoteWriteError(f"Could not write {file_name}") from exc
    if not written:
        raise NoteWriteError(f"Could not write {file_name}")


def _finish_resumed_save(
    username: str,
    task_id: str,
    content: str,
    *,
    version: int,
    source: SnapshotSource,
    file_name: str,
    now: datetime | None,
    remove_file_names: tuple[str, ...],
    input_lineage: dict[str, Any] | list[Any] | None,
    before_replace_content: str | None = None,
    acceptance: dict[str, Any] | None = None,
) -> SavedNote:
    """Finish the checkpoint, cleanup and search work of a save whose note file is already written."""
    from app.notes.search_index import begin_update, delete_file, sync_projection, upsert_note

    stale_files = [stale for stale in remove_file_names if stale and stale != file_name]
    for stale in stale_files:
        _validate_file_name(stale)
    task_folder = note_helpers.resolve_user_task_folder(username, task_id)
    workspace = workspace_for_task_folder(task_folder)
    sync_projection(begin_update, username, task_id, file_name, independent=True)
    try:
        head = get_artifact_store().head(workspace, "note.final", "note")
        recorded_file = (head.validation_report or {}).get("file_name") if head is not None else None
        recorded_sha = (head.content_ref or {}).get("sha256") if head is not None else None
        digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
        existing = head.validation_report.get("acceptance") if head is not None and isinstance(head.validation_report, dict) else None
        if recorded_sha == digest and isinstance(existing, dict):
            acceptance = existing
        if recorded_file == file_name and recorded_sha == digest:
            _mark_note_artifact_checked(workspace)
        else:
            _record_note_final_artifact(
                username,
                task_id,
                content,
                file_name,
                source,
                when=now,
                input_lineage=input_lineage,
                acceptance=acceptance,
            )
        draft = _before_replace_draft_to_record(
            workspace,
            file_name,
            source=source,
            before_replace_content=before_replace_content,
            kept_bodies=(content,),
        )
        if draft is not None:
            context = current_write_context()
            record_note_final(
                task_folder,
                draft,
                file_name=file_name,
                producer="user:replace",
                force_new=True,
                created_at=now,
                writer_type=context.writer_type if context else "user",
                writer_id=context.writer_id if context else username,
                run_id=context.run_id if context else None,
                status="superseded",
            )
        for stale_file in stale_files:
            note_helpers._delete_note_file(username, task_id, stale_file, strict=True, update_search=False)
    except Exception:
        sync_projection(begin_update, username, task_id, file_name, independent=True)
        raise
    sync_projection(upsert_note, username, task_id, file_name, content)
    for stale_file in stale_files:
        sync_projection(delete_file, username, task_id, stale_file)
    return SavedNote(version=version, file_name=file_name, saved_at=_utc(now))


def _save_locked(
    username: str,
    task_id: str,
    content: str,
    *,
    source: SnapshotSource,
    expected_version: int | None,
    file_name: str | None,
    expected_file_name: str | None,
    now: datetime | None,
    remove_file_names: tuple[str, ...],
    before_replace_content: str | None = None,
    in_flight_sha256: str | None = None,
    input_lineage: dict[str, Any] | list[Any] | None = None,
    resume_from_version: int | None = None,
    before_replace: Callable[[], None] | None = None,
    acceptance: dict[str, Any] | None = None,
    finish_lost_save: bool = True,
) -> SavedNote:
    current_version = note_helpers._get_note_version(username, task_id, strict=True)
    if expected_version is not None and expected_version != current_version:
        current_file = _find_current_note_file(username, task_id)
        target_file = file_name or current_file
        _validate_file_name(target_file)
        if (
            finish_lost_save
            and current_version == expected_version + 1
            and target_file == current_file
            and _read_note_content(username, task_id, target_file) == content
        ):
            return _finish_resumed_save(
                username,
                task_id,
                content,
                version=current_version,
                source=source,
                file_name=target_file,
                now=now,
                remove_file_names=remove_file_names,
                input_lineage=input_lineage,
                before_replace_content=before_replace_content,
                acceptance=acceptance,
            )
        accepted = False
        if in_flight_sha256 is not None and current_version == expected_version + 1:
            current_content = _read_note_content(username, task_id, current_file)
            accepted = (
                current_content is not None
                and hashlib.sha256(current_content.encode("utf-8")).hexdigest() == in_flight_sha256
            )
        if not accepted:
            raise NoteVersionConflict(current_version)

    current_file = _find_current_note_file(username, task_id)
    if expected_file_name is not None and current_file != expected_file_name:
        raise NoteFileChanged(current_file)

    if source == "rename":
        # A rename keeps the body under the heading, so the head's failed report still applies.
        workspace = workspace_for_task_folder(note_helpers.resolve_user_task_folder(username, task_id))
        head = get_artifact_store().head(workspace, "note.final", "note")
        acceptance = head.failed_acceptance if head is not None else None

    target_file = file_name or current_file
    _validate_file_name(target_file)

    if note_body_already_saved(
        username,
        task_id,
        content,
        resume_from_version=resume_from_version,
        file_name=target_file,
        current_version=current_version,
    ):
        return _finish_resumed_save(
            username,
            task_id,
            content,
            version=current_version,
            source=source,
            file_name=target_file,
            now=now,
            remove_file_names=remove_file_names,
            input_lineage=input_lineage,
            before_replace_content=before_replace_content,
            acceptance=acceptance,
        )

    if resume_from_version is not None and current_version != resume_from_version:
        raise NoteVersionConflict(current_version)

    previous_file = current_file
    previous_content = _read_note_content(username, task_id, previous_file)
    overwritten_target: str | None = None
    if target_file != previous_file:
        target_content = _read_note_content(username, task_id, target_file)
        if previous_content is None:
            previous_file = target_file
            previous_content = target_content
        else:
            overwritten_target = target_content

    stale_files = [stale for stale in remove_file_names if stale and stale != target_file]
    for stale in stale_files:
        _validate_file_name(stale)
        old = previous_content if stale == previous_file else _read_note_content(username, task_id, stale)
        if old is None:
            raise NoteWriteError(f"Could not preserve {stale} before replacement")
        _preserve_source_file(username, task_id, stale, old, source)
    if source == "rename":
        # Retrying a rename also finishes the deletion an earlier attempt left undone.
        stale_files += _replaced_note_files(username, task_id, {target_file, *stale_files})

    from app.notes.search_index import begin_update, delete_file, sync_projection, upsert_note

    # Commit repair intent before the note file changes so a rollback or process death still
    # leaves the row dirty for the next search backfill.
    sync_projection(begin_update, username, task_id, target_file, independent=True)
    original_target = previous_content if target_file == previous_file else overwritten_target
    if before_replace is not None:
        before_replace()
    new_version = current_version + 1
    committed = False
    version_started = False
    try:
        allow_merge = _ensure_note_text_recorded(username, task_id, previous_file, previous_content)
        _ensure_note_storage_folder(username, task_id)
        version_started = True
        note_helpers._set_note_version(username, task_id, new_version)
        _write_note_content(username, task_id, target_file, content)
        if (
            overwritten_target is not None
            and overwritten_target != content
            and overwritten_target != previous_content
        ):
            _record_note_final_artifact(
                username,
                task_id,
                overwritten_target,
                target_file,
                source,
                when=now,
                coalesce=allow_merge,
            )
        draft = _before_replace_draft_to_record(
            workspace_for_task_folder(note_helpers.resolve_user_task_folder(username, task_id)),
            target_file,
            source=source,
            before_replace_content=before_replace_content,
            kept_bodies=(content, previous_content),
        )
        if draft is not None:
            _record_note_final_artifact(
                username,
                task_id,
                draft,
                target_file,
                "replace",
                when=now,
                coalesce=allow_merge,
            )
        _record_note_final_artifact(
            username,
            task_id,
            content,
            target_file,
            source,
            when=now,
            input_lineage=input_lineage,
            acceptance=acceptance,
            coalesce=allow_merge,
            version=new_version,
        )
        committed = True
        # Stale files go last: the new text already has its version and record, so a
        # failed deletion propagates and leaves a head that stale writers cannot overwrite.
        for stale_file in stale_files:
            note_helpers._delete_note_file(username, task_id, stale_file, strict=True, update_search=False)
    except Exception:
        if version_started and not committed:
            restored = False
            try:
                if original_target is not None:
                    _write_note_content(username, task_id, target_file, original_target)
                else:
                    note_helpers._delete_note_file(username, task_id, target_file, update_search=False)
                restored = True
            except Exception:
                logger.error("Could not restore note content for %s/%s", username, task_id, exc_info=True)
            if restored:
                try:
                    note_helpers._set_note_version(username, task_id, current_version)
                except Exception:
                    logger.error("Could not restore note version for %s/%s", username, task_id, exc_info=True)
        sync_projection(begin_update, username, task_id, target_file, independent=True)
        raise

    sync_projection(upsert_note, username, task_id, target_file, content)
    for stale_file in stale_files:
        sync_projection(delete_file, username, task_id, stale_file)
    return SavedNote(version=new_version, file_name=target_file, saved_at=_utc(now))


def apply_rewind_head_for_workspace(workspace: str, artifact: Artifact) -> None:
    """Resolve the note owner from the workspace and project the new head."""
    owner = _note_owner_for_workspace(workspace)
    if owner is None:
        return
    apply_rewind_head(owner[0], owner[1], artifact)


def apply_rewind_head(username: str, task_id: str, artifact: Artifact) -> None:
    """Project the current ``note.final`` head into file, version and search projection when they differ."""
    workspace = workspace_for_task_folder(note_helpers.resolve_user_task_folder(username, task_id))
    store = get_artifact_store()
    with note_lock(username, task_id):
        head = store.head(workspace, "note.final", "note")
        if head is None:
            return
        content = store.read_text(head)
        if content is None:
            raise NoteWriteError("Could not read rewound note artifact")
        report = head.validation_report if isinstance(head.validation_report, dict) else {}
        recorded_file = report.get("file_name")
        current_file = _find_current_note_file(username, task_id)
        target_file = current_file
        if (
            isinstance(recorded_file, str)
            and recorded_file
            and os.path.splitext(recorded_file)[1].lower() == os.path.splitext(current_file)[1].lower()
        ):
            _validate_file_name(recorded_file)
            target_file = recorded_file
        target_content = _read_note_content(username, task_id, target_file)
        stale_files = _replaced_note_files(username, task_id, {target_file})
        for stale in stale_files:
            _validate_file_name(stale)
        if target_content == content and target_file == current_file and not stale_files:
            return
        current_version = note_helpers._get_note_version(username, task_id, strict=True)
        new_version = current_version + 1
        from app.notes.search_index import begin_update, delete_file, sync_projection, upsert_note

        sync_projection(begin_update, username, task_id, target_file, independent=True)
        committed = False
        version_started = False
        try:
            _ensure_note_storage_folder(username, task_id)
            version_started = True
            note_helpers._set_note_version(username, task_id, new_version)
            _write_note_content(username, task_id, target_file, content)
            committed = True
            for stale in stale_files:
                note_helpers._delete_note_file(username, task_id, stale, strict=True, update_search=False)
        except Exception:
            if version_started and not committed:
                restored = False
                try:
                    if target_content is not None:
                        _write_note_content(username, task_id, target_file, target_content)
                    else:
                        note_helpers._delete_note_file(username, task_id, target_file, update_search=False)
                    restored = True
                except Exception:
                    logger.error("Could not restore note content for %s/%s", username, task_id, exc_info=True)
                if restored:
                    try:
                        note_helpers._set_note_version(username, task_id, current_version)
                    except Exception:
                        logger.error("Could not restore note version for %s/%s", username, task_id, exc_info=True)
            sync_projection(begin_update, username, task_id, target_file, independent=True)
            raise
        sync_projection(upsert_note, username, task_id, target_file, content)
        for stale in stale_files:
            sync_projection(delete_file, username, task_id, stale)


def _trigger_knowledge_scan(username: str, task_id: str, file_name: str, source: SnapshotSource) -> None:
    """Edits only mark the note so a paused editor or the next open starts one merged scan."""
    if source not in _GENERATED_NOTE_SOURCES and source not in _MARKED_NOTE_SOURCES:
        return
    if not file_name.lower().endswith(".md"):
        return
    try:
        from app.auth.dependencies import CurrentUser, account_role
        from app.document_parsing.helpers import get_user_id_by_username
        from app.learning.suggestion_tasks import ensure_scan, request_scan

        if source in _MARKED_NOTE_SOURCES:
            from app.persistence.outage import settle

            def mark() -> None:
                user_id = get_user_id_by_username(username)
                if not user_id:
                    return
                ensure_scan(user_id, task_id)

            try:
                settle(mark, "mark edited note for suggestions")
            except Exception:
                mark()
            return
        user_id = get_user_id_by_username(username)
        if not user_id:
            return
        if active_transaction() is not None:
            ensure_scan(user_id, task_id)
            return
        user = CurrentUser(clerk_user_id=user_id, username=username, role=account_role(user_id))
        request_scan(user, task_id, changed=True)
    except Exception:
        logger.warning(
            "Could not start knowledge suggestion scan for note %s",
            task_id,
            exc_info=True,
            extra={"event_domain": "notes", "event_action": "knowledge_scan_trigger", "event_outcome": "failure"},
        )


def save_note(
    username: str,
    task_id: str,
    content: str,
    *,
    source: SnapshotSource,
    expected_version: int | None = None,
    file_name: str | None = None,
    expected_file_name: str | None = None,
    now: datetime | None = None,
    remove_file_names: tuple[str, ...] = (),
    before_replace_content: str | None = None,
    in_flight_sha256: str | None = None,
    resume_from_version: int | None = None,
    before_replace: Callable[[], None] | None = None,
    language: str | None = None,
    finish_lost_save: bool = True,
) -> SavedNote:
    """Save note content through the single locked, versioned, checkpointed path.

    ``before_replace`` runs inside the save lock just before the note file is written; an
    exception from it propagates unchanged and leaves the body and version as they were. With
    ``resume_from_version``, the save either replaces the body at that version, finishes a
    body that is already stored as the next version, or raises ``NoteVersionConflict`` for
    any other stored version. Saving the current body at the previous version again finishes
    a save whose response was lost, or raises ``NoteVersionConflict`` when
    ``finish_lost_save`` is false.
    """
    _validate_task_id(task_id)
    if source not in SNAPSHOT_SOURCES:
        raise ValueError(f"Unknown snapshot source: {source}")
    acceptance = None
    if source in _GENERATED_NOTE_SOURCES:
        target_file = file_name or _find_current_note_file(username, task_id)
        if target_file.lower().endswith(".md"):
            task_folder = note_helpers.resolve_user_task_folder(username, task_id)
            acceptance = _generated_note_acceptance(
                task_folder,
                content,
                source=source,
                target_file=target_file,
                language=language,
                reuse_existing=resume_from_version is not None,
            )
    with note_lock(username, task_id):
        saved = _save_locked(
            username,
            task_id,
            content,
            source=source,
            expected_version=expected_version,
            file_name=file_name,
            expected_file_name=expected_file_name,
            now=now,
            remove_file_names=remove_file_names,
            before_replace_content=before_replace_content,
            in_flight_sha256=in_flight_sha256,
            resume_from_version=resume_from_version,
            before_replace=before_replace,
            acceptance=acceptance,
            finish_lost_save=finish_lost_save,
        )
    _trigger_knowledge_scan(username, task_id, saved.file_name, source)
    return saved


def finish_note_save(
    username: str,
    task_id: str,
    content: str,
    *,
    source: SnapshotSource,
    file_name: str,
    resume_from_version: int,
    remove_file_names: tuple[str, ...] = (),
    language: str | None = None,
) -> None:
    """Record a save whose note file is already written; a note edited or deleted since stays as it is."""
    acceptance = None
    if source in _GENERATED_NOTE_SOURCES and file_name.lower().endswith(".md"):
        task_folder = note_helpers.resolve_user_task_folder(username, task_id)
        acceptance = _generated_note_acceptance(
            task_folder,
            content,
            source=source,
            target_file=file_name,
            language=language,
            reuse_existing=True,
        )
    finished = False
    with note_lock(username, task_id):
        if note_body_already_saved(
            username, task_id, content, resume_from_version=resume_from_version, file_name=file_name
        ):
            _finish_resumed_save(
                username,
                task_id,
                content,
                version=resume_from_version + 1,
                source=source,
                file_name=file_name,
                now=None,
                remove_file_names=remove_file_names,
                input_lineage=None,
                acceptance=acceptance,
            )
            finished = True
    if finished:
        _trigger_knowledge_scan(username, task_id, file_name, source)


def restore_snapshot(
    username: str,
    task_id: str,
    snapshot_id: str,
    *,
    expected_version: int | None = None,
    now: datetime | None = None,
) -> RestoredSnapshot:
    """Replace the note with a version and its failed report; the previous text stays a checkpoint version."""
    _validate_task_id(task_id)
    with note_lock(username, task_id):
        task_folder = note_helpers.resolve_user_task_folder(username, task_id)
        version = read_version(task_folder, snapshot_id)
        if version is None:
            raise SnapshotNotFound(snapshot_id)
        current_version = note_helpers._get_note_version(username, task_id, strict=True)
        if expected_version is not None and expected_version != current_version:
            raise NoteVersionConflict(current_version)
        current_file = _find_current_note_file(username, task_id)
        if os.path.splitext(version.note_file)[1].lower() != os.path.splitext(current_file)[1].lower():
            raise SnapshotFormatMismatch("Version file format does not match the current note")
        saved = _save_locked(
            username,
            task_id,
            version.content,
            source="restore",
            expected_version=expected_version,
            file_name=current_file,
            expected_file_name=None,
            now=now,
            remove_file_names=(),
            input_lineage=version.input_lineage if version.input_lineage is not None else {"inputs": []},
            acceptance=version.acceptance,
        )
    return RestoredSnapshot(version=saved.version, content=version.content, saved_at=saved.saved_at)


def reindex_note(username: str, task_id: str, file_name: str | None = None) -> None:
    """Mark a note for search re-indexing after a trash restore."""
    from app.notes.search_index import begin_update, sync_projection

    target = file_name or note_helpers._find_note_md_file(username, task_id)
    sync_projection(begin_update, username, task_id, target)


def ensure_note_checkpoint_in_folder(
    task_folder: str,
    note_file: str,
    content: str,
    *,
    source: SnapshotSource = "enrichment",
    now: datetime | None = None,
) -> str | None:
    """Record the current note content as a ``note.final`` checkpoint; returns its artifact id."""
    _validate_file_name(note_file)

    def record() -> object:
        return record_note_final(
            task_folder,
            content,
            file_name=note_file,
            producer=f"user:{source}",
            force_new=False,
            created_at=now,
        )

    with write_context(_baseline_context()):
        best_effort_record(
            "note_history_migration",
            lambda: migrate_legacy_note_history(task_folder),
            task_folder=task_folder,
        )
        artifact = best_effort_record("note.final", record, task_folder=task_folder, note_file=note_file)
    if artifact is None:
        return None
    return str(getattr(artifact, "id", "")) or None


def _owner_for_folder(task_folder: str) -> tuple[str, str] | None:
    try:
        users_root = os.path.realpath(get_app_dir("users"))
        real_folder = os.path.realpath(task_folder)
        relative = os.path.relpath(real_folder, users_root)
        if relative.startswith(".."):
            return None
        parts = relative.split(os.sep)
        if len(parts) == 3 and parts[1] == "tasks":
            return parts[0], parts[2]
    except Exception:
        return None
    return None


def save_note_in_folder(
    task_folder: str,
    content: str,
    *,
    source: SnapshotSource = "generate",
    file_name: str = "note.md",
    expected_version: int | None = None,
    now: datetime | None = None,
    language: str | None = None,
) -> SavedNote | None:
    """Save a note for a generator that only knows its task folder.

    A folder inside the user task layout goes through ``save_note`` with the owner's lock,
    version and search projection. Standalone folders (benchmarks, temporary folders) still
    write through this module with artifact version history.
    """
    owner = _owner_for_folder(task_folder)
    if owner is not None:
        username, task_id = owner
        return save_note(
            username,
            task_id,
            content,
            source=source,
            file_name=file_name,
            expected_version=expected_version,
            now=now,
            language=language,
        )
    _validate_file_name(file_name)
    acceptance = _generated_note_acceptance(
        task_folder,
        content,
        source=source,
        target_file=file_name,
        language=language,
    )
    path = os.path.join(task_folder, file_name)
    with note_helpers._get_task_lock("__standalone__", os.path.realpath(task_folder)):
        previous = UniversalFileHandler.read_file(path)
        try:
            written = UniversalFileHandler.write_file(path, content, content_type=_note_content_type(file_name))
        except Exception as exc:
            raise NoteWriteError(f"Could not write {file_name}") from exc
        if not written:
            raise NoteWriteError(f"Could not write {file_name}")
        try:
            if previous is not None and previous != content:
                record_note_final(
                    task_folder,
                    previous,
                    file_name=file_name,
                    producer=f"user:{source}",
                    force_new=True,
                    created_at=now,
                )
            result = record_note_final(
                task_folder,
                content,
                file_name=file_name,
                producer=f"user:{source}",
                force_new=True,
                created_at=now,
                acceptance=acceptance,
            )
        except Exception as exc:
            try:
                if previous is not None:
                    UniversalFileHandler.write_file(path, previous, content_type=_note_content_type(file_name))
                else:
                    UniversalFileHandler.remove(path)
            except Exception:
                logger.error("Could not roll back standalone note save %s", path, exc_info=True)
            if isinstance(exc, NoteWriteError):
                raise
            raise NoteWriteError(f"Could not save {file_name}") from exc
        _mark_note_artifact_checked(result.workspace)
    return None
