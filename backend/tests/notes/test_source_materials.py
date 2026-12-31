"""Source materials library, replace/delete flows and source-change state on both persistence backends.

Each test runs against the SQLAlchemy store (the test Postgres) and the RDS Data API store, whose SQL
runs on a scratch Postgres migrated with the packaged `sql/*.sql` files. Files live in the test object storage.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlmodel import Session, delete, select

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import (
    ArtifactHeadRow,
    ArtifactRow,
    AuthUser,
    Course,
    CoursePrerequisite,
    NoteFolder,
    TaskJob,
)
from app.document_parsing import upload_routes
from app.document_parsing.source_files import SLIDES_NEED_PDF, SUBTITLE_UNREADABLE
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.upload_routes import _register_uploaded_sources
from app.kernel.artifact_legacy import ensure_task_artifacts, register_source_artifacts, uploaded_source_reference
from app.kernel.artifacts import (
    ArtifactContentChanged,
    ReferenceArtifact,
    get_artifact_store,
    workspace_for_task_folder,
)
from app.main import app
from app.note_generation.stepwise.plan import load_regeneration_context
from app.notes import routes as note_routes
from app.notes import search_index, source_materials, source_materials_state, trash
from app.notes.share_helpers import attach_shared_pdf_file
from app.notes.source_materials import SOURCE_CHANGE_FILE
from app.notes.source_materials_state import SOURCE_MATERIALS_FILE
from app.persistence import artifacts as data_api_artifacts
from app.persistence import chat as data_api_chat
from app.persistence import courses as data_api_courses
from app.persistence import knowledge_points
from app.persistence import note_folders as data_api_folders
from app.persistence import note_shares as data_api_shares
from app.persistence import quiz as data_api_quiz
from app.persistence import reading_progress as data_api_progress
from app.persistence import task_jobs as data_api_tasks
from app.persistence.migrations import apply_migrations
from app.persistence.sql_transaction import SqlTransaction
from app.shared.path_helper import StorageReadError, UniversalFileHandler, build_s3_key
from app.shared.pdf_manifest import PdfManifestDamaged, parse_pdf_manifest, pdf_hash_for_name
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_base_dir, resolve_user_task_folder
from tests.worker_isolation import worker_name

SCRATCH_DATABASE = worker_name("test_source_materials_data_api")


class _PgTransaction:
    def __init__(self, connection):
        self._connection = connection

    def query(self, sql, parameters=None):
        result = self._connection.execute(text(sql), parameters or {})
        if not result.returns_rows:
            return []
        return [
            {k: (str(v) if isinstance(v, uuid.UUID) else v) for k, v in row._mapping.items()}
            for row in result
        ]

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
            connection.execute(
                text(
                    "TRUNCATE courses, course_prerequisites, task_jobs, note_trash, artifact_trash, "
                    "note_folders, note_shares, note_search_documents, note_search_states, "
                    "chat_conversations, chat_messages, artifacts, artifact_heads CASCADE"
                )
            )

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


def _remove_namespace(username: str) -> None:
    service = S3Service()
    for obj in service.list_files(prefix=f"users/{username}/"):
        service.delete_file(obj["name"])
    shutil.rmtree(get_user_base_dir(username), ignore_errors=True)


class Harness:
    def __init__(self, kind: str, users: tuple[str, str]):
        self.kind = kind
        self.alice, self.bob = users
        self.client = TestClient(app)

    def call(self, user: str, method: str, path: str, **kwargs):
        return self.client.request(method, f"/api/notes{path}", headers={"x-test-user": user}, **kwargs)

    def html_call(self, user: str, method: str, path: str, **kwargs):
        return self.client.request(method, f"/api/html_notes{path}", headers={"x-test-user": user}, **kwargs)

    def create_course(self, user: str, name: str = "Biology") -> dict:
        response = self.html_call(user, "POST", "/courses/", json={"name": name})
        assert response.status_code == 201, response.text
        return response.json()

    def assign_course(self, user: str, task_id: str, course_id: str) -> None:
        response = self.html_call(user, "PATCH", f"/task/{task_id}/course", json={"course_id": course_id})
        assert response.status_code == 200, response.text

    def put_note(self, user: str, task_id: str, body: str = "# Lecture\n\nBody\n") -> None:
        path = os.path.join(resolve_user_task_folder(user, task_id), "note.md")
        assert UniversalFileHandler.write_file(path, body, require_s3_sync=True)

    def put_file(self, user: str, task_id: str, relative: str, body: bytes | str = b"material") -> str:
        data = body.encode() if isinstance(body, str) else body
        path = os.path.join(resolve_user_task_folder(user, task_id), relative)
        assert UniversalFileHandler.write_bytes(path, data, require_s3_sync=True)
        return build_s3_key(user, task_id, relative)

    def add_input_task(self, user: str, task_id: str, inputs: dict, task_type: TaskType = TaskType.SLIDES) -> str:
        task = task_manager.create_task(
            task_type=task_type,
            model="test-model",
            original_filename="input",
            clerk_user_id=user,
            short_id=task_id,
        )
        assert task_manager.update_task_status(task.id, TaskStatus.PENDING, result={"inputs": inputs})
        assert task_manager.update_task_status(task.id, TaskStatus.COMPLETED)
        return task.id

    def add_shared_note_task(self, user: str, task_id: str) -> None:
        if self.kind == "data_api":
            with data_api_tasks._database().transaction() as transaction:
                transaction.execute(
                    "INSERT INTO task_jobs (id, clerk_user_id, type, status, shared_source_task_id, short_id, "
                    "display_name, note_sort_order, progress, result) VALUES (:id, :user, 'shared_note', "
                    "'completed', :source, :id, 'Imported note', 0, 0, CAST(:result AS jsonb))",
                    {
                        "id": task_id,
                        "user": user,
                        "source": f"source-{task_id}",
                        "result": json.dumps({"imported_from_share": f"source-{task_id}"}),
                    },
                )
            return
        with Session(engine) as session:
            session.add(
                TaskJob(
                    id=task_id,
                    clerk_user_id=user,
                    type="shared_note",
                    status="completed",
                    short_id=task_id,
                    display_name="Imported note",
                    shared_source_task_id=f"source-{task_id}",
                    result={"imported_from_share": f"source-{task_id}"},
                )
            )
            session.commit()

    def seed_slides_note(self, user: str, task_id: str = "lecture") -> tuple[str, str]:
        self.put_note(user, task_id)
        key = self.put_file(user, task_id, "slides.pdf", b"old-pdf")
        return key, self.add_input_task(user, task_id, {"keys": [key]})

    def seed_recording_note(self, user: str, task_id: str = "recording") -> tuple[str, str, str]:
        self.put_note(user, task_id)
        media_key = self.put_file(user, task_id, "lecture.mp4", b"old-video")
        subtitle_key = self.put_file(user, task_id, "lecture.srt", b"1\n00:00:00,000 --> 00:00:01,000\nHi\n")
        task_id_value = self.add_input_task(
            user,
            task_id,
            {"file_key": media_key, "subtitle_key": subtitle_key},
            task_type=TaskType.RECORDING,
        )
        return media_key, subtitle_key, task_id_value

    def materials(self, user: str, task_id: str) -> list[dict]:
        response = self.call(user, "GET", "/materials")
        assert response.status_code == 200, response.text
        for course in response.json()["courses"]:
            for note in course["notes"]:
                if note["task_id"] == task_id:
                    return note["materials"]
        return []

    def source_change(self, user: str, task_id: str) -> dict:
        response = self.call(user, "GET", f"/{task_id}/source-change")
        assert response.status_code == 200, response.text
        return response.json()

    def trash_entries(self, user: str) -> list[dict]:
        response = self.html_call(user, "GET", "/trash/")
        assert response.status_code == 200, response.text
        return response.json()

    def task_inputs(self, task_row_id: str) -> dict:
        task = task_manager.get_task(task_row_id)
        assert task is not None
        return (task.result or {}).get("inputs") or {}

    def file_exists(self, user: str, task_id: str, relative: str) -> bool:
        return UniversalFileHandler.exists(os.path.join(resolve_user_task_folder(user, task_id), relative))

    def read_file(self, user: str, task_id: str, relative: str) -> bytes | None:
        return UniversalFileHandler.read_bytes(os.path.join(resolve_user_task_folder(user, task_id), relative))

    def put_staging(self, key: str, body: bytes = b"staged-bytes") -> None:
        service = S3Service()
        service.s3_client.put_object(Bucket=service.bucket_name, Key=key, Body=body)

    def staging_key(
        self,
        user: str,
        task_id: str,
        material_id: str,
        filename: str,
        *,
        stamp: int = 1700000000000,
    ) -> str:
        stem = material_id if re.fullmatch(r"[0-9a-f]{24}", material_id) else "0123456789abcdef01234567"
        token = "b" * 32
        return build_s3_key(user, task_id, f".staging/materials/{stem}/{token}/{filename}")

    def replace_staged(
        self,
        user: str,
        task_id: str,
        material_id: str,
        filename: str,
        body: bytes | None = b"new-bytes",
        *,
        stamp: int = 1700000000000,
    ):
        staging_filename = filename.rsplit("/", 1)[-1]
        key = self.staging_key(user, task_id, material_id, staging_filename, stamp=stamp)
        if body is not None:
            self.put_staging(key, body)
        return self.call(
            user,
            "POST",
            f"/{task_id}/materials/{material_id}/replace",
            data={"uploaded_s3_key": key, "uploaded_filename": filename},
        )

    def object_exists(self, key: str) -> bool:
        return S3Service().object_exists(key)


@pytest.fixture(params=["sqlalchemy", "data_api"])
def harness(request, monkeypatch, scratch_database):
    users = (f"mat_alice_{uuid.uuid4().hex[:8]}", f"mat_bob_{uuid.uuid4().hex[:8]}")

    def fake_current_user(http_request: Request) -> CurrentUser:
        username = http_request.headers["x-test-user"]
        return CurrentUser(clerk_user_id=username, username=username, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_current_user)

    if request.param == "data_api":
        scratch_database.reset()
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        for module in (
            data_api_artifacts,
            data_api_courses,
            data_api_folders,
            data_api_tasks,
            data_api_chat,
            data_api_shares,
            search_index,
        ):
            monkeypatch.setattr(module, "_database", lambda: scratch_database)
        for module in (data_api_progress, data_api_quiz):
            monkeypatch.setattr(module, "default_database", lambda: scratch_database)
        monkeypatch.setattr(knowledge_points, "default_database", lambda: scratch_database)
        monkeypatch.setattr(note_routes, "find_claimed_legacy_namespace", lambda _clerk_user_id: None)
        monkeypatch.setattr(trash, "owner_username", lambda clerk_user_id: clerk_user_id)
        monkeypatch.setattr(source_materials, "paper_document_ids", lambda _username: set())
        yield Harness("data_api", users)
        for username in users:
            _remove_namespace(username)
        return

    with Session(engine) as session:
        for username in users:
            session.add(AuthUser(clerk_user_id=username, username=username, role="user"))
        session.commit()
    yield Harness("sqlalchemy", users)
    with Session(engine) as session:
        for model in (TaskJob, NoteFolder):
            for row in session.exec(select(model).where(model.clerk_user_id.in_(users))).all():  # type: ignore[attr-defined]
                session.delete(row)
        for row in session.exec(select(Course).where(Course.clerk_user_id.in_(users))).all():  # type: ignore[attr-defined]
            session.execute(delete(CoursePrerequisite).where(CoursePrerequisite.course_id == row.id))  # type: ignore[attr-defined]
            session.delete(row)
        from app.core.db_models import ArtifactTrash, NoteTrash

        for model in (ArtifactTrash, NoteTrash):
            for row in session.exec(select(model).where(model.clerk_user_id.in_(users))).all():  # type: ignore[attr-defined]
                session.delete(row)
        for username in users:
            session.execute(delete(ArtifactHeadRow).where(ArtifactHeadRow.workspace.contains(username)))
            session.execute(delete(ArtifactRow).where(ArtifactRow.workspace.contains(username)))
            user = session.get(AuthUser, username)
            if user:
                session.delete(user)
        session.commit()
    for username in users:
        _remove_namespace(username)


# --- Library and ownership --------------------------------------------------------------


def test_library_lists_note_when_user_has_an_imported_shared_note_task(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    harness.add_shared_note_task(harness.alice, f"shared-{uuid.uuid4().hex[:8]}")

    response = harness.call(harness.alice, "GET", "/materials")

    assert response.status_code == 200, response.text
    notes = [note for group in response.json()["courses"] for note in group["notes"]]
    assert [note["task_id"] for note in notes] == ["lecture"]


def test_library_groups_materials_by_course_and_note_and_hides_other_users(harness):
    course = harness.create_course(harness.alice, "Biology")
    slides_key, _ = harness.seed_slides_note(harness.alice, "lecture")
    harness.assign_course(harness.alice, "lecture", course["id"])
    harness.seed_recording_note(harness.alice, "lab")
    harness.seed_slides_note(harness.bob, "bobs")

    response = harness.call(harness.alice, "GET", "/materials")

    assert response.status_code == 200, response.text
    courses = response.json()["courses"]
    assert [course_row["name"] for course_row in courses] == ["Biology", None]
    biology = courses[0]
    assert biology["id"] == course["id"]
    assert biology["notes"] == [
        {
            "task_id": "lecture",
            "title": "note",
            "course_id": course["id"],
            "materials": [{"id": response.json()["courses"][0]["notes"][0]["materials"][0]["id"], "name": "slides.pdf", "kind": "slides", "role": "slides"}],
        }
    ]
    uncategorized = courses[1]
    assert uncategorized["id"] is None and uncategorized["name"] is None
    assert uncategorized["notes"][0]["task_id"] == "lab"
    assert [m["role"] for m in uncategorized["notes"][0]["materials"]] == ["media", "subtitle"]
    assert [m["kind"] for m in uncategorized["notes"][0]["materials"]] == ["media", "media"]

    bob_response = harness.call(harness.bob, "GET", "/materials")
    assert bob_response.status_code == 200
    bob_notes = [note["task_id"] for group in bob_response.json()["courses"] for note in group["notes"]]
    assert bob_notes == ["bobs"]

    # Alice's inputs key resolves exactly to the listed material.
    assert slides_key == build_s3_key(harness.alice, "lecture", "slides.pdf")


def test_other_users_note_hides_materials_and_source_change(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    assert harness.replace_staged(harness.alice, "lecture", material_id, "slides.pdf", b"newer-pdf").status_code == 200

    bob_read = harness.call(harness.bob, "GET", "/lecture/source-change")
    bob_dismiss = harness.call(harness.bob, "POST", "/lecture/source-change/dismiss")
    assert bob_read.status_code == 200
    assert bob_read.json() == {"changed": False, "kinds": [], "changed_at": None}
    assert bob_dismiss.status_code == 200
    assert bob_dismiss.json() == bob_read.json()
    assert harness.source_change(harness.alice, "lecture")["changed"] is True

    replace = harness.replace_staged(harness.bob, "lecture", material_id, "new.pdf", b"bob-bytes")
    assert replace.status_code == 404
    assert harness.call(harness.bob, "DELETE", f"/lecture/materials/{material_id}").status_code == 404
    assert harness.materials(harness.alice, "lecture")[0]["name"] == "slides.pdf"
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"newer-pdf"


# --- Replace ----------------------------------------------------------------------------


def test_replace_updates_the_file_task_input_and_source_change_without_touching_the_note(harness):
    _, task_row_id = harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    response = harness.replace_staged(harness.alice, "lecture", material_id, "new.pdf", b"new-bytes")

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["success"] is True
    assert body["material"]["name"] == "new.pdf"
    assert [m["name"] for m in body["materials"]] == ["new.pdf"]
    assert body["source_change"]["changed"] is True
    assert body["source_change"]["kinds"] == ["slides"]
    assert body["source_change"]["changed_at"]
    assert harness.read_file(harness.alice, "lecture", "new.pdf") == b"new-bytes"
    assert not harness.file_exists(harness.alice, "lecture", "slides.pdf")
    assert harness.task_inputs(task_row_id)["keys"] == [build_s3_key(harness.alice, "lecture", "new.pdf")]
    assert harness.read_file(harness.alice, "lecture", "note.md") == b"# Lecture\n\nBody\n"
    assert harness.source_change(harness.alice, "lecture")["kinds"] == ["slides"]


@pytest.mark.parametrize("registration_fails", [True, False])
def test_presigned_source_rejects_same_size_replacement(harness, monkeypatch, registration_fails):
    key, _ = harness.seed_slides_note(harness.alice)
    folder = resolve_user_task_folder(harness.alice, "lecture")
    _register_uploaded_sources(harness.alice, "lecture", [{"kind": "source.slides", "s3_key": key}])
    store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)
    old = store.head(workspace, "source.slides", "slides.pdf")
    assert old.content_ref["size"] == 7
    assert not old.content_ref.get("sha256")
    assert store.read_bytes(old) == b"old-pdf"
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    if registration_fails:
        def fail(*args, **kwargs):
            raise RuntimeError("artifact index unavailable")

        monkeypatch.setattr(source_materials, "register_source_artifacts", fail)
    response = harness.replace_staged(harness.alice, "lecture", material_id, "slides.pdf", b"new-pdf")

    assert response.status_code == 200, response.text
    head = store.head(workspace, old.kind, old.key)
    if registration_fails:
        assert head.id == old.id
    else:
        assert head.version == 2
        assert store.read_bytes(head) == b"new-pdf"
    previous = store.get(workspace, old.kind, old.key, old.version)
    assert previous.content_ref["sha256"] == hashlib.sha256(b"old-pdf").hexdigest()
    with pytest.raises(ArtifactContentChanged):
        store.read_bytes(previous)


def _presign_slides(harness, key):
    response = harness.client.post(
        "/api/file_parser/upload/presign",
        headers={"x-test-user": harness.alice},
        json={"task_folder": "lecture", "filename": "slides.pdf", "file_size": 7, "content_type": "application/pdf"},
    )
    assert response.status_code == 200
    assert response.json()["s3_key"] == key
    return response.json()["presigned_url"]


def test_presign_pins_before_browser_put(harness, monkeypatch, caplog):
    monkeypatch.setattr(settings, "S3_PRESIGN_ENDPOINT_URL", settings.S3_ENDPOINT_URL)
    caplog.set_level("WARNING", logger="httpx")
    harness.put_note(harness.alice, "lecture")
    key = build_s3_key(harness.alice, "lecture", "slides.pdf")
    assert S3Service().put_object_bytes(key, b"old-pdf")
    harness.add_input_task(harness.alice, "lecture", {"keys": [key]})
    workspace = workspace_for_task_folder(resolve_user_task_folder(harness.alice, "lecture"))
    store = get_artifact_store()
    ref = ReferenceArtifact("source.slides", "slides.pdf", "slides.pdf", size=7)
    (old,) = store.put_references(workspace, [ref])

    uploaded = httpx.put(_presign_slides(harness, key), content=b"new-pdf", headers={"Content-Type": "application/pdf"})
    assert uploaded.status_code == 200
    current = store.head(workspace, old.kind, old.key)
    assert current.id == old.id
    assert current.content_ref["sha256"] == hashlib.sha256(b"old-pdf").hexdigest()
    with pytest.raises(ArtifactContentChanged):
        store.read_bytes(old)
    with pytest.raises(ArtifactContentChanged):
        store.read_bytes(current)


def _seed_presigned_slides(harness, files):
    harness.put_note(harness.alice, "lecture")
    keys = []
    for name, body in files.items():
        key = build_s3_key(harness.alice, "lecture", name)
        assert S3Service().put_object_bytes(key, body)
        keys.append(key)
    harness.add_input_task(harness.alice, "lecture", {"keys": keys})
    _register_uploaded_sources(harness.alice, "lecture", [{"kind": "source.slides", "s3_key": key} for key in keys])
    workspace = workspace_for_task_folder(resolve_user_task_folder(harness.alice, "lecture"))
    store = get_artifact_store()
    for name, body in files.items():
        old = store.head(workspace, "source.slides", name)
        assert old.content_ref["size"] == len(body) and not old.content_ref.get("sha256")
    return workspace


def _trash_slide(harness, name):
    material_id = next(m["id"] for m in harness.materials(harness.alice, "lecture") if m["name"] == name)
    deleted = harness.call(harness.alice, "DELETE", f"/lecture/materials/{material_id}")
    assert deleted.status_code == 200, deleted.text
    return deleted.json()["trash_id"]


def _restore_and_read_slide(harness, workspace, trash_id, name):
    restored = harness.html_call(harness.alice, "POST", f"/trash/material/{trash_id}/restore")
    assert restored.status_code == 200, restored.text
    store = get_artifact_store()
    assert store.read_bytes(store.head(workspace, "source.slides", name)) == b"old-pdf"
    assert store.read_bytes(store.get(workspace, "source.slides", name, version=1)) == b"old-pdf"


def test_restore_after_failed_copy_to_trashed_name(harness, monkeypatch):
    workspace = _seed_presigned_slides(harness, {"A.pdf": b"old-pdf", "B.pdf": b"other-pdf"})
    trash_id = _trash_slide(harness, "A.pdf")
    (remaining,) = harness.materials(harness.alice, "lecture")
    assert remaining["name"] == "B.pdf"
    with monkeypatch.context() as patch:
        patch.setattr(source_materials, "_copy_s3_object", lambda *args: False)
        failed = harness.replace_staged(harness.alice, "lecture", remaining["id"], "A.pdf", b"new-pdf")
    assert failed.status_code == 503, failed.text
    assert harness.read_file(harness.alice, "lecture", "B.pdf") == b"other-pdf"
    _restore_and_read_slide(harness, workspace, trash_id, "A.pdf")


def test_restore_after_presign_without_upload(harness):
    workspace = _seed_presigned_slides(harness, {"slides.pdf": b"old-pdf"})
    trash_id = _trash_slide(harness, "slides.pdf")
    _presign_slides(harness, build_s3_key(harness.alice, "lecture", "slides.pdf"))
    _restore_and_read_slide(harness, workspace, trash_id, "slides.pdf")


@pytest.mark.parametrize("action", ["trash", "rename", "delete-key"])
def test_delete_pin_failure_preserves_original(harness, monkeypatch, action):
    workspace = _seed_presigned_slides(harness, {"slides.pdf": b"old-pdf"})
    store = get_artifact_store()
    old = store.head(workspace, "source.slides", "slides.pdf")
    (material,) = harness.materials(harness.alice, "lecture")
    monkeypatch.setattr(UniversalFileHandler, "hash_file", lambda *args, **kwargs: None)
    if action == "trash":
        failed = harness.call(harness.alice, "DELETE", f"/lecture/materials/{material['id']}")
    elif action == "rename":
        failed = harness.replace_staged(harness.alice, "lecture", material["id"], "other.pdf", b"new-pdf")
        assert not harness.file_exists(harness.alice, "lecture", "other.pdf")
    else:
        failed = harness.client.post(
            "/api/file_parser/upload/delete-key",
            headers={"x-test-user": harness.alice},
            json={"s3_key": build_s3_key(harness.alice, "lecture", "slides.pdf")},
        )
    assert failed.status_code == 503, failed.text
    assert harness.trash_entries(harness.alice) == []
    assert harness.materials(harness.alice, "lecture") == [material]
    assert harness.source_change(harness.alice, "lecture")["changed"] is False
    (current,) = store.history(workspace, old.kind, old.key)
    assert current.content_ref == old.content_ref
    assert store.read_bytes(current) == b"old-pdf"


@pytest.mark.parametrize("action", ["delete-key", "confirm"])
def test_upload_cleanup_pins_registered_source(harness, action):
    key = build_s3_key(harness.alice, "lecture", "slides.pdf")
    if action == "confirm":
        _presign_slides(harness, key)
    workspace = _seed_presigned_slides(harness, {"slides.pdf": b"original"})
    store = get_artifact_store()
    old = store.head(workspace, "source.slides", "slides.pdf")
    response = harness.client.post(
        f"/api/file_parser/upload/{action}",
        headers={"x-test-user": harness.alice},
        json={"s3_key": key},
    )
    assert response.status_code == (409 if action == "confirm" else 200), response.text
    assert not harness.object_exists(key)
    assert S3Service().put_object_bytes(key, b"replaced")
    with pytest.raises(ArtifactContentChanged):
        store.read_bytes(old)


@pytest.mark.parametrize("action", ["attach", "sync"])
def test_pdf_hash_copy_path_can_also_hold_a_registered_source(harness, action):
    pdf_hash = pdf_hash_for_name("slides.pdf")
    target = f"{pdf_hash}.pdf"
    workspace = _seed_presigned_slides(harness, {target: b"old-pdf"})
    store = get_artifact_store()
    old = store.head(workspace, "source.slides", target)
    if action == "attach":
        key = harness.put_file(harness.alice, "lecture", "slides.pdf", b"%PDF-ab")
        attach_shared_pdf_file(harness.alice, "lecture", key, "slides.pdf")
    else:
        manifest = {pdf_hash: {"original_name": "slides.pdf", "hash_name": target}}
        harness.put_file(harness.alice, "lecture", "pdf_manifest.json", json.dumps(manifest))
        source_materials_state.sync_pdf_manifest(resolve_user_task_folder(harness.alice, "lecture"), [])
        assert not harness.file_exists(harness.alice, "lecture", target)
        harness.put_file(harness.alice, "lecture", target, b"new-pdf")
    with pytest.raises(ArtifactContentChanged):
        store.read_bytes(old)


def test_presign_after_trash_preserves_original_hash_on_retry(harness, monkeypatch, caplog):
    monkeypatch.setattr(settings, "S3_PRESIGN_ENDPOINT_URL", settings.S3_ENDPOINT_URL)
    caplog.set_level("WARNING", logger="httpx")
    workspace = _seed_presigned_slides(harness, {"slides.pdf": b"old-pdf"})
    key = build_s3_key(harness.alice, "lecture", "slides.pdf")
    store = get_artifact_store()
    old = store.head(workspace, "source.slides", "slides.pdf")
    _trash_slide(harness, "slides.pdf")

    uploaded = httpx.put(_presign_slides(harness, key), content=b"new-pdf", headers={"Content-Type": "application/pdf"})
    assert uploaded.status_code == 200
    (previous,) = store.history(workspace, old.kind, old.key)
    with pytest.raises(ArtifactContentChanged):
        store.read_bytes(old)
    with pytest.raises(ArtifactContentChanged):
        store.read_bytes(previous)

    _presign_slides(harness, key)
    assert store.get(workspace, old.kind, old.key, old.version).content_ref == {
        **old.content_ref,
        "sha256": hashlib.sha256(b"old-pdf").hexdigest(),
    }


@pytest.mark.parametrize("failure", ["hash", "metadata", "persist", "copy"])
def test_source_replacement_failure_preserves_original(harness, monkeypatch, failure):
    key, task = harness.seed_slides_note(harness.alice)
    workspace = workspace_for_task_folder(resolve_user_task_folder(harness.alice, "lecture"))
    store = get_artifact_store()
    (old,) = store.put_references(workspace, [ReferenceArtifact("source.slides", "slides.pdf", "slides.pdf", size=7)])
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    inputs = harness.task_inputs(task)
    change = harness.source_change(harness.alice, "lecture")

    if failure in {"hash", "metadata"}:
        monkeypatch.setattr(UniversalFileHandler, "hash_file", lambda *args, **kwargs: None)
    if failure == "metadata":
        def fail_metadata(path, *, strict=False):
            if strict:
                raise StorageReadError("storage unavailable")
            return None

        monkeypatch.setattr(UniversalFileHandler, "get_file_info", fail_metadata)
    elif failure == "persist":
        transaction = SqlTransaction if harness.kind == "sqlalchemy" else _PgTransaction
        execute = transaction.execute

        def fail_update(self, sql, parameters=None):
            count = execute(self, sql, parameters)
            if sql.strip().startswith("UPDATE artifacts "):
                raise RuntimeError("index write failed")
            return count

        monkeypatch.setattr(transaction, "execute", fail_update)
    elif failure == "copy":
        monkeypatch.setattr(source_materials, "_copy_s3_object", lambda *args: False)
    response = harness.replace_staged(harness.alice, "lecture", material_id, "slides.pdf", b"new-pdf")

    assert response.status_code == 503, response.text
    (current,) = store.history(workspace, old.kind, old.key)
    assert current.id == old.id
    if failure == "copy":
        assert current.content_ref["sha256"] == hashlib.sha256(b"old-pdf").hexdigest()
    else:
        assert current.content_ref == old.content_ref
    assert S3Service().get_object_bytes(key, strict=True) == b"old-pdf"
    assert harness.task_inputs(task) == inputs
    assert harness.source_change(harness.alice, "lecture") == change
    assert store.read_bytes(current) == b"old-pdf"


def test_pdf_target_hash_failure_cleans_inline_upload(harness, monkeypatch):
    filename = "slides.pdf"
    target = pdf_hash_for_name(filename) + ".pdf"
    key = harness.put_file(harness.alice, "lecture", target, b"old-pdf")
    folder = resolve_user_task_folder(harness.alice, "lecture")
    register_source_artifacts(folder, [{"kind": "source.slides", "key": target, "size": 7}], producer="user")
    save_file = upload_routes.save_file
    staged = []

    def track_upload(*args, **kwargs):
        result = save_file(*args, **kwargs)
        staged.append(result["file_path"])
        return result

    monkeypatch.setattr(upload_routes, "_upload_providers", lambda *args: ("builtin", "", None, "", ""))
    monkeypatch.setattr(upload_routes, "save_file", track_upload)
    monkeypatch.setattr(UniversalFileHandler, "hash_file", lambda *args, **kwargs: None)

    response = harness.client.post(
        "/api/file_parser/slides",
        headers={"x-test-user": harness.alice},
        data={"task_folder": "lecture", "model": "test-model"},
        files={"files": (filename, b"new-pdf", "application/pdf")},
    )
    assert response.status_code == 503, response.text
    assert S3Service().get_object_bytes(key, strict=True) == b"old-pdf"
    (path,) = staged
    assert not os.path.exists(path)


def test_renaming_back_never_serves_the_new_file_as_the_old_version(harness, monkeypatch):
    key, _ = harness.seed_slides_note(harness.alice)
    folder = resolve_user_task_folder(harness.alice, "lecture")
    _register_uploaded_sources(harness.alice, "lecture", [{"kind": "source.slides", "s3_key": key}])

    def replace(name, body):
        material_id = harness.materials(harness.alice, "lecture")[0]["id"]
        response = harness.replace_staged(harness.alice, "lecture", material_id, name, body)
        assert response.status_code == 200, response.text

    replace("other.pdf", b"mid-pdf")
    monkeypatch.setattr(source_materials, "register_source_artifacts", lambda *a, **k: 1 / 0)
    replace("slides.pdf", b"new-pdf")
    store = get_artifact_store()
    (old,) = store.history(workspace_for_task_folder(folder), "source.slides", "slides.pdf")
    with pytest.raises(ArtifactContentChanged):
        store.read_bytes(old)


def test_rename_reuses_missing_source_path(harness):
    harness.seed_slides_note(harness.alice)
    workspace = workspace_for_task_folder(resolve_user_task_folder(harness.alice, "lecture"))
    store = get_artifact_store()
    ref = ReferenceArtifact("source.slides", "missing.pdf", "missing.pdf", size=7)
    (old,) = store.put_references(workspace, [ref])
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    response = harness.replace_staged(harness.alice, "lecture", material_id, "missing.pdf", b"new-pdf")
    assert response.status_code == 200, response.text
    previous, current = store.history(workspace, old.kind, old.key)
    assert previous.content_ref == old.content_ref
    with pytest.raises(ArtifactContentChanged):
        store.read_bytes(previous)
    assert store.read_bytes(current) == b"new-pdf"


def test_replace_registers_a_new_source_artifact_version(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    folder = resolve_user_task_folder(harness.alice, "lecture")
    old_sha, old_size = uploaded_source_reference(folder, "slides.pdf")
    register_source_artifacts(
        folder,
        [
            {
                "kind": "source.slides",
                "key": "slides.pdf",
                "path": "slides.pdf",
                "filename": "slides.pdf",
                "size": old_size,
                "sha256": old_sha,
            }
        ],
    )
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    new_body = b"replacement-pdf-bytes"

    response = harness.replace_staged(harness.alice, "lecture", material_id, "slides.pdf", new_body)

    assert response.status_code == 200, response.text
    store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)
    history = store.history(workspace, "source.slides", "slides.pdf")
    assert [item.version for item in history] == [1, 2]
    assert [item.status for item in history] == ["superseded", "accepted"]
    assert history[0].content_ref["size"] == old_size
    assert history[1].content_ref["size"] == len(new_body)
    assert history[1].content_ref["sha256"] == hashlib.sha256(new_body).hexdigest()
    assert history[1].content_ref["path"] == "slides.pdf"
    assert store.head(workspace, "source.slides", "slides.pdf").version == 2
    with pytest.raises(ArtifactContentChanged, match="changed size"):
        store.read_bytes(history[0])


def test_replace_scans_legacy_artifacts_before_replacing_the_material(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    harness.put_file(harness.alice, "lecture", "slides_img/page_001.png", b"png-1")
    folder = resolve_user_task_folder(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    response = harness.replace_staged(harness.alice, "lecture", material_id, "slides.pdf", b"new-bytes")

    assert response.status_code == 200, response.text
    store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)
    assert store.head(workspace, "note.final", "note") is not None
    assert store.head(workspace, "slides.pages", "page_001") is not None
    history = store.history(workspace, "source.slides", "slides.pdf")
    assert [(item.version, item.status) for item in history] == [(1, "superseded"), (2, "accepted")]
    assert history[0].content_ref["size"] == len(b"old-pdf")
    assert history[1].content_ref["size"] == len(b"new-bytes")
    assert store.head(workspace, "source.slides", "slides.pdf").version == 2


def test_rejected_replace_does_not_register_legacy_artifacts(harness):
    slides_key, task_row_id = harness.seed_slides_note(harness.alice, "lecture")
    harness.put_file(harness.alice, "lecture", "slides_img/page_001.png", b"png-1")
    folder = resolve_user_task_folder(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    staging_key = harness.staging_key(harness.alice, "lecture", material_id, "new.pdf")
    harness.put_staging(staging_key, b"staged-bytes")
    assert task_manager.update_task_status(
        task_row_id,
        TaskStatus.COMPLETED,
        result={"inputs": {"keys": [slides_key, staging_key]}},
    )
    store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)

    missing = harness.replace_staged(harness.alice, "lecture", "not-a-material", "new.pdf", b"bytes")
    wrong_extension = harness.replace_staged(harness.alice, "lecture", material_id, "new.exe", b"bytes")
    duplicate_key = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        data={"uploaded_s3_key": staging_key, "uploaded_filename": "new.pdf"},
    )

    assert missing.status_code == 404
    assert wrong_extension.status_code == 400
    assert duplicate_key.status_code == 400
    assert store.list_heads(workspace) == []
    assert harness.source_change(harness.alice, "lecture")["changed"] is False


def test_renamed_replace_registers_the_replacement_source_file_and_supersedes_the_old_head(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    folder = resolve_user_task_folder(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    response = harness.replace_staged(harness.alice, "lecture", material_id, "replacement.pdf", b"renamed-bytes")

    assert response.status_code == 200, response.text
    store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)
    head = store.head(workspace, "source.slides", "replacement.pdf")
    assert head is not None
    assert head.version == 1
    assert head.status == "accepted"
    assert head.content_ref["path"] == "replacement.pdf"
    assert head.content_ref["size"] == len(b"renamed-bytes")
    assert store.head(workspace, "source.slides", "slides.pdf") is None
    assert [
        (item.version, item.status) for item in store.history(workspace, "source.slides", "slides.pdf")
    ] == [(1, "superseded")]
    assert store.head(workspace, "note.final", "note") is not None


def test_legacy_manifest_hash_copy_stays_out_of_source_heads_after_renamed_replace_and_sync(harness):
    harness.put_note(harness.alice, "legacy")
    folder = resolve_user_task_folder(harness.alice, "legacy")
    old_hash = hashlib.sha256(b"slides.pdf").hexdigest()[:8]
    hash_copy = f"{old_hash}.pdf"
    harness.put_file(harness.alice, "legacy", "slides.pdf", b"old-pdf")
    harness.put_file(harness.alice, "legacy", hash_copy, b"old-pdf")
    harness.put_file(
        harness.alice,
        "legacy",
        "pdf_manifest.json",
        json.dumps(
            {old_hash: {"original_name": "slides.pdf", "hash_name": hash_copy, "pages": 1}}
        ),
    )
    materials = harness.materials(harness.alice, "legacy")
    assert [material["name"] for material in materials] == ["slides.pdf"]

    response = harness.replace_staged(
        harness.alice,
        "legacy",
        materials[0]["id"],
        "replacement.pdf",
        b"renamed-bytes",
    )

    assert response.status_code == 200, response.text
    source_materials_state.sync_pdf_manifest(folder, [("replacement.pdf", "replacement.pdf")])
    assert not harness.file_exists(harness.alice, "legacy", hash_copy)
    store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)
    assert store.head(workspace, "source.slides", hash_copy) is None
    slide_heads = [head for head in store.list_heads(workspace) if head.kind == "source.slides"]
    assert [(head.key, head.status) for head in slide_heads] == [("replacement.pdf", "accepted")]
    assert all(
        UniversalFileHandler.exists(os.path.join(folder, str(head.content_ref["path"])))
        for head in slide_heads
    )


def test_renamed_pdf_replace_records_the_old_to_new_hash_mapping(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    folder = resolve_user_task_folder(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    response = harness.replace_staged(harness.alice, "lecture", material_id, "replacement.pdf", b"renamed-bytes")

    assert response.status_code == 200, response.text
    old_hash = hashlib.sha256(b"slides.pdf").hexdigest()[:8]
    new_hash = hashlib.sha256(b"replacement.pdf").hexdigest()[:8]
    from app.notes import source_materials_state

    assert source_materials_state.read_pdf_hash_aliases(folder) == {old_hash: new_hash}


def test_replace_registers_recording_and_subtitle_source_kinds(harness):
    harness.seed_recording_note(harness.alice, "recording")
    folder = resolve_user_task_folder(harness.alice, "recording")
    materials = {item["role"]: item for item in harness.materials(harness.alice, "recording")}
    assert harness.replace_staged(harness.alice, "recording", materials["media"]["id"], "lecture.mp4", b"new-video").status_code == 200
    assert harness.replace_staged(harness.alice, "recording", materials["subtitle"]["id"], "lecture.srt", b"new-subtitle").status_code == 200

    store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)
    assert store.head(workspace, "source.recording", "lecture.mp4").content_ref["size"] == len(b"new-video")
    assert store.head(workspace, "source.subtitle", "lecture.srt").content_ref["size"] == len(b"new-subtitle")


@pytest.mark.parametrize("body", ["今日は数学を勉強します".encode("shift_jis"), b""], ids=["shift-jis", "empty"])
def test_replace_rejects_an_unreadable_subtitle_and_keeps_the_original(harness, body):
    harness.seed_recording_note(harness.alice, "recording")
    before = harness.materials(harness.alice, "recording")
    material_id = next(item["id"] for item in before if item["role"] == "subtitle")
    original = harness.read_file(harness.alice, "recording", "lecture.srt")
    assert original is not None
    key = harness.staging_key(harness.alice, "recording", material_id, "lecture.srt")

    response = harness.replace_staged(harness.alice, "recording", material_id, "lecture.srt", body)

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == SUBTITLE_UNREADABLE
    assert harness.read_file(harness.alice, "recording", "lecture.srt") == original
    assert harness.materials(harness.alice, "recording") == before
    assert harness.source_change(harness.alice, "recording")["changed"] is False
    assert not harness.object_exists(key)


def test_replace_accepts_a_gbk_subtitle(harness):
    harness.seed_recording_note(harness.alice, "recording")
    material_id = next(item["id"] for item in harness.materials(harness.alice, "recording") if item["role"] == "subtitle")
    body = "1\n00:00:00,000 --> 00:00:01,000\n今天学习数学。\n".encode("gbk")

    response = harness.replace_staged(harness.alice, "recording", material_id, "lecture.srt", body)

    assert response.status_code == 200, response.text
    assert harness.read_file(harness.alice, "recording", "lecture.srt") == body
    assert harness.source_change(harness.alice, "recording")["changed"] is True


def test_replace_succeeds_when_source_artifact_registration_fails(harness, monkeypatch):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    def fail(*args, **kwargs):
        raise RuntimeError("artifact index unavailable")

    monkeypatch.setattr(source_materials, "register_source_artifacts", fail)
    response = harness.replace_staged(harness.alice, "lecture", material_id, "slides.pdf", b"new-bytes")

    assert response.status_code == 200, response.text
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"new-bytes"
    assert harness.source_change(harness.alice, "lecture")["changed"] is True


@pytest.mark.parametrize(
    "filename,body",
    [
        ("new.exe", b"bytes"),
        ("   ", b"bytes"),
        ("../escape.pdf", b"bytes"),
        (".hidden.pdf", b"bytes"),
        ("empty.pdf", b""),
    ],
)
def test_replace_rejects_bad_uploads_without_changing_the_material(harness, filename, body):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    response = harness.replace_staged(harness.alice, "lecture", material_id, filename, body)

    assert response.status_code == 400, response.text
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.source_change(harness.alice, "lecture")["changed"] is False


def test_replace_asks_for_a_pdf_export_instead_of_accepting_pptx(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    response = harness.replace_staged(harness.alice, "lecture", material_id, "deck.pptx", b"new-bytes")

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == SLIDES_NEED_PDF
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.source_change(harness.alice, "lecture")["changed"] is False


def test_replace_rolls_back_a_renamed_material_when_source_change_fails(harness, monkeypatch):
    _, task_row_id = harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    def fail(*args, **kwargs):
        raise HTTPException(status_code=503, detail="Failed to save the source-change state")

    monkeypatch.setattr(source_materials, "_record_source_change_locked", fail)
    response = harness.replace_staged(harness.alice, "lecture", material_id, "new.pdf", b"new-bytes")

    assert response.status_code == 503
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert not harness.file_exists(harness.alice, "lecture", "new.pdf")
    assert harness.task_inputs(task_row_id)["keys"] == [build_s3_key(harness.alice, "lecture", "slides.pdf")]
    assert harness.source_change(harness.alice, "lecture")["changed"] is False
    from app.notes import source_materials_state

    assert source_materials_state.read_pdf_hash_aliases(resolve_user_task_folder(harness.alice, "lecture")) == {}


def test_replace_rolls_back_when_source_change_raises_a_storage_error(harness, monkeypatch):
    _, task_row_id = harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    def fail(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(source_materials, "_record_source_change_locked", fail)
    response = harness.replace_staged(harness.alice, "lecture", material_id, "new.pdf", b"new-bytes")

    assert response.status_code == 503
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert not harness.file_exists(harness.alice, "lecture", "new.pdf")
    assert harness.task_inputs(task_row_id)["keys"] == [build_s3_key(harness.alice, "lecture", "slides.pdf")]
    assert harness.source_change(harness.alice, "lecture")["changed"] is False


def test_replace_restores_every_task_input_row_when_one_update_fails(harness, monkeypatch):
    key, first_task_id = harness.seed_slides_note(harness.alice, "lecture")
    second = task_manager.create_task(
        task_type=TaskType.SLIDES,
        model="test-model",
        original_filename="input",
        clerk_user_id=harness.alice,
        short_id="lecture-extra",
    )
    assert task_manager.update_task_status(
        second.id,
        TaskStatus.PENDING,
        result={"inputs": {"keys": [key]}, "workflow": {"task_folder": "lecture"}},
    )
    assert task_manager.update_task_status(second.id, TaskStatus.COMPLETED)
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    real_update = task_manager.update_task_status
    calls: list[str] = []

    def fail_on_second_update(task_id, status, **kwargs):
        calls.append(task_id)
        if len(calls) == 2:
            return False
        return real_update(task_id, status, **kwargs)

    monkeypatch.setattr(source_materials.task_manager, "update_task_status", fail_on_second_update)
    response = harness.replace_staged(harness.alice, "lecture", material_id, "new.pdf", b"new-bytes")

    assert response.status_code == 503
    assert len(calls) >= 3
    assert not harness.file_exists(harness.alice, "lecture", "new.pdf")
    assert harness.task_inputs(first_task_id)["keys"] == [key]
    assert harness.task_inputs(second.id)["keys"] == [key]


def test_same_name_media_replace_leaves_unchanged_task_inputs_alone(harness, monkeypatch):
    _, _, task_row_id = harness.seed_recording_note(harness.alice, "recording")
    material = next(m for m in harness.materials(harness.alice, "recording") if m["role"] == "media")

    def unexpected_update(*args, **kwargs):
        raise AssertionError("unchanged inputs should not rewrite task rows")

    monkeypatch.setattr(source_materials.task_manager, "update_task_status", unexpected_update)
    response = harness.replace_staged(harness.alice, "recording", material["id"], "lecture.mp4", b"new-video")

    assert response.status_code == 200, response.text
    assert harness.task_inputs(task_row_id)["file_key"] == build_s3_key(
        harness.alice, "recording", "lecture.mp4"
    )
    assert harness.read_file(harness.alice, "recording", "lecture.mp4") == b"new-video"


def test_local_presigned_replace_keeps_the_old_file_when_download_fails(harness, monkeypatch):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    staging_key = harness.staging_key(harness.alice, "lecture", material_id, "slides.pdf")
    harness.put_staging(staging_key, b"presigned-bytes")

    def partial_download(self, source_key, destination_file_path, bucket_name=None):
        with open(destination_file_path, "wb") as destination:
            destination.write(b"partial")
        return False

    monkeypatch.setattr(source_materials, "use_object_storage", lambda: False)
    monkeypatch.setattr(S3Service, "download_file", partial_download)
    response = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        data={"uploaded_s3_key": staging_key, "uploaded_filename": "slides.pdf"},
    )

    assert response.status_code == 503
    target_path = os.path.join(resolve_user_task_folder(harness.alice, "lecture"), "slides.pdf")
    with open(target_path, "rb") as material_file:
        assert material_file.read() == b"old-pdf"
    assert not [
        name for name in os.listdir(os.path.dirname(target_path)) if name.startswith(".material-download.")
    ]


def test_replace_same_name_rolls_back_when_saving_the_file_fails(harness, monkeypatch):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    def fail_save(*args, **kwargs):
        raise HTTPException(status_code=503, detail="Failed to store the material")

    monkeypatch.setattr(source_materials, "_save_presigned_upload", fail_save)
    response = harness.replace_staged(harness.alice, "lecture", material_id, "slides.pdf", b"new-bytes")

    assert response.status_code == 503
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.source_change(harness.alice, "lecture")["changed"] is False


def test_replace_same_name_keeps_existing_source_change_when_saving_fails(harness, monkeypatch):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    assert harness.replace_staged(harness.alice, "lecture", material_id, "new.pdf", b"new-bytes").status_code == 200
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    before = harness.source_change(harness.alice, "lecture")

    def fail_save(*args, **kwargs):
        raise HTTPException(status_code=503, detail="Failed to store the material")

    monkeypatch.setattr(source_materials, "_save_presigned_upload", fail_save)
    response = harness.replace_staged(harness.alice, "lecture", material_id, "new.pdf", b"newer-bytes")

    assert response.status_code == 503
    assert harness.read_file(harness.alice, "lecture", "new.pdf") == b"new-bytes"
    assert harness.source_change(harness.alice, "lecture") == before


def test_replace_rejects_an_unknown_material_and_a_name_collision(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    harness.put_file(harness.alice, "lecture", "taken.pdf", b"other")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    missing = harness.replace_staged(harness.alice, "lecture", "not-a-material", "new.pdf", b"bytes")
    collision = harness.replace_staged(harness.alice, "lecture", material_id, "taken.pdf", b"bytes")

    assert missing.status_code == 404
    assert collision.status_code == 409
    assert harness.read_file(harness.alice, "lecture", "taken.pdf") == b"other"


def test_presigned_replace_moves_the_staged_object_to_the_material_path(harness):
    _, task_row_id = harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    staging_key = harness.staging_key(harness.alice, "lecture", material_id, "replacement.pdf")
    harness.put_staging(staging_key, b"presigned-bytes")

    response = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        data={"uploaded_s3_key": staging_key, "uploaded_filename": "replacement.pdf"},
    )

    assert response.status_code == 200, response.text
    assert harness.read_file(harness.alice, "lecture", "replacement.pdf") == b"presigned-bytes"
    assert not harness.object_exists(staging_key)
    assert not harness.file_exists(harness.alice, "lecture", "slides.pdf")
    assert harness.task_inputs(task_row_id)["keys"] == [
        build_s3_key(harness.alice, "lecture", "replacement.pdf")
    ]
    assert response.json()["source_change"]["kinds"] == ["slides"]


def test_presigned_replace_rejects_foreign_missing_and_missing_key_uploads(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    foreign_key = harness.staging_key(harness.bob, "lecture", material_id, "other.pdf")
    missing_key = harness.staging_key(harness.alice, "lecture", material_id, "missing.pdf")

    foreign = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        data={"uploaded_s3_key": foreign_key, "uploaded_filename": "other.pdf"},
    )
    missing = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        data={"uploaded_s3_key": missing_key, "uploaded_filename": "missing.pdf"},
    )
    inline_only = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        files={"file": ("new.pdf", b"bytes", "application/pdf")},
    )
    neither = harness.call(harness.alice, "POST", f"/lecture/materials/{material_id}/replace")

    assert foreign.status_code == 403
    assert missing.status_code == 404
    assert inline_only.status_code == 400
    assert neither.status_code == 400


@pytest.mark.parametrize(
    "staged_relative,expected_body",
    [
        ("note.md", b"# Lecture\n\nBody\n"),
        ("slides.pdf", b"old-pdf"),
    ],
)
def test_presigned_replace_rejects_a_non_staging_file_as_the_uploaded_key(
    harness, staged_relative, expected_body
):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    staged_key = build_s3_key(harness.alice, "lecture", staged_relative)
    assert harness.object_exists(staged_key)

    response = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        data={"uploaded_s3_key": staged_key, "uploaded_filename": "replacement.pdf"},
    )

    assert response.status_code == 400
    assert harness.read_file(harness.alice, "lecture", staged_relative) == expected_body
    assert S3Service().get_object_bytes(staged_key, strict=True) == expected_body
    assert not harness.file_exists(harness.alice, "lecture", "replacement.pdf")
    assert harness.source_change(harness.alice, "lecture")["changed"] is False


def test_presigned_replace_rejects_a_real_staging_named_material_as_the_uploaded_key(harness):
    slides_key, task_row_id = harness.seed_slides_note(harness.alice, "lecture")
    material_id = source_materials._material_id("slides", "slides.pdf")
    stored_name = f"{material_id}-1700000000000.pdf"
    stored_key = harness.put_file(harness.alice, "lecture", stored_name, b"stored-by-replace")
    assert task_manager.update_task_status(
        task_row_id,
        TaskStatus.COMPLETED,
        result={"inputs": {"keys": [slides_key, stored_key]}},
    )
    before_materials = harness.materials(harness.alice, "lecture")
    before_inputs = harness.task_inputs(task_row_id)
    assert len(before_materials) == 2

    response = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        data={"uploaded_s3_key": stored_key, "uploaded_filename": "replacement.pdf"},
    )

    assert response.status_code == 400
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.read_file(harness.alice, "lecture", stored_name) == b"stored-by-replace"
    assert S3Service().get_object_bytes(stored_key, strict=True) == b"stored-by-replace"
    assert not harness.file_exists(harness.alice, "lecture", "replacement.pdf")
    assert harness.task_inputs(task_row_id) == before_inputs
    assert harness.materials(harness.alice, "lecture") == before_materials
    assert harness.source_change(harness.alice, "lecture")["changed"] is False


def test_presigned_replace_rejects_the_renamed_note_body_as_the_uploaded_key(harness):
    _, task_row_id = harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    new_title = f"{material_id}-1700000000000"
    renamed = harness.html_call(harness.alice, "PATCH", "/task/lecture/title", json={"new_title": new_title})
    assert renamed.status_code == 200, renamed.text
    note_name = renamed.json()["new_file_name"]
    assert note_name == f"{new_title}.md"
    note_key = build_s3_key(harness.alice, "lecture", note_name)
    assert harness.object_exists(note_key)
    before_note = harness.read_file(harness.alice, "lecture", note_name)
    before_materials = harness.materials(harness.alice, "lecture")
    before_inputs = harness.task_inputs(task_row_id)

    response = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        data={"uploaded_s3_key": note_key, "uploaded_filename": "replacement.pdf"},
    )

    assert response.status_code == 400
    assert harness.read_file(harness.alice, "lecture", note_name) == before_note
    assert S3Service().get_object_bytes(note_key, strict=True) == before_note
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert not harness.file_exists(harness.alice, "lecture", "replacement.pdf")
    assert harness.task_inputs(task_row_id) == before_inputs
    assert harness.materials(harness.alice, "lecture") == before_materials
    assert harness.source_change(harness.alice, "lecture")["changed"] is False


def test_presigned_replace_rejects_a_staging_key_referenced_by_task_inputs(harness):
    slides_key, task_row_id = harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    staging_key = harness.staging_key(harness.alice, "lecture", material_id, "new.pdf")
    harness.put_staging(staging_key, b"staged-bytes")
    assert task_manager.update_task_status(
        task_row_id,
        TaskStatus.COMPLETED,
        result={"inputs": {"keys": [slides_key, staging_key]}},
    )
    before_inputs = harness.task_inputs(task_row_id)

    response = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        data={"uploaded_s3_key": staging_key, "uploaded_filename": "new.pdf"},
    )

    assert response.status_code == 400
    assert harness.object_exists(staging_key)
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert not harness.file_exists(harness.alice, "lecture", "new.pdf")
    assert harness.task_inputs(task_row_id) == before_inputs


def test_replace_can_store_a_staging_shaped_target_name_outside_the_staging_prefix(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    target_name = f"{material_id}-1700000000000.pdf"

    response = harness.replace_staged(harness.alice, "lecture", material_id, target_name, b"new-pdf")

    assert response.status_code == 200, response.text
    assert harness.read_file(harness.alice, "lecture", target_name) == b"new-pdf"
    assert not harness.file_exists(harness.alice, "lecture", "slides.pdf")
    assert [m["name"] for m in response.json()["materials"]] == [target_name]


def test_replace_rejects_a_forged_key_before_a_duplicate_name_conflict(harness, monkeypatch):
    _, task_row_id = harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    harness.put_file(harness.alice, "lecture", "taken.pdf", b"existing-file")
    forged_key = build_s3_key(harness.alice, "lecture", "note.md")
    before_inputs = harness.task_inputs(task_row_id)
    before_materials = harness.materials(harness.alice, "lecture")
    writes: list[str] = []

    def record_write(name):
        def fail(*args, **kwargs):
            writes.append(name)
            raise AssertionError(f"{name} should not run for a forged upload key")

        return fail

    for attribute in (
        "_record_source_change_locked",
        "_apply_task_input_updates",
        "_save_presigned_upload",
        "_replace_key_cleanup",
    ):
        monkeypatch.setattr(source_materials, attribute, record_write(attribute))

    response = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        data={"uploaded_s3_key": forged_key, "uploaded_filename": "taken.pdf"},
    )

    assert response.status_code == 400
    assert writes == []
    assert harness.read_file(harness.alice, "lecture", "taken.pdf") == b"existing-file"
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.task_inputs(task_row_id) == before_inputs
    assert harness.materials(harness.alice, "lecture") == before_materials
    assert harness.source_change(harness.alice, "lecture")["changed"] is False


def test_replace_rejects_a_forged_key_before_writing_source_change(harness, monkeypatch):
    _, task_row_id = harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    forged_key = build_s3_key(harness.alice, "lecture", "note.md")
    before_inputs = harness.task_inputs(task_row_id)
    writes: list[str] = []

    def fail_source_change(*args, **kwargs):
        writes.append("source_change")
        raise HTTPException(status_code=503, detail="Failed to save the source-change state")

    def fail_write(name):
        def fail(*args, **kwargs):
            writes.append(name)
            raise AssertionError(f"{name} should not run for a forged upload key")

        return fail

    monkeypatch.setattr(source_materials, "_record_source_change_locked", fail_source_change)
    for attribute in (
        "_apply_task_input_updates",
        "_save_presigned_upload",
        "_replace_key_cleanup",
    ):
        monkeypatch.setattr(source_materials, attribute, fail_write(attribute))

    response = harness.call(
        harness.alice,
        "POST",
        f"/lecture/materials/{material_id}/replace",
        data={"uploaded_s3_key": forged_key, "uploaded_filename": "slides.pdf"},
    )

    assert response.status_code == 400
    assert writes == []
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.task_inputs(task_row_id) == before_inputs
    assert harness.source_change(harness.alice, "lecture")["changed"] is False


# --- Source-change state ----------------------------------------------------------------


def test_source_change_dismiss_persists_and_is_idempotent(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    harness.replace_staged(harness.alice, "lecture", material_id, "slides.pdf", b"newer-pdf")
    assert harness.source_change(harness.alice, "lecture")["changed"] is True

    first = harness.call(harness.alice, "POST", "/lecture/source-change/dismiss")
    second = harness.call(harness.alice, "POST", "/lecture/source-change/dismiss")
    reloaded = harness.source_change(harness.alice, "lecture")

    assert first.status_code == 200 and first.json() == {"changed": False, "kinds": [], "changed_at": None}
    assert second.status_code == 200 and second.json() == first.json()
    assert reloaded == first.json()
    assert not harness.file_exists(harness.alice, "lecture", SOURCE_CHANGE_FILE)


def test_source_change_endpoints_read_and_clear_sidecar_without_task_inventory(harness, monkeypatch):
    harness.seed_slides_note(harness.alice, "lecture")

    def unexpected_inventory(*args, **kwargs):
        raise AssertionError("source-change endpoints read the sidecar directly")

    monkeypatch.setattr(source_materials, "task_folder_inventory", unexpected_inventory)
    read = harness.call(harness.alice, "GET", "/lecture/source-change")
    dismiss = harness.call(harness.alice, "POST", "/lecture/source-change/dismiss")

    assert read.status_code == 200 and read.json()["changed"] is False
    assert dismiss.status_code == 200 and dismiss.json()["changed"] is False
    assert harness.call(harness.alice, "GET", "/.hidden/source-change").status_code == 400
    assert harness.call(harness.alice, "POST", "/.hidden/source-change/dismiss").status_code == 400


def test_clear_source_change_is_the_shared_seam(harness):
    user = CurrentUser(clerk_user_id=harness.alice, username=harness.alice, role="user")
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    harness.replace_staged(harness.alice, "lecture", material_id, "slides.pdf", b"newer-pdf")

    cleared = source_materials.clear_source_change(user, "lecture")

    assert cleared == {"changed": False, "kinds": [], "changed_at": None}
    assert harness.source_change(harness.alice, "lecture") == cleared


def test_clear_source_change_with_expected_timestamp_keeps_a_newer_change(harness):
    user = CurrentUser(clerk_user_id=harness.alice, username=harness.alice, role="user")
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    harness.replace_staged(harness.alice, "lecture", material_id, "slides.pdf", b"newer-pdf")
    observed = harness.source_change(harness.alice, "lecture")
    source_materials._write_source_change(
        harness.alice,
        "lecture",
        ["slides", "media"],
        "2099-01-01T00:00:00+00:00",
    )

    preserved = source_materials.clear_source_change(
        user,
        "lecture",
        expected_changed_at=observed["changed_at"],
    )

    assert preserved == {
        "changed": True,
        "kinds": ["slides", "media"],
        "changed_at": "2099-01-01T00:00:00+00:00",
    }
    assert harness.source_change(harness.alice, "lecture") == preserved

    cleared = source_materials.clear_source_change(
        user,
        "lecture",
        expected_changed_at=preserved["changed_at"],
    )

    assert cleared == {"changed": False, "kinds": [], "changed_at": None}
    assert harness.source_change(harness.alice, "lecture") == cleared


def test_source_change_read_ignores_a_stale_local_sidecar(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    folder = resolve_user_task_folder(harness.alice, "lecture")
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, SOURCE_CHANGE_FILE), "w", encoding="utf-8") as sidecar:
        json.dump(
            {"changed": True, "kinds": ["slides"], "changed_at": "2026-12-18T00:00:00+00:00"},
            sidecar,
        )
    assert not harness.object_exists(build_s3_key(harness.alice, "lecture", SOURCE_CHANGE_FILE))

    assert harness.source_change(harness.alice, "lecture") == {
        "changed": False,
        "kinds": [],
        "changed_at": None,
    }


# --- Delete, restore, purge -------------------------------------------------------------


def test_delete_moves_material_to_trash_and_restore_brings_it_back(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    deleted = harness.call(harness.alice, "DELETE", f"/lecture/materials/{material_id}")

    assert deleted.status_code == 200, deleted.text
    body = deleted.json()
    assert body["success"] is True
    trash_id = body["trash_id"]
    assert body["source_change"]["changed"] is True
    assert body["source_change"]["kinds"] == ["slides"]
    assert harness.materials(harness.alice, "lecture") == []
    assert not harness.file_exists(harness.alice, "lecture", "slides.pdf")
    entries = harness.trash_entries(harness.alice)
    assert [(entry["kind"], entry["id"], entry["name"]) for entry in entries] == [
        ("material", trash_id, "slides.pdf")
    ]

    restored = harness.html_call(harness.alice, "POST", f"/trash/material/{trash_id}/restore")

    assert restored.status_code == 200, restored.text
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.materials(harness.alice, "lecture")[0]["name"] == "slides.pdf"
    assert harness.trash_entries(harness.alice) == []


def test_delete_rolls_back_when_saving_source_change_fails(harness, monkeypatch):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    def fail(*args, **kwargs):
        raise HTTPException(status_code=503, detail="Failed to save the source-change state")

    monkeypatch.setattr(source_materials, "_record_source_change_locked", fail)
    failed = harness.call(harness.alice, "DELETE", f"/lecture/materials/{material_id}")

    assert failed.status_code == 503
    assert harness.materials(harness.alice, "lecture")[0]["name"] == "slides.pdf"
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.trash_entries(harness.alice) == []
    assert harness.call(harness.alice, "GET", "/lecture/source-change").json()["changed"] is False


def test_delete_rolls_back_when_source_change_raises_a_storage_error(harness, monkeypatch):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]

    def fail(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(source_materials, "_record_source_change_locked", fail)
    failed = harness.call(harness.alice, "DELETE", f"/lecture/materials/{material_id}")

    assert failed.status_code == 503
    assert harness.materials(harness.alice, "lecture")[0]["name"] == "slides.pdf"
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.trash_entries(harness.alice) == []
    assert harness.call(harness.alice, "GET", "/lecture/source-change").json()["changed"] is False


def test_delete_keeps_a_restorable_trash_entry_when_marker_removal_fails(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    material_id = harness.materials(user, "lecture")[0]["id"]

    def fail(*args: Any, **kwargs: Any) -> None:
        raise OSError("unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(source_materials, "_record_source_change_locked", fail)
        patch.setattr(type(source_materials.get_trash_store()), "delete_container", fail)
        failed = harness.call(user, "DELETE", f"/lecture/materials/{material_id}")

    assert failed.status_code == 503
    assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"
    entries = harness.trash_entries(user)
    assert [(entry["kind"], entry["name"]) for entry in entries] == [("material", "slides.pdf")]
    trash_id = entries[0]["id"]
    assert harness.html_call(user, "POST", f"/trash/material/{trash_id}/restore").status_code == 200
    assert harness.trash_entries(user) == []
    assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.source_change(user, "lecture")["kinds"] == ["slides"]


@contextmanager
def _interrupt_material_lock(
    monkeypatch: pytest.MonkeyPatch, failure: str, *, stage: int = 1
) -> Iterator[None]:
    real_lock = source_materials._folder_lock
    calls = 0

    @contextmanager
    def interrupted(username: str, task_folder: str) -> Iterator[None]:
        nonlocal calls
        calls += 1
        if calls == stage and failure == "enter":
            raise RuntimeError("interrupted before taking the lock")
        with real_lock(username, task_folder):
            yield
            if calls == stage and failure == "rollback":
                raise RuntimeError("transaction rolled back")
        if calls == stage and failure == "lost_ack":
            raise RuntimeError("commit acknowledgement lost")

    with monkeypatch.context() as patch:
        patch.setattr(source_materials, "_folder_lock", interrupted)
        yield
    assert calls == stage


@pytest.mark.parametrize(("stage", "failure"), [(1, "rollback"), (1, "lost_ack"), (2, "enter"), (2, "rollback")])
def test_delete_interrupted_at_transaction_boundary(
    harness: Harness, monkeypatch: pytest.MonkeyPatch, stage: int, failure: str
) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    material = harness.materials(user, "lecture")[0]
    path = f"/lecture/materials/{material['id']}"
    with _interrupt_material_lock(monkeypatch, failure, stage=stage):
        response = harness.call(user, "DELETE", path)

    if (stage, failure) != (2, "rollback"):
        assert response.status_code == 503, response.text
        assert harness.materials(user, "lecture") == [material]
        assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"
        (staged_id,) = source_materials._trash_item_ids(user)
        assert [item["id"] for item in harness.trash_entries(user)] == ([] if failure == "rollback" else [staged_id])
        response = harness.call(user, "DELETE", path)
        assert response.json()["trash_id"] == staged_id

    assert response.status_code == 200, response.text
    trash_id = response.json()["trash_id"]
    assert harness.materials(user, "lecture") == []
    assert [item["id"] for item in harness.trash_entries(user)] == [trash_id]
    assert source_materials._trash_item_ids(user) == [trash_id]
    restored = harness.html_call(user, "POST", f"/trash/material/{trash_id}/restore")
    assert restored.status_code == 200, restored.text
    assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"


@pytest.mark.parametrize("failure", ["rollback", "lost_ack"])
def test_restore_interrupted_at_commit(harness: Harness, monkeypatch: pytest.MonkeyPatch, failure: str) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")
    assert harness.call(user, "POST", "/lecture/source-change/dismiss").status_code == 200
    path = f"/trash/material/{trash_id}/restore"

    with _interrupt_material_lock(monkeypatch, failure):
        response = harness.html_call(user, "POST", path)

    assert response.status_code == 503, response.text
    assert [item["id"] for item in harness.trash_entries(user)] == ([trash_id] if failure == "rollback" else [])
    assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"
    assert source_materials._trash_item_ids(user) == [trash_id]
    folder = resolve_user_task_folder(user, "lecture")
    assert list(source_materials.trashed_slide_paths(folder)) == [
        source_materials._trash_file_path(user, trash_id, "slides.pdf")
    ]
    retry = harness.html_call(user, "POST", path)
    assert retry.status_code == 200, retry.text
    assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.trash_entries(user) == []
    assert source_materials._trash_item_ids(user) == []
    assert harness.source_change(user, "lecture")["kinds"] == ["slides"]


def test_restore_retry_keeps_a_new_upload_after_commit_failure(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = harness.alice
    key, _ = harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")
    path = f"/trash/material/{trash_id}/restore"
    with _interrupt_material_lock(monkeypatch, "rollback"):
        assert harness.html_call(user, "POST", path).status_code == 503
    # A cached copy may still match the Trash item after a direct browser upload.
    harness.put_file(user, "lecture", "slides.pdf", b"old-pdf")
    harness.put_staging(key, b"new-pdf")
    assert harness.html_call(user, "POST", path).status_code == 409
    assert harness.read_file(user, "lecture", "slides.pdf") == b"new-pdf"
    assert harness.trash_entries(user)[0]["id"] == trash_id


def test_restore_target_head_failure_preserves_both_files(harness: Harness, monkeypatch: pytest.MonkeyPatch) -> None:
    from botocore.client import BaseClient
    from botocore.exceptions import ClientError

    user = harness.alice
    harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")
    key = build_s3_key(user, "lecture", "slides.pdf")
    harness.put_staging(key, b"new-pdf")
    path = f"/trash/material/{trash_id}/restore"
    call = BaseClient._make_api_call

    def fail_head(client: BaseClient, name: str, params: dict[str, Any]) -> Any:
        if name == "HeadObject" and params.get("Key") == key:
            raise ClientError({"Error": {"Code": "500"}, "ResponseMetadata": {"HTTPStatusCode": 500}}, name)
        return call(client, name, params)

    with monkeypatch.context() as patch:
        patch.setattr(BaseClient, "_make_api_call", fail_head)
        response = harness.html_call(user, "POST", path)

    assert response.status_code == 503, response.text
    assert harness.html_call(user, "POST", path).status_code == 409
    assert harness.read_file(user, "lecture", "slides.pdf") == b"new-pdf"
    assert harness.trash_entries(user)[0]["id"] == trash_id
    assert UniversalFileHandler.read_bytes(source_materials._trash_file_path(user, trash_id, "slides.pdf")) == b"old-pdf"


def test_damaged_trash_metadata_allows_another_deletion_and_note_purge(harness: Harness) -> None:
    user = harness.alice
    _seed_presigned_slides(harness, {"A.pdf": b"first", "B.pdf": b"second"})
    damaged_id = _trash_slide(harness, "A.pdf")
    meta = source_materials._trash_meta_path(user, damaged_id)
    assert UniversalFileHandler.write_file(meta, "{", require_s3_sync=True)

    other_id = _trash_slide(harness, "B.pdf")
    other_file = source_materials._trash_file_path(user, other_id, "B.pdf")
    assert UniversalFileHandler.read_bytes(other_file, strict=True) == b"second"
    assert harness.html_call(user, "DELETE", "/task/lecture").status_code == 200
    purged = harness.html_call(user, "DELETE", "/trash/note/lecture")

    assert purged.status_code == 200, purged.text
    assert UniversalFileHandler.read_bytes(other_file, strict=True) is None
    assert other_id not in {entry["id"] for entry in harness.trash_entries(user)}


def test_unreadable_trash_metadata_defers_restore_and_purge(harness: Harness, failing_storage: Any) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")
    path = f"/trash/material/{trash_id}/restore"
    with failing_storage("GetObject", f"{trash_id}/meta.json"):
        assert harness.html_call(user, "POST", path).status_code == 503
        with pytest.raises(HTTPException) as error:
            source_materials.purge_task_materials(user, user, "lecture")
        assert error.value.status_code == 503
        with pytest.raises(StorageReadError):
            list(source_materials.trashed_slide_paths(resolve_user_task_folder(user, "lecture")))
    assert harness.trash_entries(user)[0]["id"] == trash_id
    assert harness.html_call(user, "POST", path).status_code == 200


def test_restore_slide_preservation_failure_keeps_trash(harness: Harness, failing_storage: Any) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")
    path = f"/trash/material/{trash_id}/restore"
    with failing_storage("GetObject", "/slides_img/pages.input.json"):
        assert harness.html_call(user, "POST", path).status_code == 503
    assert harness.trash_entries(user)[0]["id"] == trash_id
    assert not harness.file_exists(user, "lecture", "slides.pdf")
    assert harness.html_call(user, "POST", path).status_code == 200
    assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"


@pytest.mark.parametrize("outcome", ["present", "missing", "unknown", "comparison_failed"])
def test_delete_source_removal_error(
    harness: Harness, monkeypatch: pytest.MonkeyPatch, outcome: str
) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    material = harness.materials(user, "lecture")[0]
    path = f"/lecture/materials/{material['id']}"
    previous = {"changed": True, "kinds": ["media"], "changed_at": "2026-01-01T00:00:00Z"}
    harness.put_file(user, "lecture", SOURCE_CHANGE_FILE, json.dumps(previous))
    remove = UniversalFileHandler.remove

    def unavailable(path: str, *, strict: bool = False) -> None:
        raise StorageReadError("storage unavailable")

    def comparison_failed(source: str, copy: str) -> bool:
        raise StorageReadError("comparison interrupted")

    def failed_remove(file_path: str, *, strict: bool = False) -> bool:
        assert file_path.endswith("/lecture/slides.pdf") and strict
        if outcome == "missing":
            assert remove(file_path, strict=True)
        if outcome == "unknown":
            patch.setattr(UniversalFileHandler, "get_file_info", unavailable)
        if outcome == "comparison_failed":
            patch.setattr(source_materials, "_matches_staged_source", comparison_failed)
        raise OSError("delete interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(UniversalFileHandler, "remove", failed_remove)
        response = harness.call(user, "DELETE", path)

    if outcome == "missing":
        assert response.status_code == 200
        assert harness.materials(user, "lecture") == []
        assert harness.trash_entries(user)[0]["id"] == response.json()["trash_id"]
        return
    assert response.status_code == 503
    assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"
    if outcome == "present":
        assert harness.source_change(user, "lecture") == previous
        assert harness.trash_entries(user) == []
        assert source_materials._trash_item_ids(user) == []
    else:
        trash_id = harness.trash_entries(user)[0]["id"]
        assert harness.html_call(user, "POST", f"/trash/material/{trash_id}/restore").status_code == 200
        assert harness.trash_entries(user) == []


def test_delete_partially_removed_source_keeps_both_versions(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = harness.alice
    _seed_presigned_slides(harness, {"slides.pdf": b"current-B"})
    legacy_key = f"users/{user}/task/lecture/slides.pdf"
    service = S3Service()
    assert service.put_object_bytes(legacy_key, b"prev-A")
    delete = S3Service.delete_file
    interrupted = False

    def interrupt_once(
        self: S3Service, key: str, bucket_name: str | None = None, *, missing_ok: bool = False
    ) -> bool:
        nonlocal interrupted
        if key == legacy_key and not interrupted:
            interrupted = True
            raise ConnectionResetError("legacy key deletion interrupted")
        return delete(self, key, bucket_name, missing_ok=missing_ok)

    monkeypatch.setattr(S3Service, "delete_file", interrupt_once)
    current_id = _trash_slide(harness, "slides.pdf")
    assert interrupted
    current_copy = source_materials._trash_file_path(user, current_id, "slides.pdf")
    assert UniversalFileHandler.read_bytes(current_copy, strict=True) == b"current-B"
    assert harness.read_file(user, "lecture", "slides.pdf") == b"prev-A"

    restore = f"/trash/material/{current_id}/restore"
    assert harness.html_call(user, "POST", restore).status_code == 409
    assert harness.trash_entries(user)[0]["id"] == current_id
    assert UniversalFileHandler.read_bytes(current_copy, strict=True) == b"current-B"
    assert service.get_object_bytes(legacy_key, strict=True) == b"prev-A"

    previous_id = _trash_slide(harness, "slides.pdf")
    restored = harness.html_call(user, "POST", restore)
    assert restored.status_code == 200, restored.text
    assert harness.read_file(user, "lecture", "slides.pdf") == b"current-B"
    assert [entry["id"] for entry in harness.trash_entries(user)] == [previous_id]
    previous_copy = source_materials._trash_file_path(user, previous_id, "slides.pdf")
    assert UniversalFileHandler.read_bytes(previous_copy, strict=True) == b"prev-A"


def test_delete_interrupted_phase_write_keeps_restorable_copy(harness: Harness, failing_storage: Any) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    with failing_storage("PutObject", "/meta.json", skip=1):
        trash_id = _trash_slide(harness, "slides.pdf")
    folder = resolve_user_task_folder(user, "lecture")
    assert list(source_materials.trashed_slide_paths(folder)) == [
        source_materials._trash_file_path(user, trash_id, "slides.pdf")
    ]
    assert harness.materials(user, "lecture") == []
    assert harness.html_call(user, "POST", f"/trash/material/{trash_id}/restore").status_code == 200
    assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"


def test_delete_separates_new_upload_from_interrupted_deletion(harness: Harness, failing_storage: Any) -> None:
    user = harness.alice
    key, _ = harness.seed_slides_note(user)
    with failing_storage("PutObject", "/meta.json", skip=1):
        old_id = _trash_slide(harness, "slides.pdf")
    harness.put_staging(key, b"new-pdf")
    new_id = _trash_slide(harness, "slides.pdf")
    assert old_id != new_id
    for item_id, body in [(old_id, b"old-pdf"), (new_id, b"new-pdf")]:
        assert UniversalFileHandler.read_bytes(source_materials._trash_file_path(user, item_id, "slides.pdf")) == body


def test_delete_renews_a_claimed_stage(harness: Harness, monkeypatch: pytest.MonkeyPatch) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    path = f"/lecture/materials/{harness.materials(user, 'lecture')[0]['id']}"
    with _interrupt_material_lock(monkeypatch, "enter", stage=2):
        assert harness.call(user, "DELETE", path).status_code == 503
    (claimed,) = source_materials._trash_item_ids(user)
    assert source_materials.get_trash_store().claim_item(user, "material", claimed)
    response = harness.call(user, "DELETE", path)
    assert response.status_code == 200, response.text
    item_id = response.json()["trash_id"]
    assert item_id != claimed
    assert harness.html_call(user, "POST", f"/trash/material/{item_id}/restore").status_code == 200
    assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"


@pytest.mark.parametrize("change", ["replaced", "removed"])
def test_delete_rechecks_source_between_locks(
    harness: Harness, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    user = harness.alice
    key, _ = harness.seed_slides_note(user)
    path = f"/lecture/materials/{harness.materials(user, 'lecture')[0]['id']}"
    real_lock = source_materials._folder_lock

    def fail_change(*args: Any, **kwargs: Any) -> None:
        raise StorageReadError("unavailable")

    @contextmanager
    def interleaved(username: str, task_folder: str) -> Iterator[None]:
        with real_lock(username, task_folder):
            yield
        patch.setattr(source_materials, "_folder_lock", real_lock)
        if change == "replaced":
            harness.put_staging(key, b"new-pdf")
        else:
            source = os.path.join(resolve_user_task_folder(user, "lecture"), "slides.pdf")
            assert UniversalFileHandler.remove(source, strict=True)
            patch.setattr(source_materials, "_record_source_change_locked", fail_change)

    with monkeypatch.context() as patch:
        patch.setattr(source_materials, "_folder_lock", interleaved)
        response = harness.call(user, "DELETE", path)

    if change == "replaced":
        assert response.status_code == 409
        assert harness.read_file(user, "lecture", "slides.pdf") == b"new-pdf"
    (entry,) = harness.trash_entries(user)
    trash_file = source_materials._trash_file_path(user, entry["id"], "slides.pdf")
    assert UniversalFileHandler.read_bytes(trash_file) == b"old-pdf"


def test_delete_interrupted_copy_keeps_original(harness: Harness, monkeypatch: pytest.MonkeyPatch) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    material_id = harness.materials(user, "lecture")[0]["id"]
    copy = source_materials._copy_s3_object

    def truncated(source: str, destination: str) -> bool:
        if "/.trash/" in destination:
            return S3Service().put_object_bytes(destination, b"old")
        return copy(source, destination)

    monkeypatch.setattr(source_materials, "_copy_s3_object", truncated)
    response = harness.call(user, "DELETE", f"/lecture/materials/{material_id}")
    assert response.status_code == 503
    assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"
    assert harness.trash_entries(user) == []
    assert source_materials._trash_item_ids(user) == []


def test_delete_twice_and_a_missing_material_answer_404(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    assert harness.call(harness.alice, "DELETE", f"/lecture/materials/{material_id}").status_code == 200

    again = harness.call(harness.alice, "DELETE", f"/lecture/materials/{material_id}")

    assert again.status_code == 404


def test_other_user_cannot_restore_or_purge_a_trashed_material(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    trash_id = harness.call(harness.alice, "DELETE", f"/lecture/materials/{material_id}").json()["trash_id"]

    assert harness.html_call(harness.bob, "POST", f"/trash/material/{trash_id}/restore").status_code == 404
    assert harness.html_call(harness.bob, "DELETE", f"/trash/material/{trash_id}").status_code == 404
    assert harness.trash_entries(harness.bob) == []
    assert harness.trash_entries(harness.alice)[0]["id"] == trash_id


def test_permanent_delete_removes_the_trashed_material_files(harness):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    trash_id = harness.call(harness.alice, "DELETE", f"/lecture/materials/{material_id}").json()["trash_id"]

    purged = harness.html_call(harness.alice, "DELETE", f"/trash/material/{trash_id}")

    assert purged.status_code == 200, purged.text
    assert harness.trash_entries(harness.alice) == []
    item_dir = os.path.join(get_user_base_dir(harness.alice), ".trash", "materials", trash_id)
    assert not os.path.exists(item_dir)
    assert not S3Service().list_files(prefix=f"users/{harness.alice}/.trash/materials/{trash_id}/")


def test_purging_a_note_removes_its_trashed_materials(harness, scratch_database):
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    trash_id = harness.call(harness.alice, "DELETE", f"/lecture/materials/{material_id}").json()["trash_id"]
    abandoned_key = harness.staging_key(harness.alice, "lecture", material_id, "abandoned.pdf")
    harness.put_staging(abandoned_key, b"abandoned-staging")
    assert harness.html_call(harness.alice, "DELETE", "/task/lecture").status_code == 200
    if harness.kind == "sqlalchemy":
        from app.notes import trash_store

        with trash_store._transaction() as tx:
            tx.execute(
                "UPDATE note_trash SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '8 days' WHERE task_id = :id",
                {"id": "lecture"},
            )
    else:
        with scratch_database.transaction() as tx:
            tx.execute(
                "UPDATE note_trash SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '8 days' WHERE task_id = :id",
                {"id": "lecture"},
            )

    outcome = trash.purge_expired()

    assert (outcome.purged, outcome.failed) == (1, 0)
    assert harness.trash_entries(harness.alice) == []
    assert not os.path.exists(os.path.join(get_user_base_dir(harness.alice), ".trash", "materials", trash_id))
    assert not S3Service().list_files(prefix=f"users/{harness.alice}/.trash/materials/{trash_id}/")
    assert not harness.object_exists(abandoned_key)


def test_purging_an_expired_material_removes_its_files_and_marker(harness, scratch_database):
    from app.notes import trash_store

    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    trash_id = harness.call(harness.alice, "DELETE", f"/lecture/materials/{material_id}").json()["trash_id"]
    if harness.kind == "sqlalchemy":
        with trash_store._transaction() as tx:
            tx.execute(
                "UPDATE artifact_trash SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '8 days' WHERE item_id = :id",
                {"id": trash_id},
            )
    else:
        with scratch_database.transaction() as tx:
            tx.execute(
                "UPDATE artifact_trash SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '8 days' WHERE item_id = :id",
                {"id": trash_id},
            )

    outcome = trash.purge_expired(harness.alice)

    assert (outcome.purged, outcome.failed) == (1, 0)
    assert harness.trash_entries(harness.alice) == []
    assert not S3Service().list_files(prefix=f"users/{harness.alice}/.trash/materials/{trash_id}/")


@pytest.mark.parametrize("body", [b"other-file", b"old-pdf"])
def test_restore_rejects_a_conflicting_file_and_keeps_the_trash_entry(harness: Harness, body: bytes) -> None:
    harness.seed_slides_note(harness.alice, "lecture")
    material_id = harness.materials(harness.alice, "lecture")[0]["id"]
    trash_id = harness.call(harness.alice, "DELETE", f"/lecture/materials/{material_id}").json()["trash_id"]
    harness.put_file(harness.alice, "lecture", "slides.pdf", body)

    response = harness.html_call(harness.alice, "POST", f"/trash/material/{trash_id}/restore")

    assert response.status_code == 409
    assert harness.trash_entries(harness.alice)[0]["id"] == trash_id
    assert harness.read_file(harness.alice, "lecture", "slides.pdf") == body


def _read_state_entries(harness: Harness, user: str, task_folder: str = "lecture") -> list[tuple[str, str]]:
    raw = harness.read_file(user, task_folder, SOURCE_MATERIALS_FILE)
    assert raw is not None
    return [(row["role"], row["relative_path"]) for row in json.loads(raw)["materials"]]


def test_restore_under_a_new_name_when_original_is_occupied(harness: Harness) -> None:
    user = harness.alice
    _, task_row_id = harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")
    assert harness.call(user, "POST", "/lecture/source-change/dismiss").status_code == 200
    harness.put_file(user, "lecture", "slides.pdf", b"new-slides")

    conflict = harness.html_call(user, "POST", f"/trash/material/{trash_id}/restore")

    assert conflict.status_code == 409
    assert conflict.json()["detail"] == "A file with this name already exists in the note"
    restored = harness.html_call(
        user, "POST", f"/trash/material/{trash_id}/restore", json={"name": "slides (2).pdf"}
    )

    assert restored.status_code == 200, restored.text
    assert harness.read_file(user, "lecture", "slides.pdf") == b"new-slides"
    assert harness.read_file(user, "lecture", "slides (2).pdf") == b"old-pdf"
    assert _read_state_entries(harness, user) == [
        ("slides", "slides.pdf"),
        ("slides", "slides (2).pdf"),
    ]
    assert {material["name"] for material in harness.materials(user, "lecture")} == {
        "slides.pdf",
        "slides (2).pdf",
    }
    assert harness.task_inputs(task_row_id)["keys"] == [build_s3_key(user, "lecture", "slides.pdf")]
    assert harness.trash_entries(user) == []
    assert harness.source_change(user, "lecture")["kinds"] == ["slides"]
    workspace = workspace_for_task_folder(resolve_user_task_folder(user, "lecture"))
    head = get_artifact_store().head(workspace, "source.slides", "slides (2).pdf")
    assert head is not None
    assert head.content_ref["size"] == len(b"old-pdf")


def test_restore_under_a_new_name_rejects_an_occupied_new_name(harness: Harness) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")
    harness.put_file(user, "lecture", "slides.pdf", b"occupant")
    harness.put_file(user, "lecture", "slides (2).pdf", b"second-occupant")
    trash_copy = source_materials._trash_file_path(user, trash_id, "slides.pdf")

    blocked = harness.html_call(
        user, "POST", f"/trash/material/{trash_id}/restore", json={"name": "slides (2).pdf"}
    )

    assert blocked.status_code == 409
    assert harness.read_file(user, "lecture", "slides.pdf") == b"occupant"
    assert harness.read_file(user, "lecture", "slides (2).pdf") == b"second-occupant"
    assert UniversalFileHandler.read_bytes(trash_copy) == b"old-pdf"
    assert [entry["id"] for entry in harness.trash_entries(user)] == [trash_id]
    meta = source_materials._read_trash_meta(user, trash_id)
    assert meta is not None
    assert meta["phase"] == "trashed"

    restored = harness.html_call(
        user, "POST", f"/trash/material/{trash_id}/restore", json={"name": "slides (3).pdf"}
    )

    assert restored.status_code == 200, restored.text
    assert harness.read_file(user, "lecture", "slides (3).pdf") == b"old-pdf"
    assert harness.read_file(user, "lecture", "slides (2).pdf") == b"second-occupant"
    assert harness.trash_entries(user) == []


@pytest.mark.parametrize(
    ("name", "detail"),
    [
        ("slides.txt", "The new name must keep the file extension"),
        ("../a.pdf", "Invalid filename"),
        ("pdf_manifest.json", "Reserved filename"),
        ("", "Filename is required"),
    ],
)
def test_restore_rejects_an_invalid_new_name(harness: Harness, name: str, detail: str) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")

    response = harness.html_call(
        user, "POST", f"/trash/material/{trash_id}/restore", json={"name": name}
    )

    assert response.status_code == 400
    assert response.json()["detail"] == detail
    assert not harness.file_exists(user, "lecture", "slides.pdf")
    assert [entry["id"] for entry in harness.trash_entries(user)] == [trash_id]
    assert harness.html_call(user, "POST", f"/trash/material/{trash_id}/restore").status_code == 200


def test_restore_under_a_new_name_rejects_non_materials(harness: Harness) -> None:
    response = harness.html_call(
        harness.alice, "POST", "/trash/note/lecture/restore", json={"name": "x.md"}
    )

    assert response.status_code == 422
    assert response.json()["detail"] == "Only source materials can be restored under a new name"


@pytest.mark.parametrize("failure", ["rollback", "lost_ack"])
@pytest.mark.parametrize("retry_name", [None, "slides (2).pdf", "slides (3).pdf"])
def test_restore_under_a_new_name_resumes_after_interruption(
    harness: Harness,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
    retry_name: str | None,
) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")
    path = f"/trash/material/{trash_id}/restore"

    with _interrupt_material_lock(monkeypatch, failure):
        response = harness.html_call(user, "POST", path, json={"name": "slides (2).pdf"})

    assert response.status_code == 503, response.text
    assert harness.read_file(user, "lecture", "slides (2).pdf") == b"old-pdf"
    if retry_name is None:
        retry = harness.html_call(user, "POST", path)
    else:
        retry = harness.html_call(user, "POST", path, json={"name": retry_name})

    assert retry.status_code == 200, retry.text
    assert harness.read_file(user, "lecture", "slides (2).pdf") == b"old-pdf"
    assert not harness.file_exists(user, "lecture", "slides.pdf")
    if retry_name not in (None, "slides (2).pdf"):
        assert not harness.file_exists(user, "lecture", retry_name)
    assert [material["name"] for material in harness.materials(user, "lecture")] == ["slides (2).pdf"]
    assert harness.trash_entries(user) == []
    assert source_materials._trash_item_ids(user) == []


def test_restore_under_a_new_name_retries_after_state_write_failure(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")
    assert harness.call(user, "POST", "/lecture/source-change/dismiss").status_code == 200
    harness.put_file(user, "lecture", "slides.pdf", b"occupant")
    write_state = source_materials_state.write_state
    failures = 0

    def fail_once(*args: Any, **kwargs: Any) -> bool:
        nonlocal failures
        failures += 1
        if failures == 1:
            return False
        return write_state(*args, **kwargs)

    monkeypatch.setattr(source_materials_state, "write_state", fail_once)
    path = f"/trash/material/{trash_id}/restore"
    failed = harness.html_call(user, "POST", path, json={"name": "slides (2).pdf"})

    assert failed.status_code == 503, failed.text
    assert [entry["id"] for entry in harness.trash_entries(user)] == [trash_id]
    assert harness.source_change(user, "lecture")["changed"] is False
    assert _read_state_entries(harness, user) == [("slides", "slides.pdf")]

    retry = harness.html_call(user, "POST", path, json={"name": "slides (2).pdf"})

    assert retry.status_code == 200, retry.text
    assert harness.read_file(user, "lecture", "slides (2).pdf") == b"old-pdf"
    assert harness.read_file(user, "lecture", "slides.pdf") == b"occupant"
    assert _read_state_entries(harness, user) == [
        ("slides", "slides.pdf"),
        ("slides", "slides (2).pdf"),
    ]
    assert harness.trash_entries(user) == []


def test_restore_under_the_original_name_relists_the_material_after_the_name_was_reused(
    harness: Harness,
) -> None:
    user = harness.alice
    workspace = _seed_presigned_slides(harness, {"A.pdf": b"old-pdf", "B.pdf": b"other-pdf"})
    trash_id = _trash_slide(harness, "A.pdf")
    b_material = next(item for item in harness.materials(user, "lecture") if item["name"] == "B.pdf")
    assert harness.replace_staged(user, "lecture", b_material["id"], "A.pdf", b"new-a").status_code == 200
    a_material = next(item for item in harness.materials(user, "lecture") if item["name"] == "A.pdf")
    assert harness.replace_staged(user, "lecture", a_material["id"], "C.pdf", b"new-c").status_code == 200

    restored = harness.html_call(user, "POST", f"/trash/material/{trash_id}/restore")

    assert restored.status_code == 200, restored.text
    assert harness.read_file(user, "lecture", "A.pdf") == b"old-pdf"
    assert {material["name"] for material in harness.materials(user, "lecture")} == {"A.pdf", "C.pdf"}
    entries = _read_state_entries(harness, user)
    assert sorted(entries) == [("slides", "A.pdf"), ("slides", "C.pdf")]
    assert len(entries) == 2
    assert harness.trash_entries(user) == []
    head = get_artifact_store().head(workspace, "source.slides", "A.pdf")
    assert head is not None
    assert head.content_ref["size"] == len(b"old-pdf")


def test_restore_relists_a_material_whose_name_a_renamed_restore_had_used(harness: Harness) -> None:
    user = harness.alice
    _seed_presigned_slides(
        harness, {"A.pdf": b"a-bytes", "A (2).pdf": b"a2-bytes", "B.pdf": b"b-bytes"}
    )
    first_trash_id = _trash_slide(harness, "A.pdf")
    second_trash_id = _trash_slide(harness, "A (2).pdf")
    b_material = next(item for item in harness.materials(user, "lecture") if item["name"] == "B.pdf")
    assert harness.replace_staged(user, "lecture", b_material["id"], "A.pdf", b"new-a").status_code == 200
    assert (
        harness.html_call(
            user,
            "POST",
            f"/trash/material/{first_trash_id}/restore",
            json={"name": "A (2).pdf"},
        ).status_code
        == 200
    )
    renamed_material = next(item for item in harness.materials(user, "lecture") if item["name"] == "A (2).pdf")
    assert (
        harness.replace_staged(user, "lecture", renamed_material["id"], "C.pdf", b"new-c").status_code
        == 200
    )

    restored = harness.html_call(user, "POST", f"/trash/material/{second_trash_id}/restore")

    assert restored.status_code == 200, restored.text
    assert harness.read_file(user, "lecture", "A.pdf") == b"new-a"
    assert harness.read_file(user, "lecture", "A (2).pdf") == b"a2-bytes"
    assert harness.read_file(user, "lecture", "C.pdf") == b"new-c"
    assert {material["name"] for material in harness.materials(user, "lecture")} == {
        "A.pdf",
        "A (2).pdf",
        "C.pdf",
    }
    assert sorted(_read_state_entries(harness, user)) == [
        ("slides", "A (2).pdf"),
        ("slides", "A.pdf"),
        ("slides", "C.pdf"),
    ]
    assert harness.trash_entries(user) == []


def test_restore_under_the_original_name_retries_after_state_write_failure(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = harness.alice
    _seed_presigned_slides(harness, {"A.pdf": b"old-pdf", "B.pdf": b"other-pdf"})
    trash_id = _trash_slide(harness, "A.pdf")
    b_material = next(item for item in harness.materials(user, "lecture") if item["name"] == "B.pdf")
    assert harness.replace_staged(user, "lecture", b_material["id"], "A.pdf", b"new-a").status_code == 200
    a_material = next(item for item in harness.materials(user, "lecture") if item["name"] == "A.pdf")
    assert harness.replace_staged(user, "lecture", a_material["id"], "C.pdf", b"new-c").status_code == 200
    write_state = source_materials_state.write_state
    failures = 0

    def fail_once(*args: Any, **kwargs: Any) -> bool:
        nonlocal failures
        failures += 1
        if failures == 1:
            return False
        return write_state(*args, **kwargs)

    monkeypatch.setattr(source_materials_state, "write_state", fail_once)
    path = f"/trash/material/{trash_id}/restore"
    failed = harness.html_call(user, "POST", path)

    assert failed.status_code == 503, failed.text
    assert [entry["id"] for entry in harness.trash_entries(user)] == [trash_id]

    retry = harness.html_call(user, "POST", path)

    assert retry.status_code == 200, retry.text
    assert harness.read_file(user, "lecture", "A.pdf") == b"old-pdf"
    assert {material["name"] for material in harness.materials(user, "lecture")} == {"A.pdf", "C.pdf"}
    assert harness.trash_entries(user) == []


def test_restore_under_the_original_name_keeps_the_state_file_unchanged(harness: Harness) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")
    before = harness.read_file(user, "lecture", SOURCE_MATERIALS_FILE)
    assert before is not None

    restored = harness.html_call(user, "POST", f"/trash/material/{trash_id}/restore")

    assert restored.status_code == 200, restored.text
    assert harness.read_file(user, "lecture", SOURCE_MATERIALS_FILE) == before
    assert [material["name"] for material in harness.materials(user, "lecture")] == ["slides.pdf"]
    assert harness.trash_entries(user) == []


def test_restored_new_name_stays_listed_when_another_material_takes_a_trashed_name(harness: Harness) -> None:
    user = harness.alice
    harness.put_note(user, "lecture")
    keys = [harness.put_file(user, "lecture", name, name.encode()) for name in ("slides.pdf", "second.pdf")]
    harness.add_input_task(user, "lecture", {"keys": keys})
    trash_id = _trash_slide(harness, "slides.pdf")
    harness.put_file(user, "lecture", "slides.pdf", b"occupant")
    path = f"/trash/material/{trash_id}/restore"
    assert harness.html_call(user, "POST", path, json={"name": "slides (2).pdf"}).status_code == 200
    _trash_slide(harness, "slides.pdf")
    second = next(item for item in harness.materials(user, "lecture") if item["name"] == "second.pdf")

    replaced = harness.replace_staged(user, "lecture", second["id"], "slides.pdf", b"third")

    assert replaced.status_code == 200, replaced.text
    assert sorted(_read_state_entries(harness, user)) == [("slides", "slides (2).pdf"), ("slides", "slides.pdf")]
    assert {item["name"] for item in harness.materials(user, "lecture")} == {"slides.pdf", "slides (2).pdf"}


def test_restored_new_name_can_be_deleted_and_restored_again(harness: Harness) -> None:
    user = harness.alice
    harness.seed_slides_note(user)
    trash_id = _trash_slide(harness, "slides.pdf")
    harness.put_file(user, "lecture", "slides.pdf", b"occupant")
    assert (
        harness.html_call(
            user, "POST", f"/trash/material/{trash_id}/restore", json={"name": "slides (2).pdf"}
        ).status_code
        == 200
    )
    restored_material = next(
        material for material in harness.materials(user, "lecture") if material["name"] == "slides (2).pdf"
    )

    deleted = harness.call(user, "DELETE", f"/lecture/materials/{restored_material['id']}")

    assert deleted.status_code == 200, deleted.text
    second_trash_id = deleted.json()["trash_id"]
    assert not harness.file_exists(user, "lecture", "slides (2).pdf")
    assert harness.read_file(user, "lecture", "slides.pdf") == b"occupant"
    restored = harness.html_call(user, "POST", f"/trash/material/{second_trash_id}/restore")

    assert restored.status_code == 200, restored.text
    assert harness.read_file(user, "lecture", "slides (2).pdf") == b"old-pdf"
    assert {material["name"] for material in harness.materials(user, "lecture")} == {
        "slides.pdf",
        "slides (2).pdf",
    }
    assert harness.trash_entries(user) == []


# --- Roles and fallback ----------------------------------------------------------------


def test_recording_and_subtitle_materials_belong_to_the_media_kind(harness):
    media_key, subtitle_key, task_row_id = harness.seed_recording_note(harness.alice, "recording")
    materials = harness.materials(harness.alice, "recording")
    assert [(m["name"], m["role"], m["kind"]) for m in materials] == [
        ("lecture.mp4", "media", "media"),
        ("lecture.srt", "subtitle", "media"),
    ]
    subtitle = next(m for m in materials if m["role"] == "subtitle")
    old_key = subtitle_key

    replaced = harness.replace_staged(harness.alice, "recording", subtitle["id"], "lecture.vtt", b"WEBVTT\n")

    assert replaced.status_code == 200, replaced.text
    assert harness.task_inputs(task_row_id)["file_key"] == media_key
    assert harness.task_inputs(task_row_id)["subtitle_key"] == build_s3_key(
        harness.alice, "recording", "lecture.vtt"
    )
    assert old_key != build_s3_key(harness.alice, "recording", "lecture.vtt")

    deleted = harness.call(harness.alice, "DELETE", f"/recording/materials/{subtitle['id']}")
    assert deleted.status_code == 404  # subtitle id changed after the replacement
    new_subtitle = next(m for m in harness.materials(harness.alice, "recording") if m["role"] == "subtitle")
    deleted = harness.call(harness.alice, "DELETE", f"/recording/materials/{new_subtitle['id']}")
    assert deleted.status_code == 200
    assert deleted.json()["source_change"]["kinds"] == ["media"]


def test_note_without_task_inputs_migrates_file_classification_once(harness):
    harness.put_note(harness.alice, "legacy")
    harness.put_file(harness.alice, "legacy", "slides.pdf", b"pdf")
    staging_shaped_name = "a" * 24 + "-1700000000000.pdf"
    harness.put_file(harness.alice, "legacy", staging_shaped_name, b"real-material")
    harness.put_file(harness.alice, "legacy", "lecture.mp4", b"video")
    harness.put_file(harness.alice, "legacy", "lecture.mp3", b"derived-audio")
    harness.put_file(harness.alice, "legacy", "transcription.vtt", b"WEBVTT")
    manifest = {
        "abcd1234": {"original_name": "slides.pdf", "hash_name": "abcd1234.pdf", "pages": 1}
    }
    harness.put_file(harness.alice, "legacy", "pdf_manifest.json", json.dumps(manifest))
    harness.put_file(harness.alice, "legacy", "abcd1234.pdf", b"hash-copy")

    materials = harness.materials(harness.alice, "legacy")

    assert [(m["name"], m["role"], m["kind"]) for m in materials] == [
        (staging_shaped_name, "slides", "slides"),
        ("slides.pdf", "slides", "slides"),
        ("lecture.mp4", "media", "media"),
    ]
    assert harness.file_exists(harness.alice, "legacy", SOURCE_MATERIALS_FILE)
    stored = json.loads(harness.read_file(harness.alice, "legacy", SOURCE_MATERIALS_FILE))
    assert [row["relative_path"] for row in stored["materials"]] == [
        staging_shaped_name,
        "lecture.mp4",
        "slides.pdf",
    ]

    # The state file is the one-time migration marker; later files do not reclassify the note.
    harness.put_file(harness.alice, "legacy", "late.pdf", b"late")
    assert harness.materials(harness.alice, "legacy") == materials


def test_note_with_synced_pdf_manifest_migrates_the_current_pdf_source(harness):
    harness.put_note(harness.alice, "synced")
    harness.put_file(harness.alice, "synced", "slides.pdf", b"current-pdf")
    manifest = {
        "e3b0c442": {"original_name": "slides.pdf", "hash_name": "slides.pdf", "pages": 2}
    }
    harness.put_file(harness.alice, "synced", "pdf_manifest.json", json.dumps(manifest))

    materials = harness.materials(harness.alice, "synced")

    assert [(m["name"], m["role"]) for m in materials] == [("slides.pdf", "slides")]
    stored = json.loads(harness.read_file(harness.alice, "synced", SOURCE_MATERIALS_FILE))
    assert stored["materials"][0]["relative_path"] == "slides.pdf"


def test_task_inputs_with_legacy_storage_prefix_migrate_to_material_state(harness):
    harness.put_note(harness.alice, "legacy-prefix")
    harness.put_file(harness.alice, "legacy-prefix", "slides.pdf", b"old-pdf")
    legacy_key = f"users/{harness.alice}/task/legacy-prefix/slides.pdf"
    task_row_id = harness.add_input_task(harness.alice, "legacy-prefix", {"keys": [legacy_key]})

    materials = harness.materials(harness.alice, "legacy-prefix")

    assert [(m["name"], m["role"]) for m in materials] == [("slides.pdf", "slides")]
    stored = json.loads(harness.read_file(harness.alice, "legacy-prefix", SOURCE_MATERIALS_FILE))
    assert stored["materials"][0]["keys"] == [legacy_key]
    material_id = materials[0]["id"]

    replaced = harness.replace_staged(
        harness.alice, "legacy-prefix", material_id, "slides.pdf", b"new-pdf"
    )

    assert replaced.status_code == 200, replaced.text
    new_key = build_s3_key(harness.alice, "legacy-prefix", "slides.pdf")
    assert harness.task_inputs(task_row_id)["keys"] == [new_key]
    stored = json.loads(harness.read_file(harness.alice, "legacy-prefix", SOURCE_MATERIALS_FILE))
    assert stored["materials"][0]["keys"] == [new_key]


def test_listed_materials_include_a_recording_added_later(harness):
    user = harness.alice
    harness.seed_slides_note(user, "lecture")
    harness.materials(user, "lecture")
    recording_key = harness.put_file(user, "lecture", "supplement.mp3", b"audio")
    harness.add_input_task(user, "lecture", {"file_key": recording_key}, task_type=TaskType.RECORDING)

    listed = harness.materials(user, "lecture")

    assert [(m["name"], m["role"]) for m in listed] == [
        ("slides.pdf", "slides"),
        ("supplement.mp3", "media"),
    ]
    assert _read_state_entries(harness, user) == [("slides", "slides.pdf"), ("media", "supplement.mp3")]
    folder = resolve_user_task_folder(user, "lecture")
    context = load_regeneration_context(str(folder), user, user)
    assert context.recording.media_key == recording_key


def test_supplemented_recording_pairs_only_with_its_own_subtitles(harness):
    user = harness.alice
    harness.put_note(user, "lecture")
    old_media = harness.put_file(user, "lecture", "old.mp3", b"old-audio")
    old_subtitle = harness.put_file(user, "lecture", "old.srt", b"1\n00:00:00,000 --> 00:00:01,000\nHi\n")
    harness.add_input_task(
        user,
        "lecture",
        {"file_key": old_media, "subtitle_key": old_subtitle},
        task_type=TaskType.RECORDING,
    )
    harness.materials(user, "lecture")
    new_media = harness.put_file(user, "lecture", "new.mp3", b"new-audio")
    harness.add_input_task(user, "lecture", {"file_key": new_media}, task_type=TaskType.RECORDING)
    folder = resolve_user_task_folder(user, "lecture")

    current = load_regeneration_context(str(folder), user, user).recording

    assert os.path.basename(current.media_file or "") == "new.mp3"
    assert current.subtitle_file is None

    assert UniversalFileHandler.remove(os.path.join(folder, "new.mp3"), strict=True)

    fallback = load_regeneration_context(str(folder), user, user).recording

    assert os.path.basename(fallback.media_file or "") == "old.mp3"
    assert os.path.basename(fallback.subtitle_file or "") == "old.srt"


def test_recording_whose_file_is_gone_is_not_supplemented(harness):
    user = harness.alice
    harness.seed_slides_note(user, "lecture")
    harness.materials(user, "lecture")
    missing_key = build_s3_key(user, "lecture", "missing.mp3")
    harness.add_input_task(user, "lecture", {"file_key": missing_key}, task_type=TaskType.RECORDING)

    listed = harness.materials(user, "lecture")

    assert [(m["name"], m["role"]) for m in listed] == [("slides.pdf", "slides")]
    assert _read_state_entries(harness, user) == [("slides", "slides.pdf")]


_MANIFEST_URL = "/task/lecture/pdf-manifest"
_MANIFEST = {"abcd1234": {"original_name": "slides.pdf", "hash_name": "abcd1234.pdf", "pages": 2}}


@pytest.fixture(params=["local", "object"])
def manifest_file(request, harness, monkeypatch):
    harness.put_note(harness.alice, "lecture")
    path = Path(resolve_user_task_folder(harness.alice, "lecture"), "pdf_manifest.json")
    if request.param == "local":
        monkeypatch.setattr("app.shared.storage_utils.use_object_storage", lambda: False)
        monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)

        def write(body):
            path.write_bytes(body)
    else:
        def write(body):
            harness.put_file(harness.alice, "lecture", path.name, body)
            path.unlink()
    return path, write, request.param


def test_missing_pdf_manifest_is_empty(harness, manifest_file):
    response = harness.html_call(harness.alice, "GET", _MANIFEST_URL)
    assert response.status_code == 200
    assert response.json() == {}


@pytest.mark.parametrize(
    "entry",
    [
        {"aliases": "abcd1234"},
        {"original_name": None},
        {"hash_name": 123},
        {"pages": -1},
        {"pages": True},
        {"pages": 2.0},
    ],
)
def test_invalid_pdf_manifest_field_is_damage(entry):
    with pytest.raises(PdfManifestDamaged):
        parse_pdf_manifest(json.dumps({"abcd1234": entry}))


def test_optional_pdf_manifest_fields_preserve_legacy_entries():
    manifest = {
        "11111111": {},
        "22222222": {"original_name": "slides.pdf", "hash_name": "22222222.pdf", "pages": 0},
        "33333333": {"original_name": "new.pdf", "hash_name": "new.pdf", "pages": 2, "aliases": ["44444444"]},
    }
    assert parse_pdf_manifest(json.dumps(manifest)) == manifest


@pytest.mark.parametrize(
    "body",
    [
        b"broken",
        b"\xff",
        b"",
        b"[]",
        b'{"first": {}, "second": null}',
        b'{"x":{"pages":NaN}}',
        b'{"x":{"aliases":[null]}}',
    ],
)
def test_damaged_pdf_manifest_reports_recovery(harness, manifest_file, body):
    _, write, _ = manifest_file
    write(body)
    response = harness.html_call(harness.alice, "GET", _MANIFEST_URL)
    assert response.status_code == 503
    assert response.json()["detail"] == "The PDF list of this note is damaged. Regenerate its slides to rebuild it."
    write(json.dumps(_MANIFEST).encode())
    retry = harness.html_call(harness.alice, "GET", _MANIFEST_URL)
    assert retry.status_code == 200
    assert retry.json() == _MANIFEST


def test_unreadable_pdf_manifest_can_be_retried(harness, manifest_file, failing_storage):
    path, write, storage = manifest_file
    if storage == "local":
        path.mkdir()
        response = harness.html_call(harness.alice, "GET", _MANIFEST_URL)
        path.rmdir()
        write(json.dumps(_MANIFEST).encode())
    else:
        write(json.dumps(_MANIFEST).encode())
        with failing_storage("GetObject", "lecture/pdf_manifest.json"):
            response = harness.html_call(harness.alice, "GET", _MANIFEST_URL)
    assert response.status_code == 503
    assert response.json()["detail"] == "Could not read pdf_manifest.json; try again later"
    retry = harness.html_call(harness.alice, "GET", _MANIFEST_URL)
    assert retry.status_code == 200
    assert retry.json() == _MANIFEST


@pytest.mark.parametrize("name", ["slides_img/all_pages.json", "frames/all_pages.json", "slides.pdf"])
def test_export_asset_storage_failure_is_retryable(harness, failing_storage, name):
    with failing_storage("GetObject", f"lecture/{name}"):
        response = harness.html_call(harness.alice, "GET", f"/task/lecture/file/{name}")
    assert response.status_code == 503


@pytest.mark.parametrize(("name", "status"), [("slides_img/all_pages.json", 200), ("slides.pdf", 404)])
def test_export_asset_missing(harness, name, status):
    response = harness.html_call(harness.alice, "GET", f"/task/lecture/file/{name}")
    assert response.status_code == status
    if status == 200:
        assert response.json() == {}


def test_unreadable_manifest_keeps_shared_note_and_version(harness, failing_storage):
    user = harness.alice
    task = uuid.uuid4().hex
    body = '<div data-shared-media-placeholder="" data-kind="pdf" data-source-path="slides_img/page.png"></div>'
    harness.add_shared_note_task(user, task)
    harness.put_note(user, task, body)
    harness.put_file(user, task, ".note_version", "4")
    harness.put_file(user, task, "slides_img/page.png")
    key = harness.put_file(user, task, "pdf_manifest.json", "{}")
    with failing_storage("GetObject", key):
        response = harness.html_call(user, "POST", f"/task/{task}/shared-media/rebuild")
    assert response.status_code == 503
    assert harness.read_file(user, task, "note.md") == body.encode()
    assert harness.read_file(user, task, ".note_version") == b"4"


def test_unreadable_manifest_defers_material_migration(harness, failing_storage):
    user = harness.alice
    harness.put_note(user, "lecture")
    harness.put_file(user, "lecture", "slides.pdf")
    harness.put_file(user, "lecture", "abcd1234.pdf")
    key = harness.put_file(user, "lecture", "pdf_manifest.json", json.dumps(_MANIFEST))
    with failing_storage("GetObject", key):
        response = harness.call(user, "GET", "/materials")
    assert response.status_code == 503
    assert not harness.file_exists(user, "lecture", SOURCE_MATERIALS_FILE)
    assert [m["name"] for m in harness.materials(user, "lecture")] == ["slides.pdf"]


def test_damaged_manifest_migrates_only_original_pdfs(harness):
    user = harness.alice
    harness.put_note(user, "lecture")
    for name in ("Slides.PDF", "deadbeef.pdf", hashlib.sha256(b"Slides.PDF").hexdigest()[:8] + ".pdf"):
        harness.put_file(user, "lecture", name)
    harness.put_file(user, "lecture", "pdf_manifest.json", b"\xff")
    assert {m["name"] for m in harness.materials(user, "lecture")} == {"Slides.PDF", "deadbeef.pdf"}


@pytest.mark.parametrize("target", ["slides.pdf", "new.pdf"])
def test_unreadable_manifest_stops_replacement_before_any_write(harness, failing_storage, target):
    user = harness.alice
    original, row = harness.seed_slides_note(user)
    material, = harness.materials(user, "lecture")
    state = harness.read_file(user, "lecture", SOURCE_MATERIALS_FILE)
    key = harness.put_file(user, "lecture", "pdf_manifest.json", json.dumps(_MANIFEST))
    workspace = workspace_for_task_folder(resolve_user_task_folder(user, "lecture"))
    heads = get_artifact_store().list_heads(workspace)
    with failing_storage("GetObject", key):
        response = harness.replace_staged(user, "lecture", material["id"], target)
    assert response.status_code == 503
    assert harness.read_file(user, "lecture", "slides.pdf") == b"old-pdf"
    assert not harness.file_exists(user, "lecture", "new.pdf")
    assert harness.object_exists(harness.staging_key(user, "lecture", material["id"], target))
    assert harness.task_inputs(row) == {"keys": [original]}
    assert harness.read_file(user, "lecture", SOURCE_MATERIALS_FILE) == state
    assert not harness.file_exists(user, "lecture", SOURCE_CHANGE_FILE)
    assert get_artifact_store().list_heads(workspace) == heads


def test_unreadable_manifest_stops_sync(harness, failing_storage):
    raw = json.dumps(_MANIFEST).encode()
    key = harness.put_file(harness.alice, "lecture", "pdf_manifest.json", raw)
    folder = resolve_user_task_folder(harness.alice, "lecture")
    with failing_storage("GetObject", key), pytest.raises(StorageReadError):
        source_materials_state.sync_pdf_manifest(folder, [])
    assert harness.read_file(harness.alice, "lecture", "pdf_manifest.json") == raw


@pytest.mark.parametrize("raw", [b"\xff", b"{", b""])
def test_damaged_manifest_is_rebuilt_by_sync(harness, raw):
    harness.put_file(harness.alice, "lecture", "pdf_manifest.json", raw)
    folder = resolve_user_task_folder(harness.alice, "lecture")
    source_materials_state.sync_pdf_manifest(folder, [("slides.pdf", "slides.pdf")])
    manifest = json.loads(harness.read_file(harness.alice, "lecture", "pdf_manifest.json"))
    assert [entry["original_name"] for entry in manifest.values()] == ["slides.pdf"]


def test_failed_manifest_sync_restores_original_bytes(harness, monkeypatch):
    raw = b"\xff\r\n"
    harness.put_file(harness.alice, "lecture", "pdf_manifest.json", raw)
    folder = resolve_user_task_folder(harness.alice, "lecture")

    def fail_write(path, *_args, **_kwargs):
        assert UniversalFileHandler.write_bytes(path, b"partial", require_s3_sync=True)
        return False

    monkeypatch.setattr(UniversalFileHandler, "write_file", fail_write)
    with pytest.raises(RuntimeError, match="Could not store pdf_manifest"):
        source_materials_state.sync_pdf_manifest(folder, [])
    assert harness.read_file(harness.alice, "lecture", "pdf_manifest.json") == raw


def test_unreadable_manifest_stops_legacy_registration(harness, failing_storage):
    user = harness.alice
    folder = resolve_user_task_folder(user, "lecture")
    harness.put_file(user, "lecture", "slides.pdf")
    harness.put_file(user, "lecture", "abcd1234.pdf")
    key = harness.put_file(user, "lecture", "pdf_manifest.json", json.dumps(_MANIFEST))
    with failing_storage("GetObject", key), pytest.raises(StorageReadError):
        ensure_task_artifacts(folder)
    assert not get_artifact_store().list_heads(workspace_for_task_folder(folder))


def test_manifest_failure_after_legacy_lookup_leaves_migration_pending(harness, failing_storage):
    user = harness.alice
    harness.seed_slides_note(user)
    key = harness.put_file(user, "lecture", "pdf_manifest.json", json.dumps(_MANIFEST))
    material_id = hashlib.sha256(b"slides:slides.pdf").hexdigest()[:24]
    with failing_storage("GetObject", key, skip=1):
        response = harness.replace_staged(user, "lecture", material_id, "new.pdf")
    assert not harness.file_exists(user, "lecture", SOURCE_MATERIALS_FILE)
    assert response.status_code == 503


def test_damaged_manifest_allows_pdf_replacement_by_original_name(harness):
    user = harness.alice
    harness.seed_slides_note(user)
    harness.put_file(user, "lecture", "pdf_manifest.json", b"\xff")
    material, = harness.materials(user, "lecture")
    response = harness.replace_staged(user, "lecture", material["id"], "new.pdf")
    assert response.status_code == 200
    folder = resolve_user_task_folder(user, "lecture")
    assert source_materials_state.read_pdf_hash_aliases(folder) == {
        pdf_hash_for_name("slides.pdf"): pdf_hash_for_name("new.pdf")
    }


def test_failed_manifest_upload_keeps_the_only_local_copy(harness, failing_storage):
    folder = resolve_user_task_folder(harness.alice, "lecture")
    path = Path(folder, "pdf_manifest.json")
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = b"\xff\r\n"
    path.write_bytes(raw)
    with failing_storage("PutObject", "lecture/pdf_manifest.json"), pytest.raises(RuntimeError):
        source_materials_state.sync_pdf_manifest(folder, [])
    assert path.read_bytes() == raw


@pytest.mark.parametrize("include_original", [True, False])
def test_damaged_manifest_resolves_legacy_input_copies_to_original(harness, include_original):
    user = harness.alice
    harness.put_note(user, "lecture")
    original = harness.put_file(user, "lecture", "Slides.PDF")
    copy = harness.put_file(user, "lecture", pdf_hash_for_name("Slides.PDF") + ".pdf")
    harness.put_file(user, "lecture", "pdf_manifest.json", b"{")
    harness.add_input_task(user, "lecture", {"keys": [copy, original] if include_original else [copy]})
    assert [m["name"] for m in harness.materials(user, "lecture")] == ["Slides.PDF"]
    stored = json.loads(harness.read_file(user, "lecture", SOURCE_MATERIALS_FILE))
    entry, = stored["materials"]
    assert entry["relative_path"] == "Slides.PDF"
    assert entry["keys"] == [original, copy]


def test_damaged_manifest_replacement_keeps_one_input_in_slide_order(harness):
    user = harness.alice
    harness.put_note(user, "lecture")
    first, original, copy, last = [
        harness.put_file(user, "lecture", name)
        for name in ("first.pdf", "slides.pdf", pdf_hash_for_name("slides.pdf") + ".pdf", "last.pdf")
    ]
    harness.put_file(user, "lecture", "pdf_manifest.json", b"{")
    row = harness.add_input_task(user, "lecture", {"keys": [first, copy, last, original]})
    material = next(m for m in harness.materials(user, "lecture") if m["name"] == "slides.pdf")
    response = harness.replace_staged(user, "lecture", material["id"], "new.pdf")
    assert response.status_code == 200
    assert harness.task_inputs(row)["keys"] == [first, build_s3_key(user, "lecture", "new.pdf"), last]
