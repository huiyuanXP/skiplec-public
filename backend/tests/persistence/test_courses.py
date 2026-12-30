"""Behavioral tests for the Data API course repository (failure paths and contracts)."""

from contextlib import contextmanager

import pytest

from app.persistence import courses
from app.persistence.courses import CourseError, DataApiCourseStore
from app.shared.prerequisite_graph import PrerequisiteError, validate_prerequisites

ID_A = "11111111-1111-4111-8111-111111111111"
ID_B = "22222222-2222-4222-8222-222222222222"


class _Transaction:
    def __init__(self, database):
        self.database = database

    def query(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        if self.database.fail:
            raise RuntimeError("data api down")
        if "FOR UPDATE" in sql:
            return [{"id": ID_A}, {"id": ID_B}]
        if "FROM course_prerequisites" in sql:
            return []
        return list(self.database.rows)

    def execute(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        return 1


class _Database:
    def __init__(self, rows=(), fail=False):
        self.rows = rows
        self.fail = fail
        self.calls = []

    @contextmanager
    def transaction(self):
        yield _Transaction(self)


def test_database_failures_surface_as_course_errors(monkeypatch):
    monkeypatch.setattr(courses, "_database", lambda: _Database(fail=True))
    store = DataApiCourseStore()

    with pytest.raises(CourseError):
        store.list_courses("user")
    with pytest.raises(CourseError):
        store.create_course("user", "x")
    with pytest.raises(CourseError):
        store.reorder_courses("user", [ID_A])


def test_rejected_prerequisites_write_nothing(monkeypatch):
    database = _Database()
    monkeypatch.setattr(courses, "_database", lambda: database)

    def validate(known, existing):
        validate_prerequisites(ID_A, [ID_A], known_ids=known, existing=existing)

    with pytest.raises(PrerequisiteError) as rejected:
        DataApiCourseStore().replace_prerequisites("user", ID_A, [ID_A], validate)

    assert rejected.value.code == "self_loop"
    writes = [sql for sql, _ in database.calls if sql.startswith(("DELETE", "INSERT"))]
    assert writes == []


def test_prerequisite_write_locks_the_users_courses_first(monkeypatch):
    database = _Database(
        rows=[
            {
                "id": ID_A,
                "name": "A",
                "sort_order": 0,
                "created_at": "2026-12-10T00:00:00+00:00",
                "updated_at": "2026-12-10T00:00:00+00:00",
            }
        ]
    )
    monkeypatch.setattr(courses, "_database", lambda: database)

    DataApiCourseStore().replace_prerequisites("user", ID_A, [ID_B, ID_B], lambda known, existing: None)

    assert "FOR UPDATE" in database.calls[0][0]
    inserted = [params for sql, params in database.calls if sql.startswith("INSERT INTO course_prerequisites")]
    assert inserted == [{"course_id": ID_A, "prerequisite_id": ID_B}]
