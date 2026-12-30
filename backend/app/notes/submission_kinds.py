"""Check note ownership and preserve the original Markdown as a separate undo target."""

from app.kernel import operations as ops
from app.kernel.artifact_submission import register_submission
from app.kernel.artifacts import get_artifact_store, preserve_context, workspace_for_task_folder
from app.kernel.projection_locks import workspace_owner_task
from app.note_generation.render_operations import register_legacy_body
from app.note_generation.step_inputs import resolve_note_folder
from app.notes import note_store


def owned_note_folder(call: ops.OperationCall) -> str:
    owner = workspace_owner_task(call.target)
    if owner is None or owner[0] != call.caller.user.username:
        raise ops.not_found("Note not found")
    folder = resolve_note_folder(call.caller.user, owner[1])
    if workspace_for_task_folder(folder) != call.target:
        raise ops.not_found("Note not found")
    return folder


def _prepare_note(call: ops.OperationCall, key: str) -> dict[str, str]:
    folder = owned_note_folder(call)
    username = call.caller.user.username
    task_id = call.target.rsplit("/", 1)[1]
    name = note_store._find_current_note_file(username, task_id)
    head = get_artifact_store().head(call.target, "note.final", key)
    media_type = (head.content_ref or {}).get("media_type", "") if head else ""
    if name.lower().endswith(".html") or media_type.startswith("text/html"):
        raise ops.conflict("Submit a Markdown note")
    if head is None and call.write is not None:
        # A note awaiting its first generation can already have material files.
        with preserve_context():
            try:
                register_legacy_body(folder, username, task_id)
            except ops.OperationError as exc:
                if exc.code != "not_found":
                    raise
    return {"file_name": name}


register_submission(
    "note.final", key="note",
    inputs=(("slides.page_analysis", "*"), ("recording.page_analysis", "*"), ("recording.transcript", "*")),
    prepare=_prepare_note,
)
