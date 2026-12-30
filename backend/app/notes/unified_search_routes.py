"""`GET /api/search`: one authenticated query over notes, folders, knowledge points,
conversations, papers and courses, with the same filter set for every group.

The response carries one group per requested type, so a failing or inapplicable group
stays visible instead of silently disappearing or failing the whole request.
"""

import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query

from app.auth.dependencies import CurrentUser, get_current_user
from app.learning.knowledge_backend import get_knowledge_service
from app.learning.service import KnowledgeService
from app.notes.search_filters import parse_date_range
from app.notes.search_sources import GROUP_ORDER, SOURCES, SearchFilters
from app.shared.logger import get_logger

router = APIRouter()
logger = get_logger(__name__)

MAX_GROUP_LIMIT = 20


def _parse_types(value: str | None) -> list[str]:
    if value is None:
        return list(GROUP_ORDER)
    requested = [part.strip() for part in value.split(",") if part.strip()]
    unknown = [part for part in requested if part not in GROUP_ORDER]
    if unknown or not requested:
        raise HTTPException(422, f"types must be a comma list of {', '.join(GROUP_ORDER)}")
    return [group for group in GROUP_ORDER if group in requested]


def _parse_cursors(value: str | None) -> dict[str, int]:
    if not value or not value.strip():
        return {}
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError:
        raise HTTPException(422, "cursors must be a JSON object of group to offset") from None
    if not isinstance(parsed, dict) or any(
        key not in GROUP_ORDER or not isinstance(offset, int) or isinstance(offset, bool) or offset < 0
        for key, offset in parsed.items()
    ):
        raise HTTPException(422, "cursors must map a known group to a non-negative offset")
    return {str(key): int(offset) for key, offset in parsed.items()}


@router.get("")
def search_all(
    q: str = Query("", max_length=256),
    types: str | None = Query(None, max_length=256),
    course_id: str | None = Query(None, max_length=256, description="Course of the hit; empty means uncategorized"),
    folder_id: str | None = Query(None, max_length=256, description="Folder of the hit; empty means uncategorized"),
    note_id: str | None = Query(None, max_length=256, description="Limit the search to one note"),
    modified_after: str | None = Query(None, max_length=40, description="ISO 8601, inclusive"),
    modified_before: str | None = Query(None, max_length=40, description="ISO 8601, exclusive"),
    limit: int = Query(5, ge=1, le=MAX_GROUP_LIMIT),
    cursors: str | None = Query(None, max_length=512, description='Per-group offsets, e.g. {"note":5}'),
    current_user: CurrentUser = Depends(get_current_user),
    knowledge_service: KnowledgeService = Depends(get_knowledge_service),
) -> dict[str, Any]:
    """Search every requested group and page each one on its own cursor."""
    groups = _parse_types(types)
    offsets = _parse_cursors(cursors)
    try:
        dates = parse_date_range(modified_after, modified_before)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    filters = SearchFilters(course_id=course_id, folder_id=folder_id, note_id=note_id, dates=dates)
    term = q.strip()
    payload: list[dict[str, Any]] = []
    for group in groups:
        unsupported = sorted(filters.unsupported_by(group))
        if unsupported or not term:
            payload.append(
                {
                    "type": group,
                    "status": "skipped" if unsupported else "ok",
                    "items": [],
                    "next_cursor": None,
                    **({"unsupported_filters": unsupported} if unsupported else {}),
                }
            )
            continue
        try:
            resolved = SOURCES[group](
                current_user, term, filters, offsets.get(group, 0), limit, knowledge_service=knowledge_service
            )
            payload.append(resolved.as_dict())
        except HTTPException as exc:
            if exc.status_code in (401, 403):
                raise
            if exc.status_code == 404:
                # A scope that no longer exists (a note moved to the trash mid-search) is an empty group.
                payload.append({"type": group, "status": "ok", "items": [], "next_cursor": None})
            else:
                # A storage outage behind one source fails only that group; the rest still answer.
                payload.append({"type": group, "status": "failed", "items": [], "next_cursor": None})
        except Exception:
            logger.exception(
                "Search group failed",
                extra={
                    "event_domain": "search",
                    "event_action": "search_group",
                    "event_outcome": "failure",
                    "fields": {"group": group},
                },
            )
            payload.append({"type": group, "status": "failed", "items": [], "next_cursor": None})
    return {
        "query": term,
        "limit": limit,
        "applied_filters": {
            "course_id": course_id,
            "folder_id": folder_id,
            "note_id": note_id,
            "modified_after": modified_after,
            "modified_before": modified_before,
        },
        "groups": payload,
    }
