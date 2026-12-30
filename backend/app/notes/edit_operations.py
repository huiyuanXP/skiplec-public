"""Preview and save versioned edits to an owned note."""

import os
from difflib import unified_diff
from typing import Literal, Self

from pydantic import BaseModel, Field, model_validator

from app.core.errors import capture_error
from app.kernel import operations as ops
from app.kernel.artifacts import get_artifact_store, require_unrestricted_write, workspace_for_task_folder
from app.kernel.proposals import preview
from app.notes import note_helpers, note_store, trash
from app.notes.note_helpers import MAX_NOTE_CONTENT_LENGTH, _use_object_storage
from app.persistence.locking import NamedLockTimeout
from app.shared.document_ownership import paper_document_ids
from app.shared.logger import get_logger
from app.shared.user_paths import resolve_user_task_folder

logger = get_logger(__name__)


class TextEdit(ops.OperationInput):
    old_text: str = Field(min_length=1)
    new_text: str


class NoteArtifact(ops.OperationInput):
    kind: Literal["note.merged", "note.repair", "note.final"]
    key: str = Field(min_length=1)
    version: int = Field(ge=1)


class NoteEdit(ops.OperationInput):
    task_id: str
    content: str | None = Field(default=None, max_length=MAX_NOTE_CONTENT_LENGTH)
    edits: list[TextEdit] | None = Field(default=None, min_length=1)
    artifact: NoteArtifact | None = None

    @model_validator(mode="after")
    def one_source(self) -> Self:
        if sum(value is not None for value in (self.content, self.edits, self.artifact)) != 1:
            raise ValueError("Provide exactly one of content, edits or artifact")
        return self


class ProposeEdit(NoteEdit):
    base_version: int | None = Field(default=None, ge=0)


class ApplyEdit(NoteEdit):
    base_version: int = Field(ge=0)
    source: Literal["replace", "edit", "generate"] = "replace"
    before_replace_content: str | None = Field(default=None, max_length=MAX_NOTE_CONTENT_LENGTH)
    in_flight_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")

    @classmethod
    def from_editor(cls, task_id: str, request: note_helpers.SaveNoteRequest) -> Self:
        # SaveNoteRequest already validated the snapshot. PUT compares even negative versions under the save lock.
        return cls.model_construct(
            task_id=task_id,
            base_version=request.version,
            content=request.content,
            source=request.source,
            before_replace_content=request.before_replace_content,
            in_flight_sha256=request.in_flight_sha256,
        )

    @model_validator(mode="after")
    def validate_before_replace_content(self) -> Self:
        if self.before_replace_content is not None and self.source not in ("replace", "generate"):
            raise ValueError("before_replace_content requires source='replace' or 'generate'")
        return self


class EditProposal(BaseModel):
    base_version: int
    changed: bool
    diff: str


class AppliedEdit(BaseModel):
    version: int
    saved_at: str
    checkpoint_group_id: str | None


def _validate_task_id(task_id: str) -> None:
    note_store._validate_task_id(task_id)
    if task_id != task_id.strip():
        raise ValueError("Invalid task ID")


@ops.workspace_locator("task_id")
def _task_workspace(task_id: str, caller: ops.OperationCaller) -> str | None:
    username = caller.user.username
    try:
        _validate_task_id(task_id)
        folder = resolve_user_task_folder(username, task_id)
    except ValueError:
        return None
    if task_id in paper_document_ids(username):
        return None
    return workspace_for_task_folder(folder)


def _resolve_note(request: NoteEdit, caller: ops.OperationCaller) -> str:
    task_id = request.task_id
    user = caller.user
    try:
        _validate_task_id(task_id)
    except ValueError as exc:
        raise ops.OperationError("invalid_input", 400, "Invalid task ID") from exc
    trash.ensure_live_note(user.clerk_user_id, task_id)
    if task_id in paper_document_ids(user.username):
        raise ops.not_found("Note not found")
    folder = resolve_user_task_folder(user.username, task_id)
    if _use_object_storage():
        exists = bool(note_helpers._get_s3_key_for_task_file(user.username, task_id))
    else:
        exists = os.path.isdir(folder)
    if not exists:
        raise ops.not_found("Task not found")
    return workspace_for_task_folder(folder)


def _is_editor(caller: ops.OperationCaller) -> bool:
    return caller == ops.OperationCaller.session(caller.user)


def _resolve_apply(request: ApplyEdit, caller: ops.OperationCaller) -> str:
    if "before_replace_content" in request.model_fields_set and not _is_editor(caller):
        raise ops.OperationError("invalid_input", 422, "before_replace_content is reserved for the note editor")
    return _resolve_note(request, caller)


def _conflict(base: int, server: int) -> ops.OperationError:
    return ops.OperationError(
        "conflict",
        409,
        f"Version conflict: your version {base} does not match server version {server}",
        headers={"X-Server-Version": str(server)},
        details={"server_version": server},
    )


def _unavailable() -> ops.OperationError:
    return ops.OperationError(
        "unavailable",
        503,
        "Another save is in progress for this note; retry shortly",
        headers={"Retry-After": "1"},
    )


def _current_note(username: str, task_id: str, base_version: int | None) -> tuple[int, str]:
    try:
        current = note_store.read_current_note(username, task_id)
    except NamedLockTimeout as exc:
        raise _unavailable() from exc
    if current is None:
        raise ops.not_found("Note not found")
    if base_version is not None and current.version != base_version:
        raise _conflict(base_version, current.version)
    return current.version, current.content


def _replacement(request: NoteEdit, workspace: str, current: str | None) -> str:
    if request.content is not None:
        return request.content
    if request.artifact is not None:
        ref = request.artifact
        store = get_artifact_store()
        artifact = store.get(workspace, ref.kind, ref.key, ref.version)
        content = store.read_text(artifact) if artifact else None
        if content is None:
            raise ops.not_found("Artifact not found")
    else:
        assert current is not None and request.edits is not None
        content = current
        for index, edit in enumerate(request.edits, start=1):
            # Advance by one character so overlapping matches also count as ambiguous.
            count = 0
            position = content.find(edit.old_text)
            while position != -1:
                count += 1
                position = content.find(edit.old_text, position + 1)
            if count != 1:
                raise ops.OperationError("invalid_input", 400, f"Edit {index}: old_text occurs {count} times")
            content = content.replace(edit.old_text, edit.new_text, 1)
    if len(content) > MAX_NOTE_CONTENT_LENGTH:
        raise ops.OperationError("invalid_input", 400, f"Note exceeds {MAX_NOTE_CONTENT_LENGTH} characters")
    return content


@ops.operation(
    "note.propose_edit",
    description=(
        "Preview a note by task_id from source.list. Provide full content, ordered unique text replacements "
        "or a version from artifact.list. Review the diff and pass base_version to note.apply_edit."
    ),
    input=ProposeEdit,
    output=EditProposal,
    scope="notes:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_resolve_note,
)
def propose_edit(request: ProposeEdit, call: ops.OperationCall) -> EditProposal:
    return _preview_edit(request, call.target, call.caller)


@preview("note.apply_edit")
def _preview_apply(request: ApplyEdit, target: str, caller: ops.OperationCaller) -> str:
    return _preview_edit(request, target, caller).diff


def _preview_edit(request: ProposeEdit | ApplyEdit, target: str, caller: ops.OperationCaller) -> EditProposal:
    version, current = _current_note(caller.user.username, request.task_id, request.base_version)
    proposed = _replacement(request, target, current)
    patch = unified_diff(
        current.splitlines(keepends=True),
        proposed.splitlines(keepends=True),
        fromfile="current",
        tofile="proposed",
    )
    diff = "".join(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n" for line in patch)
    return EditProposal(base_version=version, changed=current != proposed, diff=diff)


def _checkpoint_group(source: str, workspace: str, group_id: str) -> str | None:
    """This save's checkpoint group, or None when an autosave joined the previous checkpoint."""
    if source in ("replace", "generate"):
        return group_id
    try:
        return group_id if get_artifact_store().list_group_checkpoints(workspace, group_id) else None
    except Exception:
        # The body is already saved, so a failed lookup leaves the save successful.
        logger.warning("Could not look up the checkpoint of a saved note", exc_info=True)
        return None


@ops.operation(
    "note.apply_edit",
    description=(
        "Save the same content, edits or artifact and base_version reviewed with note.propose_edit. "
        "Use checkpoint.list to find the previous checkpoint for checkpoint.rewind."
    ),
    input=ApplyEdit,
    output=AppliedEdit,
    scope="notes:write",
    side_effect="write",
    idempotent=False,
    undo="head",
    mode="sync",
    resolve=_resolve_apply,
)
def apply_edit(request: ApplyEdit, call: ops.OperationCall) -> AppliedEdit:
    assert call.write is not None
    # The note projection is saved before its accepted checkpoint.
    require_unrestricted_write()
    username = call.caller.user.username
    editor = _is_editor(call.caller)
    # Every agent write needs its own undo group, including approved proposals.
    source: note_store.SnapshotSource = request.source if editor else "replace"
    try:
        current = None
        if request.edits is not None:
            _, current = _current_note(username, request.task_id, request.base_version)
        content = _replacement(request, call.target, current)
        saved = note_store.save_note(
            username,
            request.task_id,
            content,
            source=source,
            expected_version=request.base_version,
            before_replace_content=request.before_replace_content,
            # Only the user's editor can supersede its own matching save in flight.
            in_flight_sha256=request.in_flight_sha256 if editor and request.content is not None else None,
            # An agent's receipt names an undo group, so its write must record a version of its own.
            finish_lost_save=editor,
        )
        return AppliedEdit(
            version=saved.version,
            saved_at=saved.saved_at.isoformat().replace("+00:00", "Z"),
            checkpoint_group_id=_checkpoint_group(source, call.target, call.write.group_id),
        )
    except ops.OperationError:
        raise
    except note_store.NoteVersionConflict as exc:
        raise _conflict(request.base_version, exc.server_version) from exc
    except NamedLockTimeout as exc:
        raise _unavailable() from exc
    except Exception as exc:
        capture_error(exc, context="note-save")
        raise ops.OperationError("failed", 500, "Failed to save note") from exc
