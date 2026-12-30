"""Notes and papers are separate subsystems: each list, search and access path sees only its own documents.

Runs on both persistence backends (SQLAlchemy and the RDS Data API SQL on a scratch Postgres),
with real note and paper storage in the isolated object storage and local data directory.
"""

from __future__ import annotations

import json
import shutil
import uuid
from io import BytesIO

import pytest
from fastapi import Request
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlmodel import Session

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.unfinished_folders import task_folder_inventory
from app.main import app
from app.notes import routes as note_routes
from app.notes import search_index, trash
from app.paper_reader.translation_service import write_translation_store
from app.persistence import courses as data_api_courses
from app.persistence import task_jobs as data_api_tasks
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_base_dir, resolve_user_task_folder
from tests.notes.data_api_scratch import scratch_database as scratch_database_context
from tests.paper_reader.conftest import mineru_payload, upload_paper

NOTE_TEXT = "# Lecture Notes\n\nNote-only needle alpha."
LEGACY_TEXT = "# Legacy Markdown Note\n\nLegacy-only needle gamma."
PAPER_TEXT = "Paper-only needle beta."


@pytest.fixture(scope="module")
def scratch_database():
    tables = "courses, task_jobs, note_trash, note_search_documents, note_search_states"
    with scratch_database_context("test_separation_data_api", tables) as database:
        yield database


def _remove_namespace(username: str) -> None:
    service = S3Service()
    for obj in service.list_files(prefix=f"users/{username}/"):
        service.delete_file(obj["name"])
    shutil.rmtree(get_user_base_dir(username), ignore_errors=True)


class Harness:
    def __init__(self, kind: str, alice: str, bob: str):
        self.kind = kind
        self.alice = alice
        self.bob = bob
        self.client = TestClient(app)

    def call(self, user: str, method: str, path: str, **kwargs):
        return self.client.request(method, path, headers={"x-test-user": user}, **kwargs)

    def notes(self, user: str) -> list[dict]:
        response = self.call(user, "GET", "/api/html_notes/list")
        assert response.status_code == 200, response.text
        return response.json()

    def papers(self, user: str) -> list[dict]:
        response = self.call(user, "GET", "/api/paper_reader/list")
        assert response.status_code == 200, response.text
        return response.json()

    def put_note(self, user: str, task_id: str, markdown: str) -> None:
        path = f"{resolve_user_task_folder(user, task_id)}/note.md"
        assert UniversalFileHandler.write_file(path, markdown, require_s3_sync=True)

    def upload_paper(self, user: str, name: str = "Separated Paper") -> str:
        stem = name.lower().replace(" ", "-")
        response = self.call(
            user,
            "POST",
            "/api/paper_reader/upload",
            data={"display_name": name},
            files={
                "pdf_file": (f"{stem}.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
                "json_file": (
                    f"{stem}.json",
                    BytesIO(json.dumps(mineru_payload(PAPER_TEXT)).encode("utf-8")),
                    "application/json",
                ),
            },
        )
        assert response.status_code == 200, response.text
        return response.json()["task_id"]

    def search(self, user: str, query: str, **params) -> list[dict]:
        response = self.call(
            user, "GET", "/api/html_notes/search", params={"q": query, "scope": "all", **params}
        )
        assert response.status_code == 200, response.text
        return response.json()["results"]

    def create_course(self, user: str, name: str = "Separated Course") -> str:
        response = self.call(user, "POST", "/api/html_notes/courses/", json={"name": name})
        assert response.status_code == 201, response.text
        return response.json()["id"]


@pytest.fixture(params=["sqlalchemy", "data_api"])
def harness(request, monkeypatch, scratch_database):
    alice = f"sep_alice_{uuid.uuid4().hex[:8]}"
    bob = f"sep_bob_{uuid.uuid4().hex[:8]}"
    users = (alice, bob)

    def fake_current_user(request: Request) -> CurrentUser:
        clerk_user_id = request.headers["x-test-user"]
        return CurrentUser(clerk_user_id=clerk_user_id, username=clerk_user_id, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_current_user)

    if request.param == "data_api":
        scratch_database.reset()
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        for module in (data_api_tasks, data_api_courses, search_index):
            monkeypatch.setattr(module, "_database", lambda: scratch_database)
        monkeypatch.setattr(note_routes, "find_claimed_legacy_namespace", lambda _clerk_user_id: None)
        monkeypatch.setattr(trash, "owner_username", lambda clerk_user_id: clerk_user_id)
        yield Harness("data_api", alice, bob)
        for user in users:
            _remove_namespace(user)
        return

    with Session(engine) as session:
        for user in users:
            session.add(AuthUser(clerk_user_id=user, username=user, role="user"))
        session.commit()
    yield Harness("sqlalchemy", alice, bob)
    for user in users:
        _remove_namespace(user)
        search_index.delete_user(user)
    with Session(engine) as session:
        for table in ("note_trash", "task_jobs", "courses"):
            session.execute(
                text(f"DELETE FROM {table} WHERE clerk_user_id IN (:a, :b)"), {"a": alice, "b": bob}
            )
        for clerk_user_id in users:
            user = session.get(AuthUser, clerk_user_id)
            if user:
                session.delete(user)
        session.commit()


def test_notes_and_papers_stay_in_their_own_lists_search_and_access(harness):
    alice, bob = harness.alice, harness.bob
    paper_id = harness.upload_paper(alice)
    harness.put_note(alice, "lecture-notes", NOTE_TEXT)
    harness.put_note(alice, "legacy-paper", LEGACY_TEXT)

    note_ids = {note["task_id"] for note in harness.notes(alice)}
    paper_ids = {paper["task_id"] for paper in harness.papers(alice)}
    assert note_ids == {"lecture-notes", "legacy-paper"}
    assert paper_ids == {paper_id}

    # Search backfill and results contain notes only, including the legacy Markdown note.
    search_ids = {result["task_id"] for result in harness.search(alice, "needle")}
    assert search_ids == {"lecture-notes", "legacy-paper"}
    assert harness.search(alice, "beta") == []

    # Index writes refuse a paper-owned document id, and search never returns it.
    search_index.upsert_note(alice, paper_id, "note.md", PAPER_TEXT)
    search_index.begin_update(alice, paper_id, "note.md")
    assert harness.search(alice, "beta") == []
    assert search_index.indexed_tasks(alice)[0] is True

    # Notes remain readable in notes and are unknown to every paper route.
    legacy_note = harness.call(alice, "GET", "/api/html_notes/task/legacy-paper/markdown/note.md")
    assert legacy_note.status_code == 200 and "Legacy-only needle gamma." in legacy_note.text
    assert harness.call(alice, "GET", "/api/paper_reader/task/legacy-paper/markdown/note.md").status_code == 404
    assert harness.call(alice, "GET", "/api/paper_reader/task/legacy-paper/file/note.md").status_code == 404
    assert harness.call(alice, "GET", "/api/paper_reader/task/legacy-paper/pdf-manifest").status_code == 404
    assert harness.call(alice, "GET", "/api/paper_reader/task/legacy-paper/mineru-layout").status_code == 404
    assert harness.call(alice, "GET", "/api/paper_reader/task/legacy-paper/lens-workspace").status_code == 404
    assert harness.call(
        alice, "PATCH", "/api/paper_reader/task/legacy-paper/title", json={"new_title": "Renamed"}
    ).status_code == 404
    assert harness.call(alice, "DELETE", "/api/paper_reader/task/legacy-paper").status_code == 404

    # Uploaded papers remain readable in PaperReader and are unknown to the notes routes.
    paper_markdown = harness.call(alice, "GET", f"/api/paper_reader/task/{paper_id}/markdown/note.md")
    assert paper_markdown.status_code == 200 and PAPER_TEXT in paper_markdown.text
    assert harness.call(alice, "GET", f"/api/html_notes/task/{paper_id}/markdown/note.md").status_code == 404
    assert harness.call(alice, "GET", f"/api/html_notes/task/{paper_id}/content").status_code == 404
    assert (
        harness.call(alice, "PUT", f"/api/html_notes/task/{paper_id}/note", json={"content": NOTE_TEXT, "version": 0}).status_code
        == 404
    )
    assert (
        harness.call(alice, "GET", "/api/html_notes/search", params={"q": "beta", "scope": "file", "task_id": paper_id}).status_code
        == 404
    )

    # A paper assigned to a course still stays out of the notes list and notes course view.
    course_id = harness.create_course(alice)
    moved = harness.call(
        alice,
        "POST",
        "/api/paper_reader/papers/move",
        json={"moves": [{"task_id": paper_id, "base_version": 0, "folder_id": None, "course_id": course_id}]},
    )
    assert moved.status_code == 200 and moved.json()["results"][0]["ok"] is True
    assert {note["task_id"] for note in harness.notes(alice)} == {"lecture-notes", "legacy-paper"}
    assert harness.search(alice, "beta") == []

    # Another account sees neither the note nor the paper.
    assert harness.notes(bob) == []
    assert harness.papers(bob) == []
    assert harness.search(bob, "needle") == []
    assert harness.call(bob, "GET", "/api/html_notes/task/lecture-notes/markdown/note.md").status_code == 404
    assert harness.call(bob, "GET", f"/api/paper_reader/task/{paper_id}/markdown/note.md").status_code == 404
    assert harness.call(bob, "PATCH", f"/api/paper_reader/task/{paper_id}/title", json={"new_title": "Mine"}).status_code == 404

    # Trash lists the deleted note as a note; a paper has no trash entry.
    deleted = harness.call(alice, "DELETE", "/api/html_notes/task/lecture-notes")
    assert deleted.status_code == 200 and deleted.json()["restorable"] is True
    trash_entries = harness.call(alice, "GET", "/api/html_notes/trash/").json()
    assert {(entry["kind"], entry["id"]) for entry in trash_entries} == {("note", "lecture-notes")}
    assert all(entry["id"] != paper_id for entry in trash_entries)


def test_progress_course_view_and_knowledge_map_read_only_notes(learner):
    client = learner.client()
    learner.put_note("lecture-1", "# Lecture\n\n## Section\n\nNeedle content.\n")
    paper_id = _upload_paper(client, "Course Paper")
    course_id = learner.course_with_notes("Course", "lecture-1")
    moved = client.post(
        "/api/paper_reader/papers/move",
        json={"moves": [{"task_id": paper_id, "base_version": 0, "folder_id": None, "course_id": course_id}]},
    )
    assert moved.status_code == 200 and moved.json()["results"][0]["ok"] is True

    course = client.get(f"/api/progress/courses/{course_id}")
    assert course.status_code == 200, course.text
    assert [lesson["task_id"] for lesson in course.json()["lessons"]] == ["lecture-1"]
    cards = client.get("/api/progress/courses").json()
    assert [lesson["task_id"] for lesson in cards[0]["lessons"]] == ["lecture-1"]
    assert client.get(f"/api/progress/notes/{paper_id}").status_code == 404

    course_map = client.get(f"/api/knowledge-map/courses/{course_id}")
    assert course_map.status_code == 200, course_map.text
    assert [note["task_id"] for note in course_map.json()["notes"]] == ["lecture-1"]
    assert client.get(f"/api/knowledge-map/notes/{paper_id}").status_code == 404


def _upload_paper(client: TestClient, name: str) -> str:
    stem = name.lower().replace(" ", "-")
    response = client.post(
        "/api/paper_reader/upload",
        data={"display_name": name},
        files={
            "pdf_file": (f"{stem}.pdf", BytesIO(b"%PDF-1.4 fake"), "application/pdf"),
            "json_file": (
                f"{stem}.json",
                BytesIO(json.dumps(mineru_payload(PAPER_TEXT)).encode("utf-8")),
                "application/json",
            ),
        },
    )
    assert response.status_code == 200, response.text
    return response.json()["task_id"]


def test_note_routes_reject_paper_id_and_preserve_paper_sidecars(harness):
    alice = harness.alice
    paper_id = harness.upload_paper(alice)
    task_dir = resolve_user_task_folder(alice, paper_id)
    sidecars = {
        "paper_reader_lens_workspace.json": '{"workspace":{"notes":{"p1":"paper lens"}}}',
        "paper_reader_translations.json": '{"blocks":{"b1":{"translated_text":"paper translation"}}}',
        "note.md": "# Leaked Paper Note\n\npaper-only needle in task namespace",
    }
    for name, content in sidecars.items():
        assert UniversalFileHandler.write_file(f"{task_dir}/{name}", content, require_s3_sync=True)
    search_index.mark_ready(alice)

    assert all(note["task_id"] != paper_id for note in harness.notes(alice))
    assert harness.search(alice, "paper-only needle in task namespace") == []
    assert harness.call(alice, "GET", f"/api/html_notes/task/{paper_id}/markdown/note.md").status_code == 404
    assert harness.call(alice, "GET", f"/api/html_notes/task/{paper_id}/content").status_code == 404
    assert (
        harness.call(alice, "PUT", f"/api/html_notes/task/{paper_id}/note", json={"content": "x", "version": 0}).status_code
        == 404
    )
    assert (
        harness.call(alice, "PATCH", f"/api/html_notes/task/{paper_id}/title", json={"new_title": "Renamed"}).status_code
        == 404
    )
    assert harness.call(alice, "PATCH", f"/api/html_notes/task/{paper_id}/pin", json={"pinned": True}).status_code == 404
    assert (
        harness.call(alice, "PATCH", f"/api/html_notes/task/{paper_id}/folder", json={"folder_id": None}).status_code
        == 404
    )
    assert (
        harness.call(alice, "PATCH", f"/api/html_notes/task/{paper_id}/course", json={"course_id": None}).status_code
        == 404
    )
    assert (
        harness.call(alice, "PATCH", "/api/html_notes/reorder-notes", json={"task_ids": [paper_id]}).status_code == 404
    )
    assert harness.call(alice, "DELETE", f"/api/html_notes/task/{paper_id}").status_code == 404
    assert harness.call(alice, "GET", f"/api/html_notes/task/{paper_id}/pdf-manifest").status_code == 404

    for name, content in sidecars.items():
        assert UniversalFileHandler.read_file(f"{task_dir}/{name}") == content
    assert paper_id not in trash._note_names(alice)
    assert all(note["task_id"] != paper_id for note in harness.notes(alice))
    assert harness.search(alice, "paper-only needle in task namespace") == []
    assert any(paper["task_id"] == paper_id for paper in harness.papers(alice))
    assert harness.call(alice, "GET", f"/api/paper_reader/task/{paper_id}/markdown/note.md").status_code == 200
    assert (
        harness.call(
            alice,
            "POST",
            "/api/paper_reader/export/html",
            json={"task_id": "lecture-notes", "html": "<p>x</p>"},
        ).status_code
        == 404
    )
    assert (
        harness.call(
            alice,
            "POST",
            "/api/paper_reader/export/html",
            json={"task_id": paper_id, "html": "<p>x</p>"},
        ).status_code
        == 200
    )


def test_search_filters_paper_rows_before_pagination(harness):
    alice = harness.alice
    paper_id = harness.upload_paper(alice)
    search_index.mark_ready(alice)
    rows = [
        (paper_id, "paper-title.md", "keyword paper", 9_999_999_999),
        ("page-one", "one.md", "keyword one", 300),
        ("page-two", "two.md", "keyword two", 200),
        ("page-three", "three.md", "keyword three", 100),
    ]
    with search_index._transaction() as tx:
        for task_id, file_name, title, modified_at in rows:
            tx.execute(
                """INSERT INTO note_search_documents
                (username, task_id, file_name, title, note_type, content, search_text, deleted, dirty, modified_at)
                VALUES (:username, CAST(:task_id AS text), :file_name, :title, 'markdown', :content, :content, FALSE, FALSE, :modified_at)""",
                {
                    "username": alice,
                    "task_id": task_id,
                    "file_name": file_name,
                    "title": title,
                    "content": title,
                    "modified_at": modified_at,
                },
            )

    first = harness.call(
        alice, "GET", "/api/html_notes/search", params={"q": "keyword", "scope": "all", "limit": 1, "offset": 0}
    ).json()
    second = harness.call(
        alice, "GET", "/api/html_notes/search", params={"q": "keyword", "scope": "all", "limit": 1, "offset": 1}
    ).json()
    third = harness.call(
        alice, "GET", "/api/html_notes/search", params={"q": "keyword", "scope": "all", "limit": 1, "offset": 2}
    ).json()
    assert [r["task_id"] for r in first["results"]] == ["page-one"] and first["has_more"] is True
    assert [r["task_id"] for r in second["results"]] == ["page-two"] and second["has_more"] is True
    assert [r["task_id"] for r in third["results"]] == ["page-three"] and third["has_more"] is False


def test_translated_papers_are_not_unfinished_note_work(learners):
    alice, bob = learners
    client = alice.client()
    paper_id = upload_paper(client, "Translated Paper")
    write_translation_store(
        alice.username,
        paper_id,
        {
            "version": 1,
            "file_name": "note.md",
            "target_language": "zh-CN",
            "blocks": {"p1-b1": {"translated_text": "译文"}},
        },
    )
    lens = {"notes": {"p1-b1": "Lens note"}, "annotations": [], "board": [], "handoff": {"tags": [], "remarks": ""}}
    created_at = client.get(f"/api/paper_reader/task/{paper_id}/lens-workspace").json()["paper_created_at"]
    saved = client.put(
        f"/api/paper_reader/task/{paper_id}/lens-workspace",
        json={"base_version": 0, "paper_created_at": created_at, "workspace": lens},
    )
    assert saved.status_code == 200, saved.text
    for document_id in (paper_id, "lecture"):
        record = task_manager.create_task(
            TaskType.SLIDES, "gpt-4o", "Lecture.pdf", alice.clerk_user_id, short_id=document_id
        )
        task_manager.update_task_status(record.id, TaskStatus.FAILED, error_message="Parsing failed")
    for owner, folder in ((alice, "lecture"), (bob, paper_id)):
        path = f"{resolve_user_task_folder(owner.username, folder)}/slides.pdf"
        assert UniversalFileHandler.write_file(path, "pdf", require_s3_sync=True)

    files = task_folder_inventory(alice.username)[paper_id]
    assert any(name.startswith(".artifacts") for name in files), files

    def unfinished(owner):
        response = owner.client().get("/api/file_parser/tasks/unfinished-folders")
        assert response.status_code == 200, response.text
        return [folder["task_folder"] for folder in response.json()["folders"]]

    assert unfinished(alice) == ["lecture"]
    assert [paper["task_id"] for paper in client.get("/api/paper_reader/list").json()] == [paper_id]
    assert unfinished(bob) == [paper_id]
