"""
Course routes: top-level learning containers and their prerequisite graph.

Endpoints:
  GET    /courses/                        List courses with their prerequisite ids
  POST   /courses/                        Create a course
  PUT    /courses/order                   Set display order (edges are untouched)
  PATCH  /courses/{course_id}             Rename / set sort_order
  DELETE /courses/{course_id}             Move to the trash (notes and folders show as uncategorized until restored or purged)
  PUT    /courses/{course_id}/prerequisites  Replace the prerequisite set (DAG-validated)
  PATCH  /task/{task_id}/course           Move a note into a course or back to uncategorized
  PATCH  /folders/{folder_id}/course      Move a folder (and its notes) likewise
"""

from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator

from app.auth.dependencies import CurrentUser, get_current_user
from app.notes import trash
from app.notes.course_store import get_course_store
from app.notes.placement import place_note
from app.persistence.courses import CourseRecord
from app.shared.logger import get_logger
from app.shared.prerequisite_graph import PrerequisiteError, validate_prerequisites

logger = get_logger(__name__)
router = APIRouter(route_class=trash.NoteRoute)

_UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
_PREREQUISITE_ERROR_STATUS = {"unknown_node": 404, "self_loop": 422, "cycle": 409}


class CreateCourseRequest(BaseModel):
    name: str = Field(..., max_length=256)
    sort_order: int = 0

    @field_validator("name")
    @classmethod
    def _strip_name(cls, value: str) -> str:
        return _clean_name(value)


class UpdateCourseRequest(BaseModel):
    name: str | None = Field(default=None, max_length=256)
    sort_order: int | None = None

    @field_validator("name")
    @classmethod
    def _strip_name(cls, value: str | None) -> str | None:
        return None if value is None else _clean_name(value)


class ReorderCoursesRequest(BaseModel):
    """Ordered course ids; position in the list becomes `sort_order`."""

    course_ids: list[str] = Field(..., max_length=500)


class SetPrerequisitesRequest(BaseModel):
    prerequisite_ids: list[str] = Field(..., max_length=100)


class AssignCourseRequest(BaseModel):
    course_id: str | None = None  # null = uncategorized


class CourseResponse(BaseModel):
    id: str
    name: str
    sort_order: int
    prerequisite_ids: list[str]
    created_at: str
    updated_at: str


def _clean_name(value: str) -> str:
    value = value.strip()
    if not value:
        raise ValueError("Course name must not be empty")
    return value


def _iso(value: object) -> str:
    return value.isoformat() if hasattr(value, "isoformat") else str(value or "")


def _to_response(course: CourseRecord) -> CourseResponse:
    return CourseResponse(
        id=course.id,
        name=course.name,
        sort_order=course.sort_order,
        prerequisite_ids=list(course.prerequisite_ids),
        created_at=_iso(course.created_at),
        updated_at=_iso(course.updated_at),
    )


def _require_course_id(course_id: str) -> str:
    """Course ids are UUIDs; anything else cannot name an owned course."""
    if not _UUID.fullmatch(course_id):
        raise HTTPException(status_code=404, detail="Course not found")
    return course_id


def require_owned_course(user: CurrentUser, course_id: str | None) -> None:
    if course_id is None:
        return
    if not get_course_store().course_exists(user.clerk_user_id, _require_course_id(course_id)):
        raise HTTPException(status_code=404, detail="Course not found")


@router.get("/courses/", response_model=list[CourseResponse])
def list_courses(current_user: CurrentUser = Depends(get_current_user)) -> list[CourseResponse]:
    return [_to_response(c) for c in get_course_store().list_courses(current_user.clerk_user_id)]


@router.post("/courses/", response_model=CourseResponse, status_code=201)
def create_course(
    body: CreateCourseRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> CourseResponse:
    course = get_course_store().create_course(current_user.clerk_user_id, body.name, body.sort_order)
    return _to_response(course)


@router.put("/courses/order", response_model=list[CourseResponse])
def reorder_courses(
    body: ReorderCoursesRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> list[CourseResponse]:
    """Display order only: prerequisite edges are not read or written."""
    store = get_course_store()
    course_ids = list(dict.fromkeys(body.course_ids))
    if not all(_UUID.fullmatch(course_id) for course_id in course_ids):
        raise HTTPException(status_code=404, detail="Course not found")
    if not store.reorder_courses(current_user.clerk_user_id, course_ids):
        raise HTTPException(status_code=404, detail="Course not found")
    return [_to_response(c) for c in store.list_courses(current_user.clerk_user_id)]


@router.patch("/courses/{course_id}", response_model=CourseResponse)
def update_course(
    course_id: str,
    body: UpdateCourseRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> CourseResponse:
    course = get_course_store().update_course(
        current_user.clerk_user_id,
        _require_course_id(course_id),
        name=body.name,
        sort_order=body.sort_order,
    )
    if course is None:
        raise HTTPException(status_code=404, detail="Course not found")
    return _to_response(course)


@router.delete("/courses/{course_id}")
def delete_course(
    course_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> dict:
    """Move a course to the trash. Its notes and folders keep their membership and show as uncategorized meanwhile."""
    if not trash.trash_container(current_user.clerk_user_id, "course", _require_course_id(course_id)):
        raise HTTPException(status_code=404, detail="Course not found")
    return {"success": True}


@router.put("/courses/{course_id}/prerequisites", response_model=CourseResponse)
def set_prerequisites(
    course_id: str,
    body: SetPrerequisitesRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> CourseResponse:
    """Replace the prerequisites of a course; rejects self-loops, unknown courses and cycles."""
    _require_course_id(course_id)
    prerequisite_ids = list(dict.fromkeys(body.prerequisite_ids))

    def validate(known_ids, existing) -> None:
        validate_prerequisites(
            course_id, prerequisite_ids, known_ids=known_ids, existing=existing, subject="course"
        )

    try:
        course = get_course_store().replace_prerequisites(
            current_user.clerk_user_id, course_id, prerequisite_ids, validate
        )
    except PrerequisiteError as error:
        raise HTTPException(status_code=_PREREQUISITE_ERROR_STATUS[error.code], detail=str(error)) from error
    return _to_response(course)


@router.patch("/task/{task_id}/course")
def move_note_to_course(
    task_id: str,
    body: AssignCourseRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> dict:
    """Move a note into a course (or uncategorized when course_id is null). It leaves its folder."""
    place_note(current_user, task_id, action="course", course_id=body.course_id)
    return {"success": True}


@router.patch("/folders/{folder_id}/course")
def move_folder_to_course(
    folder_id: str,
    body: AssignCourseRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> dict:
    """Move a folder and the notes in it into a course (or uncategorized)."""
    require_owned_course(current_user, body.course_id)
    if not _UUID.fullmatch(folder_id) or not get_course_store().set_folder_course(
        current_user.clerk_user_id, folder_id, body.course_id
    ):
        raise HTTPException(status_code=404, detail="Folder not found")
    return {"success": True}
