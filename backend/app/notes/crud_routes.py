"""
Note CRUD operations for reading, saving, and deleting notes.

Handles note content retrieval (HTML/Markdown), optimistic-locking save,
and note deletion (to the trash, or claiming an unfinished note for cleanup).
"""

from datetime import UTC, datetime

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from fastapi.responses import HTMLResponse, PlainTextResponse

from app.auth.dependencies import CurrentUser, get_current_user, get_current_username
from app.core.config import settings
from app.core.errors import capture_error
from app.document_parsing.task_service import task_manager
from app.kernel.operations import OperationCaller, execute_operation
from app.note_generation.chaptered.regenerate import load_outline_fallback
from app.notes import note_store, trash
from app.notes.edit_operations import AppliedEdit, ApplyEdit
from app.notes.note_helpers import (
    DeleteNoteResponse,
    NoteContentResponse,
    RenameNoteRequest,
    RenameNoteResponse,
    SaveNoteRequest,
    SaveNoteResponse,
    _get_file_metadata,
    _inject_base_tag,
    _read_file_content,
    _sanitize_note_filename,
    _strip_code_fence,
    _strip_google_fonts,
    _update_markdown_title,
    _use_object_storage,
    load_acceptance,
    load_screenshot_failure,
    load_transcript_precision,
)
from app.notes.note_store import NoteFileChanged, NoteVersionConflict
from app.persistence.locking import NamedLockTimeout
from app.shared.logger import get_logger
from app.shared.user_paths import resolve_user_task_folder

logger = get_logger(__name__)
router = APIRouter(route_class=trash.NoteRoute)


@router.get("/task/{task_id}/html/{file_name}")
def get_html_content(
    task_id: str,
    file_name: str,
    username: str = Depends(get_current_username),
):
    """Get HTML file content with <base> tag injected for relative resource loading."""
    if not file_name.lower().endswith(".html") or "/" in file_name or "\\" in file_name or ".." in file_name:
        raise HTTPException(status_code=400, detail="Invalid file name")

    content = _read_file_content(username, task_id, file_name)
    if content is None:
        raise HTTPException(status_code=404, detail="File not found")

    content = _strip_google_fonts(_strip_code_fence(content))
    # Use full API URL for base href in production (when frontend is on different domain)
    # This allows images to load correctly without nginx proxy
    api_base = settings.API_BASE_URL.rstrip("/")
    if _use_object_storage() or settings.ENV.lower().startswith("prod"):
        base_href = f"{api_base}/api/html_notes/task/{task_id}/file/"
    else:
        base_href = f"/api/html_notes/task/{task_id}/file/"
    content = _inject_base_tag(content, base_href)

    return HTMLResponse(content=content)


@router.get("/task/{task_id}/markdown/{file_name}")
def get_markdown_content(
    task_id: str,
    file_name: str,
    username: str = Depends(get_current_username),
):
    """
    Get Markdown file content as plain text.

    Frontend will render this using marked + KaTeX + highlight.js.
    Image paths in the markdown are relative to the task folder.
    """
    if not file_name.lower().endswith(".md") or "/" in file_name or "\\" in file_name or ".." in file_name:
        raise HTTPException(status_code=400, detail="Invalid file name")

    content = _read_file_content(username, task_id, file_name)
    if content is None:
        raise HTTPException(status_code=404, detail="File not found")

    return PlainTextResponse(content=content, media_type="text/markdown; charset=utf-8")


@router.get("/task/{task_id}/content", response_model=NoteContentResponse)
@router.get("/task/{task_id}/note", response_model=NoteContentResponse)
def get_note_content(
    task_id: str,
    user: CurrentUser = Depends(get_current_user),
) -> NoteContentResponse:
    """
    Get note content with version info for the editor.

    Returns the note content (markdown) along with version number
    for optimistic locking. Used by TiptapEditor to initialize
    content and track versions.
    """
    if not task_id or ".." in task_id or "/" in task_id or "\\" in task_id:
        raise HTTPException(status_code=400, detail="Invalid task ID")

    username = user.username
    try:
        current = note_store.read_current_note(username, task_id)
        if current is None or not current.file_name.lower().endswith(".md"):
            raise HTTPException(status_code=404, detail="Note not found")
        note_file, content, version = current.file_name, current.content, current.version

        # Get updated_at from file metadata
        updated_at = None
        try:
            mtime, _ = _get_file_metadata(username, task_id, note_file)
            updated_at = datetime.fromtimestamp(mtime, tz=UTC).isoformat().replace("+00:00", "Z")
        except Exception:
            pass

        folder = resolve_user_task_folder(username, task_id)
        try:
            screenshot_failure = load_screenshot_failure(folder, task_id, user.clerk_user_id)
        except Exception:
            logger.warning("Failed to load screenshot warning for note %s", task_id, exc_info=True)
            screenshot_failure = None
        try:
            transcript_coarse_seconds = load_transcript_precision(folder)
        except Exception:
            logger.warning("Failed to load transcript precision for note %s", task_id, exc_info=True)
            transcript_coarse_seconds = None

        return NoteContentResponse(
            task_id=task_id,
            format="markdown",
            content=content,
            version=version,
            updated_at=updated_at,
            chaptered=_read_file_content(username, task_id, "note_parts/outline.json", byte_limit=1) is not None,
            outline_fallback=load_outline_fallback(folder),
            screenshot_failure=screenshot_failure,
            transcript_coarse_seconds=transcript_coarse_seconds,
            acceptance=load_acceptance(folder),
        )
    except HTTPException:
        raise
    except NamedLockTimeout as exc:
        logger.warning("Timed out waiting for note lock reading task %s", task_id)
        raise HTTPException(
            status_code=503,
            detail="Another save is in progress for this note; retry shortly",
            headers={"Retry-After": "1"},
        ) from exc
    except Exception as e:
        capture_error(e, context="note-get-content")
        logger.error(f"Failed to get note content for task {task_id}: {e}")
        raise HTTPException(status_code=500, detail="Failed to get note content") from e


@router.put("/task/{task_id}/note", response_model=SaveNoteResponse)
def save_note(
    task_id: str,
    request: SaveNoteRequest,
    user: CurrentUser = Depends(get_current_user),
) -> SaveNoteResponse:
    saved: AppliedEdit = execute_operation(
        "note.apply_edit",
        ApplyEdit.from_editor(task_id, request),
        OperationCaller.session(user),
    )
    return SaveNoteResponse(success=True, version=saved.version, saved_at=saved.saved_at)


@router.patch("/task/{task_id}/title", response_model=RenameNoteResponse)
def rename_note(
    task_id: str,
    request: RenameNoteRequest,
    username: str = Depends(get_current_username),
) -> RenameNoteResponse:
    """
    Rename a note by updating its H1 heading in note.md.

    Replaces the first `# heading` line with the new title.
    If no H1 exists, one is prepended. Increments the note version.
    """
    if not task_id or ".." in task_id or "/" in task_id or "\\" in task_id:
        raise HTTPException(status_code=400, detail="Invalid task ID")

    logger.info(f"User {username} renaming note for task {task_id} to '{request.new_title}'")

    try:
        new_file_name = _sanitize_note_filename(request.new_title)
        current = note_store.read_current_note(username, task_id)
        if current is None or not current.file_name.lower().endswith(".md"):
            raise HTTPException(status_code=404, detail="Note not found")

        updated_content = _update_markdown_title(current.content, request.new_title)
        note_store.save_note(
            username,
            task_id,
            updated_content,
            source="rename",
            expected_version=current.version,
            file_name=new_file_name,
            expected_file_name=current.file_name,
            remove_file_names=(current.file_name,) if current.file_name != new_file_name else (),
        )

        logger.info(f"Successfully renamed note for task {task_id} to '{new_file_name}'")
        return RenameNoteResponse(
            success=True,
            new_title=request.new_title,
            new_file_name=new_file_name,
        )

    except NoteVersionConflict as exc:
        raise HTTPException(
            status_code=409,
            detail="Note changed during rename; retry",
            headers={"X-Server-Version": str(exc.server_version)},
        ) from exc
    except NoteFileChanged as exc:
        raise HTTPException(status_code=409, detail="Note file changed during rename; retry") from exc
    except NamedLockTimeout as exc:
        logger.warning("Timed out waiting for note lock renaming task %s", task_id)
        raise HTTPException(
            status_code=503,
            detail="Another save is in progress for this note; retry shortly",
            headers={"Retry-After": "1"},
        ) from exc
    except HTTPException:
        raise
    except Exception as e:
        capture_error(e, context="note-rename")
        logger.error(f"Failed to rename note for task {task_id}: {e}")
        raise HTTPException(status_code=500, detail="Failed to rename note") from e


@router.delete("/task/{task_id}", response_model=DeleteNoteResponse)
def delete_note(
    task_id: str,
    background_tasks: BackgroundTasks,
    current_user: CurrentUser = Depends(get_current_user),
) -> DeleteNoteResponse:
    """
    Delete a note.

    A note with finished content moves to the trash (see `app.notes.trash`): its unfinished
    tasks are cancelled and it can be restored for the retention window.

    A folder without finished content has nothing to restore. Its `note_trash` row is claimed
    and its unfinished tasks are cancelled in one transaction, so it disappears from the UI
    immediately and cannot be restored; a FastAPI BackgroundTask then sweeps its files and rows
    and the scheduled purge retries any late writes.
    """
    if not task_id or ".." in task_id or "/" in task_id or "\\" in task_id:
        raise HTTPException(status_code=400, detail="Invalid task ID")

    clerk_user_id = current_user.clerk_user_id
    username = current_user.username

    logger.info(
        "User %s requested deletion of task %s", username, task_id
    )

    try:
        from app.document_parsing.unfinished_folders import has_finished_note, task_folder_inventory

        stored_files = task_folder_inventory(username).get(task_id)
        stored_folder = stored_files is not None
        if has_finished_note(stored_files):
            if not trash.trash_note(username, clerk_user_id, task_id):
                raise HTTPException(
                    status_code=404,
                    detail=f"Task {task_id} not found or could not be deleted",
                )
            return DeleteNoteResponse(
                success=True,
                message=f"Task {task_id} moved to trash",
                task_id=task_id,
                restorable=True,
            )

        if not stored_folder and not task_manager.tasks_exist_for_folder(task_id, clerk_user_id):
            raise HTTPException(
                status_code=404,
                detail=f"Task {task_id} not found or could not be deleted",
            )

        trash.delete_unfinished_note(username, clerk_user_id, task_id)
        background_tasks.add_task(trash.sweep_notes, username, clerk_user_id, [task_id])
        logger.info("Scheduled background sweep for task %s", task_id)

        return DeleteNoteResponse(
            success=True,
            message=f"Task {task_id} deletion initiated",
            task_id=task_id,
        )
    except HTTPException:
        raise
    except Exception as e:
        capture_error(e, context="note-delete")
        logger.error("Unexpected error deleting task %s: %s", task_id, e)
        raise HTTPException(status_code=500, detail="Failed to delete task") from e
