"""SQLAlchemy course store; mirrors `app.persistence.courses.DataApiCourseStore`.

`get_course_store()` returns the store for the active `PERSISTENCE_BACKEND`, so
routes talk to one interface.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping, Sequence
from datetime import datetime, timezone

from sqlalchemy import delete, update
from sqlmodel import Session, col, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import Course, CoursePrerequisite, NoteFolder, TaskJob
from app.persistence import courses as data_api_courses
from app.persistence.courses import CourseRecord

PrerequisiteValidator = data_api_courses.PrerequisiteValidator


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _edges(session: Session, course_ids: Collection[str], *, live: Collection[str] | None = None) -> dict[str, list[str]]:
    """Prerequisites of `course_ids`; `live` limits both ends to those ids (edges of trashed courses stay stored)."""
    edges: dict[str, list[str]] = {}
    rows = session.exec(
        select(CoursePrerequisite)
        .where(col(CoursePrerequisite.course_id).in_(list(course_ids)))
        .order_by(col(CoursePrerequisite.created_at), col(CoursePrerequisite.prerequisite_id))
    ).all()
    for row in rows:
        if live is None or (row.course_id in live and row.prerequisite_id in live):
            edges.setdefault(row.course_id, []).append(row.prerequisite_id)
    return edges


def _record(course: Course, edges: Mapping[str, Sequence[str]]) -> CourseRecord:
    return CourseRecord(
        id=course.id,
        name=course.name,
        sort_order=course.sort_order,
        prerequisite_ids=tuple(edges.get(course.id, ())),
        created_at=course.created_at,
        updated_at=course.updated_at,
    )


def _owned_courses(
    session: Session, clerk_user_id: str, *, lock: bool = False, include_trashed: bool = False
) -> list[Course]:
    statement = (
        select(Course)
        .where(Course.clerk_user_id == clerk_user_id)
        .order_by(col(Course.sort_order), col(Course.created_at))
    )
    if not include_trashed:
        statement = statement.where(col(Course.deleted_at).is_(None))
    if lock:
        statement = statement.with_for_update()
    return list(session.exec(statement).all())


class SqlCourseStore:
    def list_courses(self, clerk_user_id: str) -> list[CourseRecord]:
        with Session(engine) as session:
            courses = _owned_courses(session, clerk_user_id)
            ids = [c.id for c in courses]
            edges = _edges(session, ids, live=ids)
            return [_record(c, edges) for c in courses]

    def create_course(self, clerk_user_id: str, name: str, sort_order: int = 0) -> CourseRecord:
        course = Course(clerk_user_id=clerk_user_id, name=name, sort_order=sort_order)
        with Session(engine) as session:
            session.add(course)
            session.commit()
            session.refresh(course)
            return _record(course, {})

    def update_course(
        self,
        clerk_user_id: str,
        course_id: str,
        *,
        name: str | None = None,
        sort_order: int | None = None,
    ) -> CourseRecord | None:
        with Session(engine) as session:
            course = session.exec(
                select(Course).where(
                    Course.id == course_id,
                    Course.clerk_user_id == clerk_user_id,
                    col(Course.deleted_at).is_(None),
                )
            ).first()
            if course is None:
                return None
            if name is not None:
                course.name = name
            if sort_order is not None:
                course.sort_order = sort_order
            course.updated_at = _now()
            session.add(course)
            session.commit()
            session.refresh(course)
            live = [c.id for c in _owned_courses(session, clerk_user_id)]
            return _record(course, _edges(session, [course.id], live=live))

    def reorder_courses(self, clerk_user_id: str, course_ids: Sequence[str]) -> bool:
        """Set `sort_order` to each id's position; False (and no change) if any id is not owned."""
        with Session(engine) as session:
            owned = {c.id: c for c in _owned_courses(session, clerk_user_id)}
            if any(course_id not in owned for course_id in course_ids):
                return False
            now = _now()
            for position, course_id in enumerate(course_ids):
                owned[course_id].sort_order = position
                owned[course_id].updated_at = now
                session.add(owned[course_id])
            session.commit()
            return True

    def replace_prerequisites(
        self,
        clerk_user_id: str,
        course_id: str,
        prerequisite_ids: Sequence[str],
        validate: PrerequisiteValidator,
    ) -> CourseRecord:
        """Validate then replace the prerequisites of one course in a single transaction."""
        with Session(engine) as session:
            courses = _owned_courses(session, clerk_user_id, lock=True)
            known = [c.id for c in courses]
            # Cycle checks walk every stored edge, trashed courses included, so restoring a course cannot close a cycle.
            every_course = [c.id for c in _owned_courses(session, clerk_user_id, include_trashed=True)]
            validate(known, _edges(session, every_course))
            # The replacement writes the edges to live prerequisites; an edge whose prerequisite sits in the
            # trash stays in the table so restoring that course brings the relation back.
            live = select(col(Course.id)).where(Course.clerk_user_id == clerk_user_id, col(Course.deleted_at).is_(None))
            session.execute(
                delete(CoursePrerequisite).where(
                    col(CoursePrerequisite.course_id) == course_id,
                    col(CoursePrerequisite.prerequisite_id).in_(live),
                )
            )
            for prerequisite_id in dict.fromkeys(prerequisite_ids):
                session.add(CoursePrerequisite(course_id=course_id, prerequisite_id=prerequisite_id))
            session.commit()
            course = next(c for c in courses if c.id == course_id)
            return _record(course, _edges(session, known, live=known))

    def course_exists(self, clerk_user_id: str, course_id: str) -> bool:
        with Session(engine) as session:
            return (
                session.exec(
                    select(Course.id).where(
                        Course.id == course_id,
                        Course.clerk_user_id == clerk_user_id,
                        col(Course.deleted_at).is_(None),
                    )
                ).first()
                is not None
            )

    def set_folder_course(self, clerk_user_id: str, folder_id: str, course_id: str | None) -> bool:
        """Move a folder and all notes inside it into a course (or uncategorized)."""
        with Session(engine) as session:
            folder = session.exec(
                select(NoteFolder).where(
                    NoteFolder.id == folder_id,
                    NoteFolder.clerk_user_id == clerk_user_id,
                    NoteFolder.kind == "note",
                    col(NoteFolder.deleted_at).is_(None),
                )
            ).first()
            if folder is None:
                return False
            folder.course_id = course_id
            folder.updated_at = _now()
            session.add(folder)
            session.execute(update(TaskJob).where(col(TaskJob.folder_id) == folder_id).values(course_id=course_id))
            session.commit()
            return True


def get_course_store() -> SqlCourseStore | data_api_courses.DataApiCourseStore:
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        return data_api_courses.store
    return SqlCourseStore()
