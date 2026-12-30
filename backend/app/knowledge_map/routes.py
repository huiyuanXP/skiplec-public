"""Knowledge-map API: the map of one note, of one course, and the global course graph.

Mounted at `/api/knowledge-map`. Every route is scoped to the authenticated user; a note or
course that belongs to someone else answers 404, as does a note without Markdown text.
Storage failures propagate to the application's 503 handler.
"""

from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException

from app.auth.dependencies import CurrentUser, get_current_user
from app.knowledge_map.models import CourseMap, GlobalMap, NoteMap, PointNotes
from app.knowledge_map.service import KnowledgeMapService
from app.knowledge_map.source import UserNotes
from app.learning.knowledge_backend import get_knowledge_store
from app.learning.relation_routes import get_relation_store
from app.notes import trash
from app.notes.course_store import get_course_store

router = APIRouter(route_class=trash.NoteRoute)

_UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")


def get_map_service(current_user: CurrentUser = Depends(get_current_user)) -> KnowledgeMapService:
    return KnowledgeMapService(
        knowledge=get_knowledge_store(),
        relations=get_relation_store(),
        courses=get_course_store(),
        notes=UserNotes(current_user),
        clerk_user_id=current_user.clerk_user_id,
    )


@router.get("/notes/{task_id}", response_model=NoteMap)
def note_map(task_id: str, service: KnowledgeMapService = Depends(get_map_service)) -> NoteMap:
    """Points of one note by section, marked new or already met in an earlier note of its course."""
    result = service.note_map(task_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Note not found")
    return result


@router.get("/points/{point_id}/notes", response_model=PointNotes)
def point_notes(point_id: str, service: KnowledgeMapService = Depends(get_map_service)) -> PointNotes:
    """The source note and the sections where this knowledge point appears."""
    result = service.point_notes(point_id.lower()) if _UUID.fullmatch(point_id) else None
    if result is None:
        raise HTTPException(status_code=404, detail="Knowledge point not found")
    return result


@router.get("/courses/{course_id}", response_model=CourseMap)
def course_map(course_id: str, service: KnowledgeMapService = Depends(get_map_service)) -> CourseMap:
    """The union of the knowledge points of every Markdown note in a course."""
    result = service.course_map(course_id) if _UUID.fullmatch(course_id) else None
    if result is None:
        raise HTTPException(status_code=404, detail="Course not found")
    return result


@router.get("/global", response_model=GlobalMap)
def global_map(service: KnowledgeMapService = Depends(get_map_service)) -> GlobalMap:
    """Courses and their prerequisite edges."""
    return service.global_map()
