"""Course API behavior.

The `harness` fixture runs against the RDS Data API store, whose SQL is executed on a
scratch Postgres database migrated with the packaged `sql/*.sql` files. Tests marked
`BOTH_BACKENDS` also run against the SQLAlchemy store (the test Postgres).
"""

from __future__ import annotations

import uuid

import pytest
from fastapi import Request
from fastapi.testclient import TestClient
from sqlalchemy import delete
from sqlmodel import Session, select

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, Course, CoursePrerequisite, NoteFolder, TaskJob
from app.main import app
from app.persistence import courses as data_api_courses
from app.persistence import note_folders as data_api_folders
from app.persistence import task_jobs as data_api_tasks
from tests.notes.data_api_scratch import scratch_database as scratch_database_context


@pytest.fixture(scope="module")
def scratch_database():
    with scratch_database_context("test_courses_data_api", "courses, task_jobs, note_folders") as database:
        yield database


class Harness:
    """HTTP client plus backend-specific state inspection."""

    def __init__(self, kind: str, users: tuple[str, str]):
        self.kind = kind
        self.alice, self.bob = users
        self.client = TestClient(app)

    def call(self, user: str, method: str, path: str, **kwargs):
        return self.client.request(method, f"/api/html_notes{path}", headers={"x-test-user": user}, **kwargs)

    def create_course(self, user: str, name: str = "Course", **extra) -> dict:
        response = self.call(user, "POST", "/courses/", json={"name": name, **extra})
        assert response.status_code == 201, response.text
        return response.json()

    def put_prerequisites(self, user: str, course_id: str, prerequisite_ids: list[str]):
        return self.call(user, "PUT", f"/courses/{course_id}/prerequisites", json={"prerequisite_ids": prerequisite_ids})

    def list_courses(self, user: str) -> list[dict]:
        response = self.call(user, "GET", "/courses/")
        assert response.status_code == 200, response.text
        return response.json()

    def task_state(self, task_id: str) -> tuple[str | None, str | None] | None:
        """(course_id, folder_id) of a task row, or None when no row exists."""
        if self.kind == "sqlalchemy":
            with Session(engine) as session:
                task = session.get(TaskJob, task_id)
                return None if task is None else (task.course_id, task.folder_id)
        task = data_api_tasks.get_task(task_id)
        if task is None:
            return None
        course_id, folder_id = task.get("course_id"), task.get("folder_id")
        return (str(course_id) if course_id else None, str(folder_id) if folder_id else None)


BOTH_BACKENDS = pytest.mark.parametrize("harness", ["data_api", "sqlalchemy"], indirect=True)


@pytest.fixture
def harness(request, monkeypatch, scratch_database):
    users = (f"clerk_alice_{uuid.uuid4().hex[:8]}", f"clerk_bob_{uuid.uuid4().hex[:8]}")

    def fake_current_user(request: Request) -> CurrentUser:
        clerk_user_id = request.headers["x-test-user"]
        return CurrentUser(clerk_user_id=clerk_user_id, username=clerk_user_id, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_current_user)

    if getattr(request, "param", "data_api") == "data_api":
        scratch_database.reset()
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        for module in (data_api_courses, data_api_folders, data_api_tasks):
            monkeypatch.setattr(module, "_database", lambda: scratch_database)
        yield Harness("data_api", users)
        return

    with Session(engine) as session:
        for clerk_user_id in users:
            session.add(AuthUser(clerk_user_id=clerk_user_id, username=clerk_user_id, role="user"))
        session.commit()
    yield Harness("sqlalchemy", users)
    with Session(engine) as session:
        for model in (TaskJob, NoteFolder):
            for row in session.exec(select(model).where(model.clerk_user_id.in_(users))).all():  # type: ignore[attr-defined]
                session.delete(row)
        session.commit()
        owned = [c.id for c in session.exec(select(Course).where(Course.clerk_user_id.in_(users))).all()]  # type: ignore[attr-defined]
        session.execute(delete(CoursePrerequisite).where(CoursePrerequisite.course_id.in_(owned)))  # type: ignore[attr-defined]
        session.execute(delete(Course).where(Course.id.in_(owned)))  # type: ignore[attr-defined]
        for clerk_user_id in users:
            user = session.get(AuthUser, clerk_user_id)
            if user:
                session.delete(user)
        session.commit()


# --- CRUD -------------------------------------------------------------------------


@BOTH_BACKENDS
def test_owner_creates_lists_renames_and_deletes_a_course(harness):
    course = harness.create_course(harness.alice, "  Linear Algebra  ", sort_order=3)

    assert course["name"] == "Linear Algebra"
    assert course["sort_order"] == 3
    assert course["prerequisite_ids"] == []
    assert [c["id"] for c in harness.list_courses(harness.alice)] == [course["id"]]

    renamed = harness.call(harness.alice, "PATCH", f"/courses/{course['id']}", json={"name": "Linear Algebra II"})
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "Linear Algebra II"
    assert renamed.json()["sort_order"] == 3

    assert harness.call(harness.alice, "DELETE", f"/courses/{course['id']}").json() == {"success": True}
    assert harness.list_courses(harness.alice) == []


@pytest.mark.parametrize("name", ["", "   ", "x" * 257])
def test_course_name_must_be_one_to_256_characters(harness, name):
    response = harness.call(harness.alice, "POST", "/courses/", json={"name": name})
    assert response.status_code == 422


def test_rename_rejects_blank_name(harness):
    course = harness.create_course(harness.alice)
    response = harness.call(harness.alice, "PATCH", f"/courses/{course['id']}", json={"name": "  "})
    assert response.status_code == 422


def test_course_name_must_not_be_blank(harness):
    response = harness.call(harness.alice, "POST", "/courses/", json={"name": "   "})
    assert response.status_code == 422


@BOTH_BACKENDS
def test_courses_are_listed_by_sort_order_then_creation(harness):
    third = harness.create_course(harness.alice, "third", sort_order=2)
    first = harness.create_course(harness.alice, "first", sort_order=0)
    second = harness.create_course(harness.alice, "second", sort_order=1)

    assert [c["id"] for c in harness.list_courses(harness.alice)] == [first["id"], second["id"], third["id"]]


@BOTH_BACKENDS
def test_non_uuid_course_id_is_not_found(harness):
    assert harness.call(harness.alice, "PATCH", "/courses/not-a-uuid", json={"name": "x"}).status_code == 404
    assert harness.call(harness.alice, "DELETE", "/courses/not-a-uuid").status_code == 404
    assert harness.put_prerequisites(harness.alice, "not-a-uuid", []).status_code == 404


# --- Tenant isolation --------------------------------------------------------------


@BOTH_BACKENDS
def test_other_users_course_is_invisible_and_immutable(harness):
    course = harness.create_course(harness.alice, "Alice only")
    own = harness.create_course(harness.bob, "Bob own")

    assert [c["id"] for c in harness.list_courses(harness.bob)] == [own["id"]]
    assert harness.call(harness.bob, "PATCH", f"/courses/{course['id']}", json={"name": "hijack"}).status_code == 404
    assert harness.call(harness.bob, "DELETE", f"/courses/{course['id']}").status_code == 404
    assert harness.put_prerequisites(harness.bob, course["id"], []).status_code == 404
    assert harness.list_courses(harness.alice)[0]["name"] == "Alice only"


@BOTH_BACKENDS
def test_cannot_use_another_users_course_as_prerequisite(harness):
    theirs = harness.create_course(harness.alice, "Alice")
    mine = harness.create_course(harness.bob, "Bob")

    response = harness.put_prerequisites(harness.bob, mine["id"], [theirs["id"]])

    assert response.status_code == 404
    assert harness.list_courses(harness.bob)[0]["prerequisite_ids"] == []


@BOTH_BACKENDS
def test_cannot_assign_notes_or_folders_to_another_users_course(harness):
    theirs = harness.create_course(harness.alice, "Alice")
    folder = harness.call(harness.bob, "POST", "/folders/", json={"name": "F"}).json()

    assert harness.call(harness.bob, "PATCH", "/task/t-1/course", json={"course_id": theirs["id"]}).status_code == 404
    assert harness.call(harness.bob, "PATCH", f"/folders/{folder['id']}/course", json={"course_id": theirs["id"]}).status_code == 404
    assert harness.call(harness.bob, "POST", "/folders/", json={"name": "G", "course_id": theirs["id"]}).status_code == 404
    assert harness.task_state("t-1") is None


@BOTH_BACKENDS
def test_cannot_assign_another_users_note_to_my_course(harness):
    theirs = harness.create_course(harness.alice, "Alice")
    mine = harness.create_course(harness.bob, "Bob")
    assert harness.call(harness.alice, "PATCH", "/task/alice-note/course", json={"course_id": theirs["id"]}).status_code == 200
    assert harness.task_state("alice-note") == (theirs["id"], None)

    response = harness.call(harness.bob, "PATCH", "/task/alice-note/course", json={"course_id": mine["id"]})

    assert response.status_code == 404
    assert harness.task_state("alice-note") == (theirs["id"], None)  # the owner's row is unchanged


@BOTH_BACKENDS
def test_cannot_move_another_users_note_to_my_folder(harness):
    theirs = harness.call(harness.alice, "POST", "/folders/", json={"name": "Alice"}).json()
    mine = harness.call(harness.bob, "POST", "/folders/", json={"name": "Bob"}).json()
    path = "/task/alice-note/folder"
    assert harness.call(harness.alice, "PATCH", path, json={"folder_id": theirs["id"]}).status_code == 200

    response = harness.call(harness.bob, "PATCH", path, json={"folder_id": mine["id"]})

    assert response.status_code == 404
    assert harness.task_state("alice-note") == (None, theirs["id"])


@BOTH_BACKENDS
def test_other_users_folder_cannot_be_moved_into_a_course(harness):
    folder = harness.call(harness.alice, "POST", "/folders/", json={"name": "F"}).json()
    mine = harness.create_course(harness.bob, "Bob")

    response = harness.call(harness.bob, "PATCH", f"/folders/{folder['id']}/course", json={"course_id": mine["id"]})

    assert response.status_code == 404


# --- Prerequisite graph ------------------------------------------------------------


@BOTH_BACKENDS
def test_valid_dag_edges_are_stored_and_replaced(harness):
    a, b, c = (harness.create_course(harness.alice, n) for n in "abc")

    assert harness.put_prerequisites(harness.alice, b["id"], [a["id"]]).status_code == 200
    response = harness.put_prerequisites(harness.alice, c["id"], [a["id"], b["id"], a["id"]])
    assert response.status_code == 200
    assert sorted(response.json()["prerequisite_ids"]) == sorted([a["id"], b["id"]])

    by_id = {course["id"]: course for course in harness.list_courses(harness.alice)}
    assert by_id[b["id"]]["prerequisite_ids"] == [a["id"]]
    assert by_id[a["id"]]["prerequisite_ids"] == []

    replaced = harness.put_prerequisites(harness.alice, c["id"], [b["id"]])
    assert replaced.json()["prerequisite_ids"] == [b["id"]]

    cleared = harness.put_prerequisites(harness.alice, c["id"], [])
    assert cleared.json()["prerequisite_ids"] == []


@BOTH_BACKENDS
def test_self_loop_is_rejected(harness):
    a = harness.create_course(harness.alice, "a")

    response = harness.put_prerequisites(harness.alice, a["id"], [a["id"]])

    assert response.status_code == 422
    assert harness.list_courses(harness.alice)[0]["prerequisite_ids"] == []


@BOTH_BACKENDS
def test_unknown_prerequisite_is_rejected(harness):
    a = harness.create_course(harness.alice, "a")

    for dangling in (str(uuid.uuid4()), "not-a-uuid"):
        response = harness.put_prerequisites(harness.alice, a["id"], [dangling])
        assert response.status_code == 404, dangling
    assert harness.list_courses(harness.alice)[0]["prerequisite_ids"] == []


@BOTH_BACKENDS
def test_unknown_course_is_rejected(harness):
    assert harness.put_prerequisites(harness.alice, str(uuid.uuid4()), []).status_code == 404


@BOTH_BACKENDS
def test_direct_and_transitive_cycles_are_rejected(harness):
    a, b, c = (harness.create_course(harness.alice, n) for n in "abc")
    assert harness.put_prerequisites(harness.alice, b["id"], [a["id"]]).status_code == 200
    assert harness.put_prerequisites(harness.alice, c["id"], [b["id"]]).status_code == 200

    direct = harness.put_prerequisites(harness.alice, a["id"], [b["id"]])
    transitive = harness.put_prerequisites(harness.alice, a["id"], [c["id"]])

    assert direct.status_code == 409
    assert transitive.status_code == 409
    by_id = {course["id"]: course for course in harness.list_courses(harness.alice)}
    assert by_id[a["id"]]["prerequisite_ids"] == []


def test_failed_write_keeps_existing_edges(harness):
    a, b, c = (harness.create_course(harness.alice, n) for n in "abc")
    harness.put_prerequisites(harness.alice, b["id"], [a["id"]])
    harness.put_prerequisites(harness.alice, c["id"], [b["id"]])
    harness.put_prerequisites(harness.alice, a["id"], [])

    # Replacing b's set with {c} would cycle (c requires b); b keeps {a}.
    assert harness.put_prerequisites(harness.alice, b["id"], [c["id"]]).status_code == 409

    by_id = {course["id"]: course for course in harness.list_courses(harness.alice)}
    assert by_id[b["id"]]["prerequisite_ids"] == [a["id"]]


@BOTH_BACKENDS
def test_reordering_changes_display_order_but_not_edges(harness):
    a, b, c = (harness.create_course(harness.alice, n, sort_order=i) for i, n in enumerate("abc"))
    harness.put_prerequisites(harness.alice, c["id"], [a["id"], b["id"]])
    harness.put_prerequisites(harness.alice, b["id"], [a["id"]])
    edges_before = {course["id"]: sorted(course["prerequisite_ids"]) for course in harness.list_courses(harness.alice)}

    response = harness.call(harness.alice, "PUT", "/courses/order", json={"course_ids": [c["id"], a["id"], b["id"]]})

    assert response.status_code == 200
    after = harness.list_courses(harness.alice)
    assert [course["id"] for course in after] == [c["id"], a["id"], b["id"]]
    assert [course["sort_order"] for course in after] == [0, 1, 2]
    assert {course["id"]: sorted(course["prerequisite_ids"]) for course in after} == edges_before


@BOTH_BACKENDS
def test_reorder_with_a_foreign_or_unknown_id_changes_nothing(harness):
    a = harness.create_course(harness.alice, "a", sort_order=5)
    theirs = harness.create_course(harness.bob, "b")

    for bad in (theirs["id"], str(uuid.uuid4()), "not-a-uuid"):
        response = harness.call(harness.alice, "PUT", "/courses/order", json={"course_ids": [a["id"], bad]})
        assert response.status_code == 404, bad

    assert harness.list_courses(harness.alice)[0]["sort_order"] == 5


# --- Notes and folders -------------------------------------------------------------


@BOTH_BACKENDS
def test_trashing_a_course_shows_its_notes_and_folders_as_uncategorized_until_restored(harness):
    doomed = harness.create_course(harness.alice, "doomed")
    keeper = harness.create_course(harness.alice, "keeper")
    harness.put_prerequisites(harness.alice, keeper["id"], [doomed["id"]])
    folder = harness.call(harness.alice, "POST", "/folders/", json={"name": "F", "course_id": doomed["id"]}).json()
    assert folder["course_id"] == doomed["id"]
    assert harness.call(harness.alice, "PATCH", "/task/loose/course", json={"course_id": doomed["id"]}).status_code == 200
    assert harness.call(harness.alice, "PATCH", "/task/filed/folder", json={"folder_id": folder["id"]}).status_code == 200
    assert harness.task_state("filed") == (doomed["id"], folder["id"])

    assert harness.call(harness.alice, "DELETE", f"/courses/{doomed['id']}").status_code == 200

    # Membership stays stored so a restore can bring it back; readers see uncategorized.
    assert harness.task_state("loose") == (doomed["id"], None)
    assert harness.task_state("filed") == (doomed["id"], folder["id"])
    folders = harness.call(harness.alice, "GET", "/folders/").json()
    assert [(f["id"], f["course_id"]) for f in folders] == [(folder["id"], None)]
    remaining = harness.list_courses(harness.alice)
    assert [(c["id"], c["prerequisite_ids"]) for c in remaining] == [(keeper["id"], [])]

    assert harness.call(harness.alice, "POST", f"/trash/course/{doomed['id']}/restore").status_code == 200

    by_id = {c["id"]: c for c in harness.list_courses(harness.alice)}
    assert by_id[keeper["id"]]["prerequisite_ids"] == [doomed["id"]]
    folders = harness.call(harness.alice, "GET", "/folders/").json()
    assert [(f["id"], f["course_id"]) for f in folders] == [(folder["id"], doomed["id"])]


@BOTH_BACKENDS
def test_note_moves_between_courses_and_back_to_uncategorized(harness):
    first = harness.create_course(harness.alice, "first")
    second = harness.create_course(harness.alice, "second")

    for target in (first["id"], second["id"], None):
        response = harness.call(harness.alice, "PATCH", "/task/n-1/course", json={"course_id": target})
        assert response.status_code == 200
        assert harness.task_state("n-1") == (target, None)


@BOTH_BACKENDS
def test_assigning_a_note_to_a_course_removes_it_from_its_folder(harness):
    course = harness.create_course(harness.alice, "c")
    folder = harness.call(harness.alice, "POST", "/folders/", json={"name": "F"}).json()
    harness.call(harness.alice, "PATCH", "/task/n-1/folder", json={"folder_id": folder["id"]})

    harness.call(harness.alice, "PATCH", "/task/n-1/course", json={"course_id": course["id"]})

    assert harness.task_state("n-1") == (course["id"], None)


@BOTH_BACKENDS
def test_a_note_moved_into_a_folder_takes_the_folders_course(harness):
    course = harness.create_course(harness.alice, "c")
    folder = harness.call(harness.alice, "POST", "/folders/", json={"name": "F", "course_id": course["id"]}).json()

    harness.call(harness.alice, "PATCH", "/task/n-1/folder", json={"folder_id": folder["id"]})
    assert harness.task_state("n-1") == (course["id"], folder["id"])

    harness.call(harness.alice, "PATCH", "/task/n-1/folder", json={"folder_id": None})
    assert harness.task_state("n-1") == (course["id"], None)  # leaving a folder keeps the course


@BOTH_BACKENDS
def test_moving_a_folder_between_courses_carries_its_notes(harness):
    first = harness.create_course(harness.alice, "first")
    second = harness.create_course(harness.alice, "second")
    folder = harness.call(harness.alice, "POST", "/folders/", json={"name": "F", "course_id": first["id"]}).json()
    harness.call(harness.alice, "PATCH", "/task/n-1/folder", json={"folder_id": folder["id"]})

    response = harness.call(harness.alice, "PATCH", f"/folders/{folder['id']}/course", json={"course_id": second["id"]})

    assert response.status_code == 200
    assert harness.task_state("n-1") == (second["id"], folder["id"])
    assert harness.call(harness.alice, "GET", "/folders/").json()[0]["course_id"] == second["id"]


@BOTH_BACKENDS
def test_missing_folder_is_not_found_when_moving_to_a_course(harness):
    course = harness.create_course(harness.alice, "c")

    for folder_id in (str(uuid.uuid4()), "not-a-uuid"):
        response = harness.call(harness.alice, "PATCH", f"/folders/{folder_id}/course", json={"course_id": course["id"]})
        assert response.status_code == 404, folder_id


def test_initial_placement_uses_owned_live_targets_and_preserves_moves(harness, monkeypatch):
    from app.notes import placement

    monkeypatch.setattr(placement, "find_note_file_metadata", lambda *_: None)
    owner = harness.alice
    user = CurrentUser(clerk_user_id=owner, username=owner, role="user")
    course = harness.create_course(owner)["id"]
    fallback = harness.create_course(owner)["id"]
    foreign = harness.create_course(harness.bob)["id"]
    folder = harness.call(owner, "POST", "/folders/", json={"name": "F", "course_id": course}).json()["id"]
    other = harness.call(harness.bob, "POST", "/folders/", json={"name": "B"}).json()["id"]

    def submit(task_id, folder_id=folder, course_id=fallback):
        placement.save_initial_placement(user, task_id, folder_id, course_id)
        return harness.task_state(task_id)

    assert submit("two-sources") == (course, folder)
    assert submit("two-sources") == (course, folder)
    assert harness.call(owner, "PATCH", "/task/two-sources/course", json={"course_id": None}).status_code == 200
    assert submit("two-sources") == (None, None)
    assert submit("in-course", None) == (fallback, None)
    assert submit("foreign-folder", other) == (fallback, None)
    assert submit("missing", str(uuid.uuid4())) == (fallback, None)
    assert submit("foreign-course", other, foreign) == (None, None)
    assert harness.call(owner, "DELETE", f"/folders/{folder}").status_code == 200
    assert submit("trashed-folder") == (fallback, None)
    assert harness.call(owner, "DELETE", f"/courses/{fallback}").status_code == 200
    assert submit("trashed-course") == (None, None)
