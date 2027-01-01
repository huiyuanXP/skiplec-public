"""Note operations (duplicate, pin) on both persistence backends.

Tests run against the RDS Data API store, whose SQL runs on a scratch Postgres database migrated
with the packaged `sql/*.sql` files; `BOTH_BACKENDS` marks the main flows and tenant isolation, which
also run against the SQLAlchemy store (the test Postgres). Note files live in the test object storage.
"""

from __future__ import annotations

import os
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone

import pytest
from fastapi import Request
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete, text
from sqlalchemy.engine import make_url
from sqlmodel import Session, select

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, Course, CoursePrerequisite, NoteFolder, TaskJob
from app.learning import knowledge_backend, suggestion_tasks
from app.learning.suggestion_store import SuggestionStore
from app.main import app
from app.notes import note_helpers, note_store, routes, search_index
from app.persistence import artifacts as data_api_artifacts
from app.persistence import courses as data_api_courses
from app.persistence import knowledge_points
from app.persistence import note_folders as data_api_folders
from app.persistence import task_jobs as data_api_tasks
from app.persistence.migrations import apply_migrations
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.worker_isolation import worker_name

SCRATCH_DATABASE = worker_name("test_note_operations_data_api")


class _PgTransaction:
    def __init__(self, connection):
        self._connection = connection

    def query(self, sql, parameters=None):
        result = self._connection.execute(text(sql), parameters or {})
        if not result.returns_rows:
            return []
        return [{k: (str(v) if isinstance(v, uuid.UUID) else v) for k, v in row._mapping.items()} for row in result]

    def execute(self, sql, parameters=None):
        return self._connection.execute(text(sql), parameters or {}).rowcount


class _PgDatabase:
    def __init__(self, url):
        self._engine = create_engine(url)

    @contextmanager
    def transaction(self):
        with self._engine.begin() as connection:
            yield _PgTransaction(connection)

    def reset(self):
        with self._engine.begin() as connection:
            connection.execute(text("TRUNCATE courses, task_jobs, note_folders, note_search_documents CASCADE"))

    def dispose(self):
        self._engine.dispose()


@pytest.fixture(scope="module")
def scratch_database():
    base = make_url(settings.DATABASE_URL)
    admin = create_engine(base.set(database="postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f"DROP DATABASE IF EXISTS {SCRATCH_DATABASE} WITH (FORCE)"))
        connection.execute(text(f"CREATE DATABASE {SCRATCH_DATABASE}"))
    database = _PgDatabase(base.set(database=SCRATCH_DATABASE))
    apply_migrations(database)
    yield database
    database.dispose()
    with admin.connect() as connection:
        connection.execute(text(f"DROP DATABASE IF EXISTS {SCRATCH_DATABASE} WITH (FORCE)"))
    admin.dispose()


class Harness:
    def __init__(self, kind: str, users: tuple[str, str]):
        self.kind = kind
        self.alice, self.bob = users
        self.client = TestClient(app)

    def call(self, user: str, method: str, path: str, **kwargs):
        return self.client.request(method, f"/api/html_notes{path}", headers={"x-test-user": user}, **kwargs)

    def notes(self, user: str) -> dict[str, dict]:
        response = self.call(user, "GET", "/list")
        assert response.status_code == 200, response.text
        return {note["task_id"]: note for note in response.json()}

    def seed_note(self, user: str, task_id: str, title: str = "Lecture", body: str = "photosynthesis basics") -> None:
        """A markdown note with a slide image, a PDF manifest, a version marker and a backup."""
        note_store.save_note(user, task_id, f"# {title}\n\n{body}\n", source="import", file_name=f"{title}.md")
        note_helpers._set_note_version(user, task_id, 3)
        folder = resolve_user_task_folder(user, task_id)
        for relative, data in {
            "slides_img/p1.png": b"png-bytes",
            "pdf_manifest.json": b'{"abcd1234": {"original_name": "slides.pdf"}}',
            "note_history/backup.md": b"# Old",
        }.items():
            assert UniversalFileHandler.write_bytes(os.path.join(folder, relative), data, require_s3_sync=True)

    def organize(self, user: str, task_id: str) -> tuple[str, str]:
        """Put a note into a folder that belongs to a fresh course; returns (course_id, folder_id)."""
        course = self.call(user, "POST", "/courses/", json={"name": "Biology"}).json()
        folder = self.call(user, "POST", "/folders/", json={"name": "Week 1", "course_id": course["id"]}).json()
        assert self.call(user, "PATCH", f"/task/{task_id}/folder", json={"folder_id": folder["id"]}).status_code == 200
        return course["id"], folder["id"]

    def files(self, user: str, task_id: str) -> list[str]:
        return UniversalFileHandler.list_tree(resolve_user_task_folder(user, task_id))


BOTH_BACKENDS = pytest.mark.parametrize("harness", ["data_api", "sqlalchemy"], indirect=True)


@pytest.fixture
def harness(request, monkeypatch, scratch_database):
    users = (f"alice-{uuid.uuid4().hex[:8]}", f"bob-{uuid.uuid4().hex[:8]}")

    def fake_current_user(http_request: Request) -> CurrentUser:
        username = http_request.headers["x-test-user"]
        return CurrentUser(clerk_user_id=f"clerk_{username}", username=username, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_current_user)

    if getattr(request, "param", "data_api") == "data_api":
        scratch_database.reset()
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        for module in (data_api_artifacts, data_api_courses, data_api_folders, data_api_tasks, search_index):
            monkeypatch.setattr(module, "_database", lambda: scratch_database)
        monkeypatch.setattr(knowledge_points, "default_database", lambda: scratch_database)
        monkeypatch.setattr(routes, "find_claimed_legacy_namespace", lambda _clerk_subject: None)
        yield Harness("data_api", users)
    else:
        with Session(engine) as session:
            for username in users:
                session.add(AuthUser(clerk_user_id=f"clerk_{username}", username=username, role="user"))
            session.commit()
        yield Harness("sqlalchemy", users)
        clerk_ids = [f"clerk_{username}" for username in users]
        with Session(engine) as session:
            for model in (TaskJob, NoteFolder):
                for row in session.exec(select(model).where(model.clerk_user_id.in_(clerk_ids))).all():  # type: ignore[attr-defined]
                    session.delete(row)
            session.commit()
            owned = [c.id for c in session.exec(select(Course).where(Course.clerk_user_id.in_(clerk_ids))).all()]  # type: ignore[attr-defined]
            session.execute(delete(CoursePrerequisite).where(CoursePrerequisite.course_id.in_(owned)))  # type: ignore[attr-defined]
            session.execute(delete(Course).where(Course.id.in_(owned)))  # type: ignore[attr-defined]
            for clerk_id in clerk_ids:
                user = session.get(AuthUser, clerk_id)
                if user:
                    session.delete(user)
            session.commit()
        for username in users:
            search_index.delete_user(username)


# --- Duplicate --------------------------------------------------------------------


@BOTH_BACKENDS
def test_duplicate_copies_the_note_and_its_materials_into_a_new_note(harness):
    harness.seed_note(harness.alice, "src-1", title="Lecture", body="photosynthesis basics")
    source_folder = resolve_user_task_folder(harness.alice, "src-1")
    assert UniversalFileHandler.write_bytes(
        os.path.join(source_folder, ".source_change.json"),
        b'{"changed": true, "kinds": ["slides"], "changed_at": "2026-12-18T00:00:00Z"}',
        require_s3_sync=True,
    )
    course_id, folder_id = harness.organize(harness.alice, "src-1")
    staged_relative = ".staging/materials/abc/0123456789abcdef0123456789abcdef/upload.pdf"
    assert UniversalFileHandler.write_bytes(
        os.path.join(source_folder, staged_relative),
        b"staged-bytes",
        require_s3_sync=True,
    )
    draft_files = {
        ".regenerate/run.json": b'{"steps": {"chapter:1": "regenerate"}}',
        ".regenerate/ch_01.md": b"## Intro\n\npaid chapter",
        ".note_steps/outline/draft.json": b'{"title": "Draft"}',
    }
    for relative, data in draft_files.items():
        assert UniversalFileHandler.write_bytes(
            os.path.join(source_folder, relative),
            data,
            require_s3_sync=True,
        )

    response = harness.call(harness.alice, "POST", "/task/src-1/duplicate")

    assert response.status_code == 201, response.text
    copy = response.json()
    assert copy["task_id"] != "src-1"
    assert copy["display_name"] == "Lecture (copy)"
    assert copy["file_name"] == "Lecture (copy).md"
    assert copy["note_type"] == "markdown"
    assert (copy["folder_id"], copy["course_id"]) == (folder_id, course_id)

    listed = harness.notes(harness.alice)
    assert set(listed) == {"src-1", copy["task_id"]}
    assert (listed[copy["task_id"]]["folder_id"], listed[copy["task_id"]]["course_id"]) == (folder_id, course_id)
    assert listed["src-1"]["file_name"] == "Lecture.md"

    copied_files = harness.files(harness.alice, copy["task_id"])
    materials = [name for name in copied_files if not name.startswith(".artifacts/")]
    assert materials == [".note_version", "Lecture (copy).md", "pdf_manifest.json", "slides_img/p1.png"]
    assert any(name.startswith(".artifacts/structured/note.final/note/") for name in copied_files)
    assert not any(name.startswith(".regenerate/") for name in copied_files)
    assert not any(name.startswith(".note_steps/") for name in copied_files)
    new_folder = resolve_user_task_folder(harness.alice, copy["task_id"])
    assert UniversalFileHandler.read_bytes(os.path.join(new_folder, "slides_img/p1.png")) == b"png-bytes"
    body = note_helpers._read_file_content(harness.alice, copy["task_id"], "Lecture (copy).md")
    assert body is not None and body.startswith("# Lecture (copy)\n") and "photosynthesis basics" in body
    assert note_helpers._get_note_version(harness.alice, copy["task_id"]) == 1

    # The source note is untouched.
    assert "Lecture.md" in " ".join(harness.files(harness.alice, "src-1"))
    assert "backup.md" in " ".join(harness.files(harness.alice, "src-1"))
    assert ".source_change.json" in harness.files(harness.alice, "src-1")
    assert staged_relative in harness.files(harness.alice, "src-1")
    assert all(relative in harness.files(harness.alice, "src-1") for relative in draft_files)
    assert note_helpers._get_note_version(harness.alice, "src-1") == 3
    source_body = note_helpers._read_file_content(harness.alice, "src-1", "Lecture.md")
    assert source_body is not None and source_body.startswith("# Lecture\n")


def test_duplicate_of_a_default_named_note_is_named_by_its_heading(harness):
    heading, name = "TCP/IP 协议", "TCPIP 协议 (copy)"
    content = f"# {heading}\n\nbody\n"
    note_store.save_note(harness.alice, "src-default", content, source="import", file_name="note.md")

    response = harness.call(harness.alice, "POST", "/task/src-default/duplicate")

    assert response.status_code == 201, response.text
    copy = response.json()
    assert (copy["display_name"], copy["file_name"]) == (name, f"{name}.md")
    assert harness.notes(harness.alice)[copy["task_id"]]["display_name"] == name
    assert note_helpers._read_file_content(harness.alice, copy["task_id"], copy["file_name"]) == content
    assert harness.notes(harness.alice)["src-default"]["display_name"] == "note"


def test_duplicate_preserves_default_note_without_a_title(harness):
    content = "```py\n# code\n```\n"
    note_store.save_note(harness.alice, "src-default", content, source="import", file_name="note.md")

    response = harness.call(harness.alice, "POST", "/task/src-default/duplicate")

    assert response.status_code == 201, response.text
    copy = response.json()
    assert copy["file_name"] == "note (copy).md"
    assert note_helpers._read_file_content(harness.alice, copy["task_id"], copy["file_name"]) == content
    assert note_helpers._read_file_content(harness.alice, "src-default", "note.md") == content


def test_duplicate_keeps_one_name_within_the_filename_limit(harness):
    from app.notes.share_helpers import save_imported_note

    stem, extension, kept = "中" * 82, ".md", 80

    content = "# Title\n\nBody"
    save_imported_note(harness.alice, "src-long", stem + extension, content)

    response = harness.call(harness.alice, "POST", "/task/src-long/duplicate")

    assert response.status_code == 201, response.text
    copy = response.json()
    task_id = copy["task_id"]
    name = stem[:kept] + " (copy)"
    assert (copy["display_name"], copy["file_name"]) == (name, name + extension)
    assert harness.notes(harness.alice)[task_id]["display_name"] == name
    assert data_api_tasks.get_task(task_id)["display_name"] == name
    assert note_helpers._read_file_content(harness.alice, task_id, name + extension) == f"# {name}\n\nBody"


def test_duplicate_is_searchable_next_to_its_source(harness):
    harness.seed_note(harness.alice, "src-2", body="a unique-xylophone passage")
    copy = harness.call(harness.alice, "POST", "/task/src-2/duplicate").json()

    results = search_index.search(
        harness.alice, f"clerk_{harness.alice}", "unique-xylophone", "all", None, None, 0, 20
    )["results"]

    assert {r["task_id"] for r in results} == {"src-2", copy["task_id"]}


def test_duplicating_twice_makes_independent_copies(harness):
    harness.seed_note(harness.alice, "src-3")
    first = harness.call(harness.alice, "POST", "/task/src-3/duplicate").json()
    second = harness.call(harness.alice, "POST", "/task/src-3/duplicate").json()

    assert first["task_id"] != second["task_id"]
    assert set(harness.notes(harness.alice)) == {"src-3", first["task_id"], second["task_id"]}


def test_duplicate_keeps_an_html_note_html(harness):
    from app.notes.share_helpers import save_imported_note

    save_imported_note(harness.alice, "html-1", "Slides.html", "<html><body><p>Hello html</p></body></html>")

    copy = harness.call(harness.alice, "POST", "/task/html-1/duplicate").json()

    assert copy["note_type"] == "html"
    assert copy["file_name"] == "Slides (copy).html"
    assert "Hello html" in (note_helpers._read_file_content(harness.alice, copy["task_id"], copy["file_name"]) or "")


@BOTH_BACKENDS
@pytest.mark.parametrize("task_id", ["does-not-exist"])
def test_duplicate_of_a_missing_note_is_not_found(harness, task_id):
    assert harness.call(harness.alice, "POST", f"/task/{task_id}/duplicate").status_code == 404
    assert harness.notes(harness.alice) == {}


@BOTH_BACKENDS
def test_duplicate_of_another_users_note_is_not_found_and_creates_nothing(harness):
    harness.seed_note(harness.alice, "private-1")
    harness.organize(harness.alice, "private-1")

    response = harness.call(harness.bob, "POST", "/task/private-1/duplicate")

    assert response.status_code == 404
    assert harness.notes(harness.bob) == {}
    assert set(harness.notes(harness.alice)) == {"private-1"}


def test_duplicate_rejects_a_path_like_task_id(harness):
    assert harness.call(harness.alice, "POST", "/task/a..b/duplicate").status_code == 400


def test_a_storage_failure_mid_copy_leaves_no_partial_note(harness, monkeypatch):
    harness.seed_note(harness.alice, "src-4")
    real_write = UniversalFileHandler.write_bytes
    calls = {"count": 0}

    def flaky_write(path, data, *args, **kwargs):
        calls["count"] += 1
        if calls["count"] == 2:
            return False
        return real_write(path, data, *args, **kwargs)

    monkeypatch.setattr(UniversalFileHandler, "write_bytes", staticmethod(flaky_write))

    response = harness.call(harness.alice, "POST", "/task/src-4/duplicate")

    assert response.status_code == 500
    assert set(harness.notes(harness.alice)) == {"src-4"}
    tasks_root = os.path.dirname(resolve_user_task_folder(harness.alice, "x"))
    assert all(name.startswith("src-4/") for name in UniversalFileHandler.list_tree(tasks_root))


def test_a_failed_task_row_write_removes_the_copied_files(harness, monkeypatch):
    harness.seed_note(harness.alice, "src-5")

    def broken_register(*args, **kwargs):
        raise RuntimeError("database unavailable")

    import app.notes.operation_routes as operations

    monkeypatch.setattr(operations, "_register_copy", broken_register)

    assert harness.call(harness.alice, "POST", "/task/src-5/duplicate").status_code == 500
    assert set(harness.notes(harness.alice)) == {"src-5"}


@BOTH_BACKENDS
def test_duplicate_keeps_a_note_with_suggestions_disabled_off(harness):
    harness.seed_note(harness.alice, "src-suggest-off")
    user = f"clerk_{harness.alice}"
    suggestion_tasks.disable_suggestions(user, "src-suggest-off")

    response = harness.call(harness.alice, "POST", "/task/src-suggest-off/duplicate")

    assert response.status_code == 201, response.text
    copy_id = response.json()["task_id"]
    scan = knowledge_backend.get_suggestion_store().scan(user, copy_id)
    assert scan is not None and scan.enabled is False


@BOTH_BACKENDS
def test_duplicate_of_a_note_with_suggestions_on_leaves_the_copy_without_a_scan(harness):
    harness.seed_note(harness.alice, "src-suggest-on")
    user = f"clerk_{harness.alice}"

    response = harness.call(harness.alice, "POST", "/task/src-suggest-on/duplicate")

    assert response.status_code == 201, response.text
    copy_id = response.json()["task_id"]
    assert knowledge_backend.get_suggestion_store().scan(user, copy_id) is None


@BOTH_BACKENDS
def test_a_failed_duplicate_removes_the_copied_note_scan(harness, monkeypatch):
    harness.seed_note(harness.alice, "src-suggest-fail")
    user = f"clerk_{harness.alice}"
    suggestion_tasks.disable_suggestions(user, "src-suggest-fail")
    store = knowledge_backend.get_suggestion_store()
    copies: list[str] = []
    set_enabled = SuggestionStore.set_enabled

    def recording_set_enabled(self, owner, task_id, enabled):
        copies.append(task_id)
        return set_enabled(self, owner, task_id, enabled)

    def broken_save(*_args, **_kwargs):
        raise RuntimeError("storage full")

    import app.notes.operation_routes as operations

    monkeypatch.setattr(SuggestionStore, "set_enabled", recording_set_enabled)
    monkeypatch.setattr(operations, "save_imported_note", broken_save)

    response = harness.call(harness.alice, "POST", "/task/src-suggest-fail/duplicate")

    assert response.status_code == 500
    assert len(copies) == 1 and copies[0] != "src-suggest-fail"
    assert store.scan(user, copies[0]) is None
    source = store.scan(user, "src-suggest-fail")
    assert source is not None and source.enabled is False


# --- Pin --------------------------------------------------------------------------


@BOTH_BACKENDS
def test_pin_and_unpin_persist_on_the_note_list(harness):
    harness.seed_note(harness.alice, "pin-1")
    assert harness.notes(harness.alice)["pin-1"]["pinned"] is False

    response = harness.call(harness.alice, "PATCH", "/task/pin-1/pin", json={"pinned": True})
    assert response.status_code == 200
    assert response.json() == {"success": True, "pinned": True}
    assert harness.notes(harness.alice)["pin-1"]["pinned"] is True

    harness.call(harness.alice, "PATCH", "/task/pin-1/pin", json={"pinned": False})
    assert harness.notes(harness.alice)["pin-1"]["pinned"] is False


def test_list_reports_when_a_note_with_a_task_row_was_created(harness):
    harness.seed_note(harness.alice, "created-1")
    harness.seed_note(harness.alice, "created-2")
    assert harness.notes(harness.alice)["created-1"]["created_at"] is None

    harness.call(harness.alice, "PATCH", "/task/created-1/pin", json={"pinned": True})

    notes = harness.notes(harness.alice)
    assert abs(notes["created-1"]["created_at"] - datetime.now(timezone.utc).timestamp()) < 120
    assert notes["created-2"]["created_at"] is None


def test_pin_keeps_the_notes_folder_and_course(harness):
    harness.seed_note(harness.alice, "pin-2")
    course_id, folder_id = harness.organize(harness.alice, "pin-2")

    harness.call(harness.alice, "PATCH", "/task/pin-2/pin", json={"pinned": True})

    note = harness.notes(harness.alice)["pin-2"]
    assert (note["folder_id"], note["course_id"], note["pinned"]) == (folder_id, course_id, True)


@BOTH_BACKENDS
def test_pin_of_another_users_note_is_not_found_and_changes_nothing(harness):
    harness.seed_note(harness.alice, "pin-3")
    harness.call(harness.alice, "PATCH", "/task/pin-3/pin", json={"pinned": False})

    assert harness.call(harness.bob, "PATCH", "/task/pin-3/pin", json={"pinned": True}).status_code == 404
    assert harness.notes(harness.alice)["pin-3"]["pinned"] is False
    assert harness.notes(harness.bob) == {}


@BOTH_BACKENDS
def test_pin_of_a_missing_note_is_not_found(harness):
    assert harness.call(harness.alice, "PATCH", "/task/nope/pin", json={"pinned": True}).status_code == 404


def test_pin_requires_a_boolean(harness):
    harness.seed_note(harness.alice, "pin-4")
    assert harness.call(harness.alice, "PATCH", "/task/pin-4/pin", json={"pinned": "maybe"}).status_code == 422
