"""Authenticated keyword search over notes, with the filters the unified search uses."""

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query

from app.auth.dependencies import CurrentUser, get_current_user
from app.notes import search_backfill, search_index
from app.notes.search_filters import parse_date_range
from app.notes.search_sources import resolve_note_scope
from app.shared.logger import get_logger

router = APIRouter()
logger = get_logger(__name__)


@router.get("/search")
def search_notes(
    q: str = Query("", max_length=256),
    scope: Literal["file", "folder", "all"] = "file",
    task_id: str | None = Query(None, max_length=256),
    file_name: str | None = Query(None, max_length=512),
    course_id: str | None = Query(None, max_length=256, description="Course of the note; empty means uncategorized"),
    folder_id: str | None = Query(None, max_length=256, description="Folder of the note; empty means uncategorized"),
    modified_after: str | None = Query(None, max_length=40, description="ISO 8601, inclusive"),
    modified_before: str | None = Query(None, max_length=40, description="ISO 8601, exclusive"),
    offset: int = Query(0, ge=0, le=100_000),
    limit: int = Query(20, ge=1, le=50),
    current_user: CurrentUser = Depends(get_current_user),
):
    """Search the persistent projection; build up to twenty historical notes per call.

    Every hit carries its course and folder (`course_id`, `course_name`, `folder_id`,
    `folder_name`) so a caller can group results by container.
    """
    if scope != "all" and not task_id:
        raise HTTPException(422, "task_id is required for file and folder search")
    try:
        dates = parse_date_range(modified_after, modified_before)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    anchor_task_id, resolved_file_name = task_id, None
    try:
        if scope != "all" and task_id:
            # A composite `<task_id>-<file_name>` reference resolves against the user's real
            # notes so a shared prefix cannot scope the search to another note. Resolution
            # shares the projection's failure modes with the search, so a storage or
            # projection outage answers 503 for every scope alike.
            resolved = resolve_note_scope(current_user, task_id)
            if resolved is None:
                raise HTTPException(404, "Note not found")
            anchor_task_id, resolved_file_name = resolved
        ready, remaining, anchor_pending = search_backfill.backfill(current_user, anchor_task_id)
        result = (
            search_index.search(
                current_user.username,
                current_user.clerk_user_id,
                q.strip(),
                scope,
                anchor_task_id,
                (file_name or resolved_file_name) if scope == "file" else None,
                offset,
                limit,
                course_id=course_id,
                folder_id=folder_id,
                modified_after=dates.after,
                modified_before=dates.before,
                include_labels=True,
            )
            if q.strip() and not (scope != "all" and anchor_pending)
            else {"results": [], "has_more": False}
        )
        return {**result, "index_status": "ready" if ready else "building", "indexed_remaining": remaining}
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception(
            "Note search failed", extra={"event_domain": "notes", "event_action": "search", "event_outcome": "failure"}
        )
        raise HTTPException(503, "Note search is temporarily unavailable") from exc
