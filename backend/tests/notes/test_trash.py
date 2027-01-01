"""Trash behavior (soft delete, restore, purge) on both persistence backends.

Tests run against the RDS Data API store, whose SQL runs on a scratch Postgres migrated with the
packaged `sql/*.sql` files. `BOTH_BACKENDS` marks the paths where a wrong statement loses or exposes
user content, so they also run against the SQLAlchemy store (the test Postgres). Notes are real
objects in the isolated object storage; only the Data API runtime plumbing (database handle, account
lookup) is substituted.
"""

from __future__ import annotations

import json
import shutil
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from urllib.parse import unquote

import pytest
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient
from sqlalchemy import bindparam, text
from sqlalchemy import delete as sql_delete
from sqlmodel import Session, select

from app.auth.dependencies import CurrentUser, get_current_user
from app.cheatsheet.artifacts import SheetArtifacts, SheetMeta
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import (
    ArtifactTrash,
    AuthUser,
    Course,
    CoursePrerequisite,
    NoteFolder,
    NoteShare,
    NoteTrash,
    TaskJob,
)
from app.kernel.artifacts import (
    ArtifactStoreError,
    FileArtifactError,
    get_artifact_store,
    workspace_for_task_folder,
)
from app.kernel.history_usage import StoredFiles
from app.learning.chapters import Chapter
from app.learning.grading import Verdict
from app.learning.knowledge_backend import get_knowledge_service
from app.learning.models import QuestionType
from app.learning.progress_merge import NoteStructure, ReadBatch, merge_report, set_complete
from app.learning.progress_routes import get_progress_store
from app.learning.quiz_backend import get_quiz_store
from app.learning.relation_routes import get_relation_service
from app.learning.relation_service import RelationService
from app.learning.service import AnswerInput
from app.learning.store import QuestionClose
from app.main import app
from app.notes import routes as note_routes
from app.notes import search_index, share_helpers, share_routes, trash, trash_store
from app.paper_reader.translation_service import get_translation_store_path, write_translation_store
from app.persistence import artifacts as data_api_artifacts
from app.persistence import chat as data_api_chat
from app.persistence import courses as data_api_courses
from app.persistence import knowledge_points, paid_attempts
from app.persistence import note_folders as data_api_folders
from app.persistence import note_shares as data_api_shares
from app.persistence import quiz as data_api_quiz
from app.persistence import reading_progress as data_api_progress
from app.persistence import task_jobs as data_api_tasks
from app.persistence.knowledge_points import DataApiKnowledgeStore
from app.persistence.knowledge_relations import DataApiRelationStore
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_app_path, get_user_base_dir, resolve_user_task_folder
from app.vibe_study.artifacts import VibeArtifacts
from app.vibe_study.branches import open_tree
from app.vibe_study.explanations import store_explanation
from app.vibe_study.schemas import BranchInput, CardAnswer, ExplanationBody, StoredTree
from tests.learning.test_quiz_store_contract import answered, make_question, make_set
from tests.notes.data_api_scratch import scratch_database as scratch_database_context
from tests.pdf_factory import Page, make_pdf

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

NOTE = "# Quantum\n\nThe needle sentence about entanglement.\n"


@pytest.fixture(scope="module")
def scratch_database():
    tables = (
        "courses, task_jobs, note_trash, study_branch_trash, artifact_trash, note_folders, note_shares, note_search_documents, "
        "note_search_states, knowledge_points, knowledge_changes, note_reading_progress, note_chapter_progress, note_chapter_reads, quiz_sets, "
        "translation_attempts"
    )
    with scratch_database_context("test_trash_data_api", tables) as database:
        yield database


_ID_COLUMNS = {
    "task_jobs": "short_id = :id OR id = :id",
    "note_trash": "task_id = :id",
    "note_folders": "CAST(id AS text) = :id",
    "courses": "CAST(id AS text) = :id",
    "knowledge_points": "CAST(id AS text) = :id",
    "knowledge_changes": "id = :id",
    "chat_conversations": "CAST(id AS text) = :id",
    "artifact_trash": "item_id = :id",
    "knowledge_relation_trash": "id = :id",
}


class Harness:
    """HTTP client, real note storage and backend-specific row access for two users."""

    def __init__(self, kind: str, users: tuple[str, str]):
        self.kind = kind
        self.alice, self.bob = users
        self.client = TestClient(app)

    # --- HTTP -------------------------------------------------------------------------

    def call(self, user: str, method: str, path: str, **kwargs):
        return self.client.request(method, f"/api/html_notes{path}", headers={"x-test-user": user}, **kwargs)

    def api(self, user: str, method: str, path: str, **kwargs):
        return self.client.request(method, path, headers={"x-test-user": user}, **kwargs)

    def put_note(self, user: str, task_id: str, markdown: str = NOTE, file_name: str = "note.md") -> None:
        path = f"{resolve_user_task_folder(user, task_id)}/{file_name}"
        assert UniversalFileHandler.write_file(path, markdown, require_s3_sync=True)

    def put_file(self, user: str, task_id: str, file_name: str, body: str = "x") -> None:
        self.put_note(user, task_id, body, file_name)

    def listed(self, user: str) -> list[dict]:
        response = self.call(user, "GET", "/list")
        assert response.status_code == 200, response.text
        return response.json()

    def listed_ids(self, user: str) -> list[str]:
        return [note["task_id"] for note in self.listed(user)]

    def trash_list(self, user: str) -> list[dict]:
        response = self.call(user, "GET", "/trash/")
        assert response.status_code == 200, response.text
        return response.json()

    def trash_ids(self, user: str) -> set[tuple[str, str]]:
        return {(entry["kind"], entry["id"]) for entry in self.trash_list(user)}

    def search(self, user: str, query: str) -> list[str]:
        response = self.call(user, "GET", "/search", params={"q": query, "scope": "all"})
        assert response.status_code == 200, response.text
        return [result["task_id"] for result in response.json()["results"]]

    def create_folder(self, user: str, name: str = "Week 1") -> dict:
        response = self.call(user, "POST", "/folders/", json={"name": name})
        assert response.status_code == 201, response.text
        return response.json()

    def create_course(self, user: str, name: str = "Course") -> dict:
        response = self.call(user, "POST", "/courses/", json={"name": name})
        assert response.status_code == 201, response.text
        return response.json()

    def folder_ids(self, user: str) -> list[str]:
        return [folder["id"] for folder in self.call(user, "GET", "/folders/").json()]

    def course_ids(self, user: str) -> list[str]:
        return [course["id"] for course in self.call(user, "GET", "/courses/").json()]

    def knowledge(self, user: str, method: str, path: str, **kwargs):
        return self.client.request(method, f"/api/knowledge{path}", headers={"x-test-user": user}, **kwargs)

    def create_point(self, user: str, term: str) -> dict:
        response = self.knowledge(user, "POST", "/points", json={"term": term})
        assert response.status_code == 201, response.text
        return response.json()

    def answer(
        self, user: str, point_id: str, *, task_id: str | None = None, close: QuestionClose | None = None
    ) -> None:
        """Record one correct answer on a point, as a quiz does."""
        service = get_knowledge_service()
        service.record_answer(
            user,
            point_id,
            AnswerInput(
                question_type=QuestionType.CHOICE,
                stem="Which method follows the negative gradient?",
                expected_answer="B",
                user_answer="B",
                verdict=Verdict(True, "match"),
                task_id=task_id,
            ),
            close=close,
        )

    # --- rows -------------------------------------------------------------------------

    def add_task(self, user: str, row_id: str, short_id: str, status: str, task_type: str = "note_generation") -> None:
        with trash_store._transaction() as tx:
            tx.execute(
                """INSERT INTO task_jobs (id, clerk_user_id, type, status, short_id, note_sort_order, note_pinned,
                model, original_filename, progress, created_at, updated_at)
                VALUES (:id, :user, :type, :status, :short_id, 0, FALSE, '', '', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)""",
                {"id": row_id, "user": user, "type": task_type, "status": status, "short_id": short_id},
            )

    def task_rows(self, short_id: str) -> list[dict]:
        with trash_store._transaction() as tx:
            return tx.query(
                """SELECT id, status,
                EXISTS (SELECT 1 FROM note_trash n WHERE n.task_id = :short_id) AS trashed FROM task_jobs
                WHERE short_id = :short_id OR id = :short_id ORDER BY id""",
                {"short_id": short_id},
            )

    def age(self, table: str, item_id: str, days: int) -> None:
        """Pretend an item was deleted `days` ago."""
        column = _ID_COLUMNS[table]
        with trash_store._transaction() as tx:
            tx.execute(
                f"UPDATE {table} SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '{days} days' WHERE {column}",
                {"id": item_id},
            )

    def age_hours(self, table: str, item_id: str, hours: int) -> None:
        """Move an item's timestamp `hours` further into the past."""
        column = _ID_COLUMNS[table]
        with trash_store._transaction() as tx:
            tx.execute(
                f"UPDATE {table} SET deleted_at = deleted_at - INTERVAL '{int(hours)} hours' WHERE {column}",
                {"id": item_id},
            )

    def row_exists(self, table: str, item_id: str) -> bool:
        column = _ID_COLUMNS[table]
        with trash_store._transaction() as tx:
            return bool(tx.query(f"SELECT 1 AS found FROM {table} WHERE {column}", {"id": item_id}))

    def membership(self, task_id: str) -> tuple[str | None, str | None]:
        """Stored (course_id, folder_id) of a note's own task row."""
        with trash_store._transaction() as tx:
            rows = tx.query(
                "SELECT CAST(course_id AS text) AS course_id, CAST(folder_id AS text) AS folder_id "
                "FROM task_jobs WHERE id = :id",
                {"id": task_id},
            )
        return (rows[0]["course_id"], rows[0]["folder_id"]) if rows else (None, None)

    def stored_files(self, user: str, task_id: str) -> list[str]:
        return [
            obj["name"] for obj in S3Service().list_files(prefix=f"users/{user}/tasks/{task_id}/")
        ]


def _remove_namespace(username: str) -> None:
    service = S3Service()
    for obj in service.list_files(prefix=f"users/{username}/"):
        service.delete_file(obj["name"])
    shutil.rmtree(get_user_base_dir(username), ignore_errors=True)


BOTH_BACKENDS = pytest.mark.parametrize("harness", ["data_api", "sqlalchemy"], indirect=True)
SQLALCHEMY = pytest.mark.parametrize("harness", ["sqlalchemy"], indirect=True)


@pytest.fixture
def harness(request, monkeypatch, scratch_database):
    users = (f"trash_alice_{uuid.uuid4().hex[:8]}", f"trash_bob_{uuid.uuid4().hex[:8]}")

    def fake_current_user(request: Request) -> CurrentUser:
        clerk_user_id = request.headers["x-test-user"]
        return CurrentUser(clerk_user_id=clerk_user_id, username=clerk_user_id, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_current_user)

    if getattr(request, "param", "data_api") == "data_api":
        scratch_database.reset()
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        # The scheduled run waits for the database first; the scratch Postgres is always up.
        monkeypatch.setattr(scratch_database, "wait_until_available", lambda *, timeout: None, raising=False)
        store = DataApiKnowledgeStore(scratch_database)
        monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_store", lambda: store)
        monkeypatch.setitem(
            app.dependency_overrides,
            get_relation_service,
            lambda: RelationService(
                DataApiRelationStore(scratch_database), DataApiKnowledgeStore(scratch_database)
            ),
        )
        for module in (
            data_api_artifacts, data_api_chat, data_api_courses, data_api_folders,
            data_api_tasks, data_api_shares, search_index, paid_attempts,
        ):
            monkeypatch.setattr(module, "_database", lambda: scratch_database)
        for module in (data_api_progress, data_api_quiz):
            monkeypatch.setattr(module, "default_database", lambda: scratch_database)
        # Restoring a relation asks the relation service, which opens its own stores.
        monkeypatch.setattr(knowledge_points, "default_database", lambda: scratch_database)
        monkeypatch.setattr(note_routes, "find_claimed_legacy_namespace", lambda _clerk_user_id: None)
        # Storage owner keys equal the Clerk subjects in these tests.
        monkeypatch.setattr(trash, "owner_username", lambda clerk_user_id: clerk_user_id)
        monkeypatch.setattr(share_routes, "_data_api_owner_username", lambda clerk_user_id: clerk_user_id)
        yield Harness("data_api", users)
        for user in users:
            _remove_namespace(user)
        return

    with Session(engine) as session:
        for clerk_user_id in users:
            session.add(AuthUser(clerk_user_id=clerk_user_id, username=clerk_user_id, role="user"))
        session.commit()
    yield Harness("sqlalchemy", users)
    for user in users:
        _remove_namespace(user)
        search_index.delete_user(user)
    with Session(engine) as session:
        session.execute(sql_delete(NoteShare).where(NoteShare.owner_clerk_user_id.in_(users)))  # type: ignore[attr-defined]
        session.execute(
            text("DELETE FROM chat_messages WHERE conversation_id IN (SELECT id FROM chat_conversations WHERE clerk_user_id IN :users)").bindparams(bindparam("users", expanding=True)),
            {"users": list(users)},
        )
        for table in (
            "chat_conversations",
            "quiz_questions",
            "quiz_sets",
            "knowledge_points",
            "knowledge_changes",
            "note_chapter_reads",
            "note_chapter_progress",
            "note_reading_progress",
        ):
            session.execute(text(f"DELETE FROM {table} WHERE clerk_user_id IN :users").bindparams(bindparam("users", expanding=True)), {"users": list(users)})
        for model in (NoteTrash, ArtifactTrash, TaskJob, NoteFolder):
            for row in session.exec(select(model).where(model.clerk_user_id.in_(users))).all():  # type: ignore[attr-defined]
                session.delete(row)
        session.commit()
        owned = [c.id for c in session.exec(select(Course).where(Course.clerk_user_id.in_(users))).all()]  # type: ignore[attr-defined]
        session.execute(sql_delete(CoursePrerequisite).where(CoursePrerequisite.course_id.in_(owned)))  # type: ignore[attr-defined]
        session.execute(sql_delete(Course).where(Course.id.in_(owned)))  # type: ignore[attr-defined]
        for clerk_user_id in users:
            user = session.get(AuthUser, clerk_user_id)
            if user:
                session.delete(user)
        session.commit()


# --- Notes: delete, hide, restore -------------------------------------------------------


@BOTH_BACKENDS
def test_deleted_note_is_hidden_everywhere_and_restored_intact(harness):
    harness.put_note(harness.alice, "lecture")
    assert harness.listed_ids(harness.alice) == ["lecture"]
    assert harness.search(harness.alice, "needle") == ["lecture"]

    deleted = harness.call(harness.alice, "DELETE", "/task/lecture")

    assert deleted.status_code == 200
    assert deleted.json()["success"] is True
    assert deleted.json()["restorable"] is True
    assert harness.listed_ids(harness.alice) == []
    assert harness.search(harness.alice, "needle") == []
    for method, path, body in (
        ("GET", "/task/lecture/content", None),
        ("GET", "/task/lecture/markdown/note.md", None),
        ("GET", "/task/lecture/file/note.md", None),
        ("GET", "/task/lecture/pdf-manifest", None),
        ("GET", "/task/lecture/video-manifest", None),
        ("GET", "/task/lecture/video/lecture.mp4", None),
        ("HEAD", "/task/lecture/video/lecture.mp4", None),
        ("PUT", "/task/lecture/note", {"content": "# x", "version": 1}),
        ("PATCH", "/task/lecture/title", {"new_title": "Renamed"}),
        ("POST", "/task/lecture/share", {"duration_days": 7}),
        ("PATCH", "/task/lecture/folder", {"folder_id": None}),
        ("PATCH", "/task/lecture/course", {"course_id": None}),
        ("POST", "/task/lecture/duplicate", None),
        ("PATCH", "/task/lecture/pin", {"pinned": True}),
        ("DELETE", "/task/lecture", None),
    ):
        response = harness.call(harness.alice, method, path, json=body)
        assert response.status_code == 404, (method, path, response.status_code)
    assert harness.stored_files(harness.alice, "lecture"), "files stay in storage while the note is in the trash"

    entries = harness.trash_list(harness.alice)
    assert [(entry["kind"], entry["id"], entry["name"], entry["days_left"]) for entry in entries] == [
        ("note", "lecture", "note", 7)
    ]

    restored = harness.call(harness.alice, "POST", "/trash/note/lecture/restore")

    assert restored.status_code == 200
    assert harness.listed_ids(harness.alice) == ["lecture"]
    assert harness.trash_list(harness.alice) == []
    assert harness.call(harness.alice, "GET", "/task/lecture/content").status_code == 200
    assert harness.search(harness.alice, "needle") == ["lecture"]


def test_note_highlights_survive_trash_and_restore_and_disappear_on_purge(harness):
    harness.put_note(harness.alice, "lecture")
    created = harness.call(
        harness.alice,
        "POST",
        "/task/lecture/highlights",
        json={"color": "yellow", "quote": "needle", "start": 0},
    )
    assert created.status_code == 201, created.text
    highlight = created.json()["highlight"]

    assert harness.call(harness.alice, "DELETE", "/task/lecture").status_code == 200
    for method, path, body in (
        ("GET", "/task/lecture/highlights", None),
        ("POST", "/task/lecture/highlights", {"color": "blue", "quote": "needle", "start": 0}),
        ("PATCH", f"/task/lecture/highlights/{highlight['id']}", {"color": "blue"}),
        ("POST", "/task/lecture/highlights/delete", {"ids": [highlight["id"]]}),
        ("POST", "/task/lecture/highlights/undo", {"group_id": created.json()["undo_group_id"]}),
    ):
        response = harness.call(harness.alice, method, path, json=body)
        assert response.status_code == 404, (method, path, response.status_code)

    assert harness.call(harness.alice, "POST", "/trash/note/lecture/restore").status_code == 200
    restored = harness.call(harness.alice, "GET", "/task/lecture/highlights")
    assert restored.status_code == 200
    assert restored.json()["highlights"] == [highlight]

    assert harness.call(harness.alice, "DELETE", "/task/lecture").status_code == 200
    assert harness.call(harness.alice, "DELETE", "/trash/note/lecture").status_code == 200
    assert not any(name.endswith("/note_highlights.json") for name in harness.stored_files(harness.alice, "lecture"))


@BOTH_BACKENDS
def test_permanent_note_delete_removes_artifact_rows(harness):
    harness.put_note(harness.alice, "lecture")
    task_folder = resolve_user_task_folder(harness.alice, "lecture")
    workspace = workspace_for_task_folder(str(task_folder))
    store = get_artifact_store()
    store.put_text(workspace, "note.final", "note", "# lecture")
    assert store.head(workspace, "note.final", "note") is not None

    assert harness.call(harness.alice, "DELETE", "/task/lecture").status_code == 200
    assert harness.call(harness.alice, "DELETE", "/trash/note/lecture").status_code == 200

    assert store.list_heads(workspace) == []
    assert store.history(workspace, "note.final", "note") == []


@SQLALCHEMY
def test_trashed_note_is_not_found_in_knowledge_map_progress_and_vibe_study(harness):
    # These domains read their own tables, which only the SQLAlchemy database carries.
    harness.put_note(harness.alice, "lecture")
    requests = (
        ("GET", "/api/knowledge-map/notes/lecture", None),
        ("GET", "/api/progress/notes/lecture", None),
        ("PUT", "/api/progress/notes/lecture/reading", {"furthest_fraction": 0.1, "chapters": []}),
        ("GET", "/api/vibe-study/notes/lecture/explanation", None),
    )

    def statuses():
        return [
            harness.client.request(method, path, headers={"x-test-user": harness.alice}, json=body).status_code
            for method, path, body in requests
        ]

    assert 404 not in statuses()[:2]
    harness.call(harness.alice, "DELETE", "/task/lecture")

    assert statuses() == [404, 404, 404, 404]


def _write_note_tree(user: str, task_id: str, nodes: list[dict]) -> None:
    tree = StoredTree(note_scoped=True, version=1, nodes=nodes)
    VibeArtifacts(user).write_tree(
        task_id, {"version": 1, "nodes": [item.model_dump() for item in tree.nodes]}, scope="note"
    )


def _add_note_card(user: str, task_id: str, card: dict) -> int:
    request = BranchInput(
        kind="branch", reply_id=card["id"], parent_id=card.get("parent_id"), anchor={"text": card["anchor_text"]}
    )
    reply = CardAnswer(**{key: value for key, value in card.items() if key not in {"parent_id", "anchor_text"}})
    with open_tree(user, user, "note", task_id) as tree:
        tree.add_reply(request, reply)
        return tree.version


@BOTH_BACKENDS
def test_vibe_study_branches_hide_with_the_note_return_on_restore_and_disappear_on_purge(harness):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/tree"
    auth = {"x-test-user": harness.alice}
    card = {
        "id": "abcdef",
        "anchor_text": "needle",
        "answer": "In the haystack.",
        "model": "test",
        "created_at": "2026-12-14T02:00:00Z",
    }
    _write_note_tree(harness.alice, "lecture", [card])
    saved = harness.client.get(path, headers=auth)
    assert saved.status_code == 200, saved.text
    assert harness.call(harness.alice, "DELETE", "/task/lecture").status_code == 200
    assert harness.client.get(path, headers=auth).status_code == 404
    assert harness.call(harness.alice, "POST", "/trash/note/lecture/restore").status_code == 200
    assert harness.client.get(path, headers=auth).json() == saved.json()
    assert harness.call(harness.alice, "DELETE", "/task/lecture").status_code == 200
    assert harness.call(harness.alice, "DELETE", "/trash/note/lecture").status_code == 200
    assert VibeArtifacts(harness.alice).read_tree("lecture", scope="note") is None
    harness.age_hours("note_trash", "lecture", 25)
    assert trash.purge_expired().purged == 1
    assert not harness.row_exists("note_trash", "lecture")
    harness.put_note(harness.alice, "lecture")
    assert harness.client.get(path, headers=auth).json() == {"task_id": "lecture", "version": 0, "nodes": []}


def _study_card(key, parent=None):
    return {
        "id": key,
        "parent_id": parent,
        "anchor_text": f"Selection {key}",
        "answer": "Explanation",
        "model": "test",
        "created_at": "2026-12-14T02:00:00Z",
    }


def test_restoring_nested_branches_preserves_later_questions_and_requires_the_parent_first(harness):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/tree"
    auth = {"x-test-user": harness.alice}
    client = harness.client
    root, child, grandchild = _study_card("aaaaaa"), _study_card("bbbbbb", "aaaaaa"), _study_card("cccccc", "bbbbbb")
    _write_note_tree(harness.alice, "lecture", [root, child, grandchild])
    original = client.get(path, headers=auth).json()
    assert client.delete(f"{path}/bbbbbb?base_version=0", headers=auth).status_code == 409
    response = client.delete(f"{path}/bbbbbb?base_version=1", headers=auth)
    assert response.status_code == 200, response.text
    deleted = response.json()
    assert deleted["version"] == 2 and deleted["nodes"] == original["nodes"][:1]
    assert deleted["hidden_count"] == 2
    assert client.get(path, headers=auth).json()["hidden_count"] == 2
    assert client.get(path, headers=auth).json()["nodes"] == deleted["nodes"]
    assert client.delete(f"{path}/cccccc?base_version=2", headers=auth).status_code == 404
    trash_entry = harness.trash_list(harness.alice)[0]
    assert (trash_entry["kind"], trash_entry["name"], trash_entry["days_left"]) == ("study_branch", "Selection bbbbbb", 7)
    child_restore = f"/trash/study_branch/{deleted['trash_id']}/restore"
    parent = client.delete(f"{path}/aaaaaa?base_version=2", headers=auth).json()
    assert parent["hidden_count"] == 3
    assert harness.call(harness.alice, "POST", child_restore).status_code == 409
    later = _study_card("newone")
    assert _add_note_card(harness.alice, "lecture", later) == 4
    assert client.get(path, headers=auth).json()["hidden_count"] == 3
    assert harness.call(harness.alice, "DELETE", "/task/lecture").status_code == 200
    parent_restore = f"/trash/study_branch/{parent['trash_id']}/restore"
    assert harness.call(harness.alice, "POST", parent_restore).status_code == 409
    assert harness.call(harness.alice, "POST", "/trash/note/lecture/restore").status_code == 200
    assert harness.call(harness.alice, "POST", parent_restore).status_code == 200
    assert [n["id"] for n in client.get(path, headers=auth).json()["nodes"]] == ["aaaaaa", "newone"]
    assert harness.call(harness.alice, "POST", child_restore).status_code == 200
    after = client.get(path, headers=auth).json()
    assert after["version"] == 6
    assert after.get("hidden_count", 0) == 0
    assert after["nodes"][:3] == original["nodes"]
    assert after["nodes"][3]["id"] == "newone"
    assert harness.trash_list(harness.alice) == []


def test_expiry_empty_trash_and_note_purge_clear_hidden_study_branches(harness):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/tree"
    auth = {"x-test-user": harness.alice}
    client = harness.client
    cards = [_study_card("aaaaaa"), _study_card("bbbbbb", "aaaaaa"), _study_card("cccccc"), _study_card("dddddd")]
    _write_note_tree(harness.alice, "lecture", cards)
    first = client.delete(f"{path}/aaaaaa?base_version=1", headers=auth).json()
    second = client.delete(f"{path}/cccccc?base_version=2", headers=auth).json()
    with trash_store._transaction() as tx:
        tx.execute(
            "UPDATE study_branch_trash SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '8 days' WHERE id = :id",
            {"id": first["trash_id"]},
        )
    assert not trash.restore(CurrentUser(clerk_user_id=harness.alice, username=harness.alice, role="user"), "study_branch", first["trash_id"])
    assert trash.purge_expired(harness.alice).purged == 1
    assert harness.trash_ids(harness.alice) == {("study_branch", second["trash_id"])}
    artifacts = VibeArtifacts(harness.alice)
    assert [n["id"] for n in artifacts.read_tree("lecture", scope="note")["nodes"]] == ["cccccc", "dddddd"]
    assert harness.call(harness.alice, "DELETE", "/trash/").json()["purged"] == 1
    assert [n["id"] for n in artifacts.read_tree("lecture", scope="note")["nodes"]] == ["dddddd"]
    latest = client.get(path, headers=auth).json()["version"]
    assert client.delete(f"{path}/dddddd?base_version={latest}", headers=auth).status_code == 200
    harness.call(harness.alice, "DELETE", "/task/lecture")
    assert harness.call(harness.alice, "DELETE", "/trash/note/lecture").status_code == 200
    assert harness.trash_list(harness.alice) == []


@BOTH_BACKENDS
def test_another_user_cannot_delete_see_restore_or_purge_a_note(harness):
    harness.put_note(harness.alice, "lecture")

    assert harness.call(harness.bob, "DELETE", "/task/lecture").status_code == 404
    assert harness.listed_ids(harness.alice) == ["lecture"]

    assert harness.call(harness.alice, "DELETE", "/task/lecture").status_code == 200
    assert harness.trash_list(harness.bob) == []
    assert harness.call(harness.bob, "POST", "/trash/note/lecture/restore").status_code == 404
    assert harness.call(harness.bob, "DELETE", "/trash/note/lecture").status_code == 404
    assert harness.trash_ids(harness.alice) == {("note", "lecture")}
    assert harness.listed_ids(harness.alice) == []
    assert harness.stored_files(harness.alice, "lecture")


@BOTH_BACKENDS
def test_shared_link_of_a_trashed_note_is_not_found_until_restored(harness):
    harness.put_note(harness.alice, "lecture")
    share = harness.call(harness.alice, "POST", "/task/lecture/share", json={"duration_days": 7})
    assert share.status_code == 200, share.text
    link = f"/api/html_notes/shared/{share.json()['share_id']}"
    assert harness.client.get(link).status_code == 200

    harness.call(harness.alice, "DELETE", "/task/lecture")
    assert harness.client.get(link).status_code == 404

    harness.call(harness.alice, "POST", "/trash/note/lecture/restore")
    assert harness.client.get(link).status_code == 200


# --- Unfinished notes ---------------------------------------------------------------------


@BOTH_BACKENDS
def test_deleting_a_generating_note_cancels_its_tasks_and_restore_keeps_the_finished_note(harness):
    harness.put_note(harness.alice, "regen")
    harness.add_task(harness.alice, "gen-1", "regen", "processing")
    harness.add_task(harness.alice, "old-1", "regen", "completed")

    assert harness.call(harness.alice, "DELETE", "/task/regen").status_code == 200

    statuses = {row["id"]: (row["status"], row["trashed"]) for row in harness.task_rows("regen")}
    assert statuses["gen-1"] == ("cancelled", True)
    assert statuses["old-1"] == ("completed", True)
    assert ("note", "regen") in harness.trash_ids(harness.alice)

    assert harness.call(harness.alice, "POST", "/trash/note/regen/restore").status_code == 200
    statuses = {row["id"]: (row["status"], row["trashed"]) for row in harness.task_rows("regen")}
    assert statuses["gen-1"] == ("cancelled", False)
    assert statuses["old-1"] == ("completed", False)
    assert harness.listed_ids(harness.alice) == ["regen"]


# --- Folders and courses ------------------------------------------------------------------


@BOTH_BACKENDS
def test_trashed_folder_leaves_notes_unfiled_and_restore_brings_them_back(harness):
    folder = harness.create_folder(harness.alice)
    harness.put_note(harness.alice, "in-folder")
    harness.put_note(harness.alice, "moved-away")
    for task in ("in-folder", "moved-away"):
        assert harness.call(harness.alice, "PATCH", f"/task/{task}/folder", json={"folder_id": folder["id"]}).status_code == 200

    assert harness.call(harness.alice, "DELETE", f"/folders/{folder['id']}").status_code == 200

    assert harness.folder_ids(harness.alice) == []
    assert {(note["task_id"], note["folder_id"]) for note in harness.listed(harness.alice)} == {
        ("in-folder", None),
        ("moved-away", None),
    }
    assert harness.trash_ids(harness.alice) == {("folder", folder["id"])}
    assert harness.call(harness.alice, "PATCH", f"/folders/{folder['id']}", json={"name": "x"}).status_code == 404
    assert harness.call(harness.alice, "PATCH", "/task/in-folder/folder", json={"folder_id": folder["id"]}).status_code == 404
    # A note filed elsewhere while the folder is trashed stays where the user put it.
    other = harness.create_folder(harness.alice, "Other")
    assert harness.call(harness.alice, "PATCH", "/task/moved-away/folder", json={"folder_id": other["id"]}).status_code == 200

    assert harness.call(harness.alice, "POST", f"/trash/folder/{folder['id']}/restore").status_code == 200

    assert set(harness.folder_ids(harness.alice)) == {folder["id"], other["id"]}
    assert {(note["task_id"], note["folder_id"]) for note in harness.listed(harness.alice)} == {
        ("in-folder", folder["id"]),
        ("moved-away", other["id"]),
    }


def test_notes_of_a_trashed_folder_stay_in_their_live_course(harness):
    course = harness.create_course(harness.alice, "Course")
    folder = harness.create_folder(harness.alice)
    harness.put_note(harness.alice, "lecture")
    assert harness.call(harness.alice, "PATCH", f"/folders/{folder['id']}/course", json={"course_id": course["id"]}).status_code == 200
    assert harness.call(harness.alice, "PATCH", "/task/lecture/folder", json={"folder_id": folder["id"]}).status_code == 200

    assert harness.call(harness.alice, "DELETE", f"/folders/{folder['id']}").status_code == 200

    assert [(n["folder_id"], n["course_id"]) for n in harness.listed(harness.alice)] == [(None, course["id"])]
    assert harness.call(harness.alice, "POST", f"/trash/folder/{folder['id']}/restore").status_code == 200
    assert [(n["folder_id"], n["course_id"]) for n in harness.listed(harness.alice)] == [(folder["id"], course["id"])]


@BOTH_BACKENDS
def test_trashed_course_hides_it_and_restore_returns_notes_folders_and_prerequisites(harness):
    prerequisite = harness.create_course(harness.alice, "Calculus")
    course = harness.create_course(harness.alice, "Analysis")
    assert harness.call(
        harness.alice, "PUT", f"/courses/{course['id']}/prerequisites", json={"prerequisite_ids": [prerequisite["id"]]}
    ).status_code == 200
    folder = harness.call(harness.alice, "POST", "/folders/", json={"name": "F", "course_id": course["id"]}).json()
    harness.put_note(harness.alice, "lecture")
    assert harness.call(harness.alice, "PATCH", "/task/lecture/course", json={"course_id": course["id"]}).status_code == 200

    assert harness.call(harness.alice, "DELETE", f"/courses/{course['id']}").status_code == 200

    assert harness.course_ids(harness.alice) == [prerequisite["id"]]
    assert harness.call(harness.alice, "PATCH", f"/courses/{course['id']}", json={"name": "x"}).status_code == 404
    assert harness.call(harness.alice, "PUT", f"/courses/{course['id']}/prerequisites", json={"prerequisite_ids": []}).status_code == 404
    assert harness.call(harness.alice, "PATCH", "/task/lecture/course", json={"course_id": course["id"]}).status_code == 404
    assert [(note["task_id"], note["course_id"]) for note in harness.listed(harness.alice)] == [("lecture", None)]
    assert [(f["id"], f["course_id"]) for f in harness.call(harness.alice, "GET", "/folders/").json()] == [(folder["id"], None)]
    assert harness.trash_ids(harness.alice) == {("course", course["id"])}

    assert harness.call(harness.alice, "POST", f"/trash/course/{course['id']}/restore").status_code == 200

    courses = {c["id"]: c for c in harness.call(harness.alice, "GET", "/courses/").json()}
    assert courses[course["id"]]["prerequisite_ids"] == [prerequisite["id"]]
    assert [(note["task_id"], note["course_id"]) for note in harness.listed(harness.alice)] == [("lecture", course["id"])]
    assert [(f["id"], f["course_id"]) for f in harness.call(harness.alice, "GET", "/folders/").json()] == [
        (folder["id"], course["id"])
    ]


def test_restoring_a_course_cannot_close_a_prerequisite_cycle(harness):
    a = harness.create_course(harness.alice, "A")
    b = harness.create_course(harness.alice, "B")
    c = harness.create_course(harness.alice, "C")
    put = lambda course, requires: harness.call(  # noqa: E731
        harness.alice, "PUT", f"/courses/{course['id']}/prerequisites", json={"prerequisite_ids": [r["id"] for r in requires]}
    )
    assert put(b, [a]).status_code == 200  # B requires A
    assert put(c, [b]).status_code == 200  # C requires B
    harness.call(harness.alice, "DELETE", f"/courses/{b['id']}")

    # With B in the trash, A requiring C would close A -> C -> B -> A once B returns.
    assert put(a, [c]).status_code == 409


@BOTH_BACKENDS
def test_other_users_folder_and_course_cannot_be_trashed_or_restored(harness):
    folder = harness.create_folder(harness.alice)
    course = harness.create_course(harness.alice)

    assert harness.call(harness.bob, "DELETE", f"/folders/{folder['id']}").status_code == 404
    assert harness.call(harness.bob, "DELETE", f"/courses/{course['id']}").status_code == 404
    harness.call(harness.alice, "DELETE", f"/folders/{folder['id']}")
    harness.call(harness.alice, "DELETE", f"/courses/{course['id']}")
    assert harness.call(harness.bob, "POST", f"/trash/folder/{folder['id']}/restore").status_code == 404
    assert harness.call(harness.bob, "POST", f"/trash/course/{course['id']}/restore").status_code == 404
    assert harness.call(harness.bob, "DELETE", f"/trash/folder/{folder['id']}").status_code == 404
    assert harness.trash_ids(harness.bob) == set()
    assert harness.trash_ids(harness.alice) == {("folder", folder["id"]), ("course", course["id"])}


@BOTH_BACKENDS
def test_other_users_conversation_and_knowledge_point_cannot_be_trashed_restored_or_purged(harness):
    from app.chat.service import conversation_service

    conversation = conversation_service.create_conversation(harness.alice, "Mine")
    point = harness.create_point(harness.alice, "Entropy")

    def conversations_call(user: str, method: str, path: str):
        return harness.client.request(method, f"/api/html_notes{path}", headers={"x-test-user": user})

    def delete_conversation(user: str):
        return harness.client.delete(f"/api/conversations/{conversation.id}", headers={"x-test-user": user})

    assert delete_conversation(harness.bob).status_code == 404
    assert harness.knowledge(harness.bob, "DELETE", f"/points/{point['id']}").status_code == 404
    assert delete_conversation(harness.alice).status_code == 200
    assert harness.knowledge(harness.alice, "DELETE", f"/points/{point['id']}").status_code == 200

    assert conversations_call(harness.bob, "POST", f"/trash/conversation/{conversation.id}/restore").status_code == 404
    assert conversations_call(harness.bob, "POST", f"/trash/knowledge_point/{point['id']}/restore").status_code == 404
    assert conversations_call(harness.bob, "DELETE", f"/trash/conversation/{conversation.id}").status_code == 404
    assert conversations_call(harness.bob, "DELETE", f"/trash/knowledge_point/{point['id']}").status_code == 404

    assert harness.trash_ids(harness.bob) == set()
    assert harness.trash_ids(harness.alice) == {("conversation", conversation.id), ("knowledge_point", point["id"])}
    assert harness.row_exists("chat_conversations", conversation.id)
    assert harness.row_exists("knowledge_points", point["id"])


# --- Listing ----------------------------------------------------------------------------------


def test_trash_list_reports_type_name_and_days_left_newest_first(harness):
    harness.put_note(harness.alice, "lecture")
    folder = harness.create_folder(harness.alice, "Week 1")
    course = harness.create_course(harness.alice, "Physics")
    harness.call(harness.alice, "DELETE", "/task/lecture")
    harness.call(harness.alice, "DELETE", f"/folders/{folder['id']}")
    harness.call(harness.alice, "DELETE", f"/courses/{course['id']}")
    harness.age("note_trash", "lecture", 3)
    harness.age("note_folders", folder["id"], 1)

    entries = harness.trash_list(harness.alice)

    assert [(e["kind"], e["name"], e["days_left"]) for e in entries] == [
        ("course", "Physics", 7),
        ("folder", "Week 1", 6),
        ("note", "note", 4),
    ]
    assert all(e["deleted_at"] < e["expires_at"] for e in entries)


# --- Knowledge points --------------------------------------------------------------------------


@BOTH_BACKENDS
def test_a_trashed_knowledge_point_leaves_every_view_and_returns_with_its_answers(harness):
    user = harness.alice
    point = harness.create_point(user, "Gradient descent")
    harness.answer(user, point["id"])

    deleted = harness.knowledge(user, "DELETE", f"/points/{point['id']}")

    assert deleted.status_code == 200
    assert deleted.json()["restorable"] is True
    assert harness.knowledge(user, "GET", f"/points/{point['id']}").status_code == 404
    rename = {"base_version": point["version"], "term": "Renamed"}
    refused = harness.knowledge(user, "PATCH", f"/points/{point['id']}", json=rename)
    assert refused.status_code == 409
    assert refused.json()["detail"]["reason"] == "in_trash"
    assert harness.knowledge(user, "GET", "/points").json()["total"] == 0
    assert harness.knowledge(user, "POST", "/match", json={"text": "gradient descent"}).json()["matches"] == []
    assert harness.trash_ids(user) == {("knowledge_point", point["id"])}
    entry = harness.trash_list(user)[0]
    assert (entry["kind"], entry["name"], entry["days_left"]) == ("knowledge_point", "Gradient descent", 7)

    restored = harness.call(user, "POST", f"/trash/knowledge_point/{point['id']}/restore")

    assert restored.status_code == 200
    detail = harness.knowledge(user, "GET", f"/points/{point['id']}").json()
    assert [answer["stem"] for answer in detail["answers"]] == ["Which method follows the negative gradient?"]
    assert harness.trash_list(user) == []


@BOTH_BACKENDS
def test_replacing_course_prerequisites_keeps_the_edge_to_a_trashed_course(harness):
    user = harness.alice
    course = harness.create_course(user, "Calculus")
    trashed = harness.create_course(user, "Algebra")
    replacement = harness.create_course(user, "Geometry")
    harness.call(user, "PUT", f"/courses/{course['id']}/prerequisites", json={"prerequisite_ids": [trashed["id"]]})
    assert harness.call(user, "DELETE", f"/courses/{trashed['id']}").status_code == 200

    replaced = harness.call(
        user, "PUT", f"/courses/{course['id']}/prerequisites", json={"prerequisite_ids": [replacement["id"]]}
    )

    assert replaced.status_code == 200
    assert replaced.json()["prerequisite_ids"] == [replacement["id"]]
    assert harness.call(user, "POST", f"/trash/course/{trashed['id']}/restore").status_code == 200
    courses = {course_row["id"]: course_row for course_row in harness.call(user, "GET", "/courses/").json()}
    # The relation the trashed course had waits in the table and comes back with its restore.
    assert sorted(courses[course["id"]]["prerequisite_ids"]) == sorted([trashed["id"], replacement["id"]])


def _deleted_prerequisite(harness, user: str) -> tuple[str, str, str]:
    """(prerequisite id, point id, trash id) of a relation the user drew and then deleted."""
    needed, point = harness.create_point(user, "Vector")["id"], harness.create_point(user, "Matrix")["id"]
    drawn = harness.knowledge(
        user, "PUT", f"/points/{point}/prerequisites", json={"prerequisite_ids": [needed], "base_prerequisite_ids": []}
    )
    assert drawn.status_code == 200, drawn.text
    deleted = harness.knowledge(user, "DELETE", f"/relations/prerequisite/{needed}/{point}")
    assert deleted.status_code == 200, deleted.text
    return needed, point, deleted.json()["trash_id"]


def _required_by(harness, user: str, point_id: str) -> list[str]:
    return harness.knowledge(user, "GET", f"/points/{point_id}/prerequisites").json()["prerequisite_ids"]


def test_a_deleted_relation_is_listed_and_restored_for_its_owner_only(harness):
    needed, point, trash_id = _deleted_prerequisite(harness, harness.alice)

    entry = harness.trash_list(harness.alice)[0]
    assert (entry["kind"], entry["id"], entry["name"], entry["days_left"]) == (
        "knowledge_relation",
        trash_id,
        "Vector → Matrix",
        7,
    )
    path = f"/trash/knowledge_relation/{trash_id}"
    assert harness.trash_ids(harness.bob) == set()
    assert harness.call(harness.bob, "POST", f"{path}/restore").status_code == 404
    assert harness.call(harness.bob, "DELETE", path).status_code == 404

    assert harness.call(harness.alice, "POST", f"{path}/restore").status_code == 200

    assert _required_by(harness, harness.alice, point) == [needed]
    assert harness.trash_ids(harness.alice) == set()
    assert harness.call(harness.alice, "POST", f"{path}/restore").status_code == 404


def test_empty_trash_counts_a_deleted_relation_and_its_trashed_points(harness):
    user = harness.alice
    needed, point, trash_id = _deleted_prerequisite(harness, user)
    points = [needed, point]
    for point_id in points:
        assert harness.knowledge(user, "DELETE", f"/points/{point_id}").status_code == 200
    listed = harness.trash_list(user)
    assert len(listed) == 3

    emptied = harness.call(user, "DELETE", "/trash/")

    assert emptied.status_code == 200
    assert emptied.json()["purged"] == len(listed)
    assert not harness.row_exists("knowledge_relation_trash", trash_id)
    for point_id in points:
        assert not harness.row_exists("knowledge_points", point_id)


def test_a_relation_that_would_close_a_cycle_stays_in_the_trash(harness):
    user = harness.alice
    needed, point, trash_id = _deleted_prerequisite(harness, user)
    reverse = {"prerequisite_ids": [point], "base_prerequisite_ids": []}
    assert harness.knowledge(user, "PUT", f"/points/{needed}/prerequisites", json=reverse).status_code == 200

    refused = harness.call(user, "POST", f"/trash/knowledge_relation/{trash_id}/restore")

    assert (refused.status_code, refused.json()["detail"]) == (409, "Restoring this relation would create a cycle")
    assert harness.trash_ids(user) == {("knowledge_relation", trash_id)}
    assert _required_by(harness, user, point) == []


def test_a_deleted_relation_leaves_the_trash_for_good_after_the_retention_or_by_hand(harness):
    user = harness.alice
    needed, point, trash_id = _deleted_prerequisite(harness, user)
    harness.age("knowledge_relation_trash", trash_id, 8)

    replay = harness.knowledge(
        user, "PUT", f"/points/{point}/prerequisites", json={"prerequisite_ids": [], "base_prerequisite_ids": [needed]}
    )
    assert replay.status_code == 200
    assert replay.json()["trash_ids"] == []

    assert harness.trash_ids(user) == set()
    assert harness.call(user, "POST", f"/trash/knowledge_relation/{trash_id}/restore").status_code == 404
    trash.purge_expired(user)
    assert not harness.row_exists("knowledge_relation_trash", trash_id)

    base = {"prerequisite_ids": [needed], "base_prerequisite_ids": []}
    assert harness.knowledge(user, "PUT", f"/points/{point}/prerequisites", json=base).status_code == 200
    second = harness.knowledge(user, "DELETE", f"/relations/prerequisite/{needed}/{point}").json()["trash_id"]
    assert harness.call(user, "DELETE", f"/trash/knowledge_relation/{second}").status_code == 200
    assert not harness.row_exists("knowledge_relation_trash", second)


def test_purging_a_knowledge_point_deletes_its_row_before_its_trees(harness, monkeypatch):
    user = harness.alice
    point = harness.create_point(user, "Entropy")
    key = get_knowledge_service().get_point(user, point["id"]).view.point.explanation_key
    path = get_user_app_path(user, f"knowledge/explanations/{key}.json")
    content = '{"revision":1}'
    assert UniversalFileHandler.write_file(path, content, require_s3_sync=True)
    assert harness.knowledge(user, "DELETE", f"/points/{point['id']}").status_code == 200
    files = trash.item_files(StoredFiles.load(user), user, user, "knowledge_point", point["id"])
    assert sum(files.values()) == len(content.encode())
    harness.age("knowledge_points", point["id"], 8)
    row_present_at_tree_deletion: list[bool] = []
    real_delete_trees = VibeArtifacts.delete_trees

    def observe(self, tree_ids):
        row_present_at_tree_deletion.append(harness.row_exists("knowledge_points", point["id"]))
        real_delete_trees(self, tree_ids)

    monkeypatch.setattr(VibeArtifacts, "delete_trees", observe)

    assert trash.purge_expired().purged == 1

    # The row decides whether the point exists, so it goes first: a re-created point that revives the
    # row during the purge keeps its trees, because the tree removal only runs once the row is gone.
    assert row_present_at_tree_deletion == [False]
    assert UniversalFileHandler.read_file(path, strict=True) is None


def test_purging_a_merged_target_deletes_the_adopted_explanation_file(harness):
    user = harness.alice
    target = harness.create_point(user, "Chain rule")
    source = harness.create_point(user, "Composite derivative")
    content = json.dumps(
        {
            "revision": 1,
            "current": {
                "id": str(uuid.uuid4()),
                "text": "Chain rule",
                "model": "m",
                "created_at": datetime.now(timezone.utc).isoformat(),
                "point_version": "v1",
            },
            "earlier": [],
        }
    )
    key = get_knowledge_service().get_point(user, source["id"]).view.point.explanation_key
    source_path = get_user_app_path(user, f"knowledge/explanations/{key}.json")
    assert UniversalFileHandler.write_file(source_path, content, require_s3_sync=True)
    merged = harness.knowledge(user, "POST", f"/points/{target['id']}/merge", json={"source_id": source["id"]})
    assert merged.status_code == 200, merged.text
    assert harness.knowledge(user, "DELETE", f"/points/{target['id']}").status_code == 200

    files = trash.item_files(StoredFiles.load(user), user, user, "knowledge_point", target["id"])
    assert sum(files.values()) == len(content.encode())
    harness.age("knowledge_points", target["id"], 8)
    assert trash.purge_expired().purged == 1
    assert UniversalFileHandler.read_file(source_path, strict=True) is None


def test_merging_into_a_point_keeps_its_edge_to_a_trashed_prerequisite(harness):
    user = harness.alice
    target = harness.create_point(user, "Gradient descent")
    source = harness.create_point(user, "Steepest descent")
    foundation = harness.create_point(user, "Linear algebra")
    linked = harness.knowledge(
        user,
        "PUT",
        f"/points/{target['id']}/prerequisites",
        json={"prerequisite_ids": [foundation["id"]], "base_prerequisite_ids": []},
    )
    assert linked.status_code == 200, linked.text
    assert harness.knowledge(user, "DELETE", f"/points/{foundation['id']}").status_code == 200

    merged = harness.knowledge(user, "POST", f"/points/{target['id']}/merge", json={"source_id": source["id"]})

    assert merged.status_code == 200, merged.text
    # The merge rewrites the edge set; the relation through the trashed point survives the rewrite.
    assert harness.call(user, "POST", f"/trash/knowledge_point/{foundation['id']}/restore").status_code == 200
    prerequisites = harness.knowledge(user, "GET", f"/points/{target['id']}/prerequisites").json()
    assert prerequisites["prerequisite_ids"] == [foundation["id"]]


@BOTH_BACKENDS
def test_purging_a_trashed_knowledge_point_removes_its_answers_and_edges(harness):
    user = harness.alice
    foundation = harness.create_point(user, "Linear algebra")
    target = harness.create_point(user, "Gradient descent")
    linked = harness.knowledge(
        user,
        "PUT",
        f"/points/{target['id']}/prerequisites",
        json={"prerequisite_ids": [foundation["id"]], "base_prerequisite_ids": []},
    )
    assert linked.status_code == 200, linked.text
    harness.answer(user, target["id"])
    assert harness.knowledge(user, "DELETE", f"/points/{target['id']}").status_code == 200
    harness.age("knowledge_points", target["id"], 8)

    outcome = trash.purge_expired()

    assert (outcome.purged, outcome.failed) == (1, 0)
    assert not harness.row_exists("knowledge_points", target["id"])
    with trash_store._transaction() as tx:
        assert tx.query("SELECT 1 AS found FROM knowledge_answers WHERE clerk_user_id = :id", {"id": user}) == []
        assert (
            tx.query(
                "SELECT 1 AS found FROM knowledge_relations WHERE to_id::text = :id", {"id": target["id"]}
            )
            == []
        )
    prerequisites = harness.knowledge(user, "GET", f"/points/{foundation['id']}/prerequisites").json()
    assert prerequisites["prerequisite_ids"] == []


def _merge_change(user: str, target_id: str, source_id: str, *, adopt_explanation: bool = False) -> str:
    merged = get_knowledge_service().merge_points(
        user, target_id, source_id, adopt_explanation=adopt_explanation
    )
    assert merged.change_id is not None
    return merged.change_id


def _explanation_file(user: str, key: str) -> tuple[str, str]:
    content = json.dumps(
        {
            "revision": 1,
            "current": {
                "id": str(uuid.uuid4()),
                "text": "An explanation",
                "model": "m",
                "created_at": datetime.now(timezone.utc).isoformat(),
                "point_version": "v1",
            },
            "earlier": [],
        }
    )
    path = get_user_app_path(user, f"knowledge/explanations/{key}.json")
    assert UniversalFileHandler.write_file(path, content, require_s3_sync=True)
    return path, content


def _point_tree_file(user: str, point_id: str) -> tuple[str, str]:
    content = json.dumps({"version": 1, "nodes": []})
    path = get_user_app_path(user, f"vibe_study/trees/{point_id}.json")
    assert UniversalFileHandler.write_file(path, content, require_s3_sync=True)
    return path, content


@BOTH_BACKENDS
def test_trash_list_shows_merge_records_and_hides_edit_records(harness):
    user = harness.alice
    target = harness.create_point(user, "Chain rule")
    source = harness.create_point(user, "Composite derivative")
    edited = harness.create_point(user, "Entropy")
    edit = get_knowledge_service().update_point(
        user, edited["id"], base_version=edited["version"], term="Thermodynamic entropy"
    )
    edit_id = edit.change_id
    assert edit_id is not None
    merge_id = _merge_change(user, target["id"], source["id"])

    entries = harness.trash_list(user)

    assert [(entry["kind"], entry["id"], entry["name"], entry["days_left"]) for entry in entries] == [
        ("knowledge_merge", merge_id, "Composite derivative → Chain rule", 7)
    ]
    refused = harness.call(user, "POST", f"/trash/knowledge_merge/{edit_id}/restore")
    assert refused.status_code == 404
    detail = harness.knowledge(user, "GET", f"/points/{edited['id']}").json()
    assert detail["term"] == "Thermodynamic entropy"


@BOTH_BACKENDS
def test_restoring_a_merge_record_undoes_the_merge(harness):
    user = harness.alice
    target = harness.create_point(user, "Chain rule")
    source = harness.create_point(user, "Composite derivative")
    harness.answer(user, source["id"])
    merge_id = _merge_change(user, target["id"], source["id"])
    assert harness.knowledge(user, "GET", f"/points/{source['id']}").status_code == 404
    assert harness.trash_ids(user) == {("knowledge_merge", merge_id)}

    response = harness.call(user, "POST", f"/trash/knowledge_merge/{merge_id}/restore")

    assert response.status_code == 200, response.text
    assert harness.knowledge(user, "GET", f"/points/{source['id']}").status_code == 200
    assert harness.knowledge(user, "GET", f"/points/{target['id']}").status_code == 200
    assert not harness.row_exists("knowledge_changes", merge_id)
    assert harness.trash_list(user) == []


def test_restoring_a_merge_record_reports_conflicts(harness):
    user = harness.alice
    target = harness.create_point(user, "Chain rule")
    source = harness.create_point(user, "Composite derivative")
    merge_id = _merge_change(user, target["id"], source["id"])
    harness.create_point(user, "Composite derivative")

    response = harness.call(user, "POST", f"/trash/knowledge_merge/{merge_id}/restore")

    assert response.status_code == 409
    assert response.json()["detail"] == {
        "message": "Another knowledge point now uses the original term. Rename it first.",
        "reason": "term_taken",
    }
    assert harness.trash_ids(user) == {("knowledge_merge", merge_id)}


@BOTH_BACKENDS
def test_purging_a_merge_record_removes_unreferenced_source_files(harness):
    user = harness.alice
    target = harness.create_point(user, "Chain rule")
    source = harness.create_point(user, "Composite derivative")
    service = get_knowledge_service()
    target_key = service.get_point(user, target["id"]).view.point.explanation_key
    source_key = service.get_point(user, source["id"]).view.point.explanation_key
    target_path, _ = _explanation_file(user, target_key)
    source_path, explanation = _explanation_file(user, source_key)
    tree_path, tree = _point_tree_file(user, source["id"])
    merge_id = _merge_change(user, target["id"], source["id"])
    files = trash.item_files(StoredFiles.load(user), user, user, "knowledge_merge", merge_id)
    assert sum(files.values()) == len(explanation.encode()) + len(tree.encode())

    response = harness.call(user, "DELETE", f"/trash/knowledge_merge/{merge_id}")

    assert response.status_code == 200, response.text
    assert not harness.row_exists("knowledge_changes", merge_id)
    assert UniversalFileHandler.read_file(tree_path, strict=True) is None
    assert UniversalFileHandler.read_file(source_path, strict=True) is None
    assert UniversalFileHandler.read_file(target_path, strict=True) is not None


def test_purging_a_merge_record_keeps_the_adopted_explanation(harness):
    user = harness.alice
    target = harness.create_point(user, "Chain rule")
    source = harness.create_point(user, "Composite derivative")
    source_key = get_knowledge_service().get_point(user, source["id"]).view.point.explanation_key
    source_path, _ = _explanation_file(user, source_key)
    tree_path, tree = _point_tree_file(user, source["id"])
    merge_id = _merge_change(user, target["id"], source["id"], adopt_explanation=True)
    assert get_knowledge_service().get_point(user, target["id"]).view.point.explanation_key == source_key
    files = trash.item_files(StoredFiles.load(user), user, user, "knowledge_merge", merge_id)
    assert sum(files.values()) == len(tree.encode())

    response = harness.call(user, "DELETE", f"/trash/knowledge_merge/{merge_id}")

    assert response.status_code == 200, response.text
    assert not harness.row_exists("knowledge_changes", merge_id)
    assert UniversalFileHandler.read_file(tree_path, strict=True) is None
    assert UniversalFileHandler.read_file(source_path, strict=True) is not None


@BOTH_BACKENDS
def test_an_expired_merge_record_is_purged(harness):
    user = harness.alice
    target = harness.create_point(user, "Chain rule")
    source = harness.create_point(user, "Composite derivative")
    tree_path, _ = _point_tree_file(user, source["id"])
    merge_id = _merge_change(user, target["id"], source["id"])
    harness.age("knowledge_changes", merge_id, 8)

    outcome = trash.purge_expired(user)

    assert (outcome.purged, outcome.failed) == (1, 0)
    assert not harness.row_exists("knowledge_changes", merge_id)
    assert UniversalFileHandler.read_file(tree_path, strict=True) is None
    assert harness.call(user, "POST", f"/trash/knowledge_merge/{merge_id}/restore").status_code == 404


# --- Purge ------------------------------------------------------------------------------------


@BOTH_BACKENDS
def test_purge_removes_expired_notes_files_rows_search_and_explanations_but_keeps_recent_ones(harness):
    for task in ("old", "recent"):
        harness.put_note(harness.alice, task)
        harness.put_file(harness.alice, task, "slides_img/s1.png", "png")
        harness.add_task(harness.alice, f"gen-{task}", task, "completed")
        VibeArtifacts(harness.alice).write_explanation(
            task, {"mode": "m", "summary": "s", "diagram": "d", "steps": [], "model": "m"}
        )
        harness.call(harness.alice, "DELETE", f"/task/{task}")
    harness.age("note_trash", "old", 8)
    harness.age("note_trash", "recent", 6)

    outcome = trash.purge_expired()

    assert (outcome.purged, outcome.failed) == (1, 0)
    assert harness.stored_files(harness.alice, "old") == []
    assert not harness.row_exists("task_jobs", "old")
    assert harness.row_exists("note_trash", "old")
    assert VibeArtifacts(harness.alice).read_explanation("old") is None
    assert harness.stored_files(harness.alice, "recent")
    assert harness.row_exists("task_jobs", "recent")
    assert VibeArtifacts(harness.alice).read_explanation("recent") is not None
    assert harness.trash_ids(harness.alice) == {("note", "recent")}
    assert harness.search(harness.alice, "needle") == []

    harness.age_hours("note_trash", "old", 25)
    assert trash.purge_expired().purged == 1
    assert not harness.row_exists("note_trash", "old")
    assert harness.search(harness.alice, "needle") == []


# --- Reading progress and quiz of a note --------------------------------------------------------

_STUDY_TABLES = {
    "note_reading_progress": "task_id",
    "note_chapter_progress": "task_id, chapter_index",
    "note_chapter_reads": "task_id, read_no",
    "quiz_sets": "task_id, CAST(id AS text)",
    "quiz_questions": "task_id, position",
}


def _study_rows(user: str, task_id: str) -> dict[str, list[dict]]:
    """Every stored column of the note's progress and quiz rows."""
    with trash_store._transaction() as tx:
        return {
            table: tx.query(
                f"SELECT * FROM {table} WHERE clerk_user_id = :user AND task_id = :task ORDER BY {order}",
                {"user": user, "task": task_id},
            )
            for table, order in _STUDY_TABLES.items()
        }


def _study(harness, user: str, task_id: str) -> tuple[str, str]:
    """A note read and quizzed, with one answer counted on a knowledge point."""
    harness.put_note(user, task_id)
    progress = get_progress_store()
    linked_at = datetime.now(timezone.utc)
    digest = "trash-study"
    progress.update(
        user,
        task_id,
        lambda state: set_complete(
            merge_report(
                state,
                furthest_fraction=0.6,
                batches=[ReadBatch(digest, 1, {0: 0.5})],
                structure=NoteStructure(digest, (Chapter(0, "Quantum", "Quantum"),), ((),), linked_at),
            ),
            0,
            True,
            digest,
            1,
        ),
    )
    point = harness.create_point(user, f"Entanglement {task_id}")
    set_id = str(uuid.uuid4())
    questions = (make_question(set_id, task_id, 0, point_id=point["id"]), make_question(set_id, task_id, 1))
    get_quiz_store().add_set(user, make_set(id=set_id, task=task_id, questions=questions))
    harness.answer(user, point["id"], task_id=task_id, close=QuestionClose(questions[0].id, answered(feedback="对 ✅")))
    return point["id"], questions[0].id


@BOTH_BACKENDS
def test_a_trashed_and_restored_note_keeps_its_progress_and_quiz_unchanged(harness):
    _study(harness, harness.alice, "lecture")
    before = _study_rows(harness.alice, "lecture")
    assert all(before.values())

    assert harness.call(harness.alice, "DELETE", "/task/lecture").status_code == 200
    assert harness.call(harness.alice, "POST", "/trash/note/lecture/restore").status_code == 200

    assert _study_rows(harness.alice, "lecture") == before


@BOTH_BACKENDS
def test_purging_a_note_removes_its_progress_and_quiz_and_keeps_the_answers(harness):
    user = harness.alice
    point_id, _ = _study(harness, user, "old")
    _study(harness, user, "kept")
    kept = _study_rows(user, "kept")
    assert harness.call(user, "DELETE", "/task/old").status_code == 200
    harness.age("note_trash", "old", 8)

    assert trash.purge_expired().purged == 1

    assert _study_rows(user, "old") == {table: [] for table in _STUDY_TABLES}
    assert _study_rows(user, "kept") == kept
    detail = harness.knowledge(user, "GET", f"/points/{point_id}").json()
    assert len(detail["answers"]) == 1


@BOTH_BACKENDS
def test_purging_a_knowledge_point_keeps_the_quiz_question_without_it(harness):
    user = harness.alice
    point_id, question_id = _study(harness, user, "lecture")
    settled = get_quiz_store().get_question(user, question_id)
    assert (settled.point_id, settled.answer_id is not None) == (point_id, True)
    assert harness.knowledge(user, "DELETE", f"/points/{point_id}").status_code == 200
    harness.age("knowledge_points", point_id, 8)

    assert trash.purge_expired().purged == 1

    question = get_quiz_store().get_question(user, question_id)
    assert (question.point_id, question.answer_id) == (None, None)
    assert question.settlement == settled.settlement


@BOTH_BACKENDS
def test_purging_a_note_removes_its_task_conversations_and_preserves_ambiguous_history(harness):
    from datetime import datetime, timezone

    from app.chat.attachments import AttachmentNotFoundError, load_attachment, save_attachment
    from app.chat.service import conversation_service
    from app.persistence.chat import NewMessage

    harness.put_note(harness.alice, "old", file_name="extra-note.md")
    harness.put_note(harness.alice, "old-extra", file_name="note.md")
    ambiguous_key = "old-extra-note.md"

    def message(message_id: str, *attachment_ids: str) -> NewMessage:
        return NewMessage(
            id=message_id,
            role="user",
            content="question",
            created_at=datetime.now(timezone.utc).replace(tzinfo=None),
            extra_metadata={"attachments": [{"id": attachment_id} for attachment_id in attachment_ids]},
        )

    def attachment_exists(user: str, attachment_id: str) -> bool:
        try:
            load_attachment(user, attachment_id)
        except AttachmentNotFoundError:
            return False
        return True

    target_attachment = save_attachment(harness.alice, "target.txt", b"target").id
    neighbor_attachment = save_attachment(harness.alice, "neighbor.txt", b"neighbor").id
    shared_attachment = save_attachment(harness.alice, "shared.txt", b"shared").id
    ambiguous_attachment = save_attachment(harness.alice, "ambiguous.txt", b"ambiguous").id
    unrelated_attachment = save_attachment(harness.alice, "unrelated.txt", b"unrelated").id
    other_attachment = save_attachment(harness.bob, "other.txt", b"other").id

    target = conversation_service.create_conversation(
        harness.alice,
        "about old",
        "old",
        messages=[message("m-target", target_attachment, shared_attachment)],
    )
    neighbor = conversation_service.create_conversation(
        harness.alice,
        "about neighbor",
        "old-extra",
        messages=[message("m-neighbor", neighbor_attachment, shared_attachment)],
    )
    ambiguous = conversation_service.create_conversation(
        harness.alice,
        "ambiguous composite",
        ambiguous_key,
        messages=[message("m-ambiguous", ambiguous_attachment)],
    )
    unrelated = conversation_service.create_conversation(
        harness.alice,
        "unrelated",
        "other-note",
        messages=[message("m-unrelated", unrelated_attachment)],
    )
    other = conversation_service.create_conversation(
        harness.bob,
        "other user",
        "old",
        messages=[message("m-other", other_attachment)],
    )

    assert conversation_service.note_conversation_attachment_ids(harness.alice, "old") == {
        target_attachment,
        shared_attachment,
    }

    assert harness.call(harness.alice, "DELETE", "/task/old").status_code == 200
    assert harness.call(harness.alice, "DELETE", "/trash/note/old").status_code == 200

    assert conversation_service.get_conversation(target.id, harness.alice) is None
    assert conversation_service.get_messages(target.id, harness.alice) == []
    assert conversation_service.get_conversation(neighbor.id, harness.alice) is not None
    assert conversation_service.get_conversation(ambiguous.id, harness.alice) is not None
    assert conversation_service.get_conversation(unrelated.id, harness.alice) is not None
    assert conversation_service.get_conversation(other.id, harness.bob) is not None
    assert not attachment_exists(harness.alice, target_attachment)
    assert attachment_exists(harness.alice, neighbor_attachment)
    assert attachment_exists(harness.alice, shared_attachment)
    assert attachment_exists(harness.alice, ambiguous_attachment)
    assert attachment_exists(harness.alice, unrelated_attachment)
    assert attachment_exists(harness.bob, other_attachment)
    assert harness.stored_files(harness.alice, "old-extra")

    assert harness.call(harness.alice, "DELETE", "/task/old-extra").status_code == 200
    harness.age("note_trash", "old-extra", 8)
    assert trash.purge_expired().purged == 1

    assert conversation_service.get_conversation(neighbor.id, harness.alice) is None
    assert not attachment_exists(harness.alice, neighbor_attachment)
    assert not attachment_exists(harness.alice, shared_attachment)
    assert conversation_service.get_conversation(ambiguous.id, harness.alice) is not None
    assert attachment_exists(harness.alice, ambiguous_attachment)
    assert attachment_exists(harness.alice, unrelated_attachment)
    assert attachment_exists(harness.bob, other_attachment)


def _pending_chat(harness, key: str) -> str:
    user = harness.alice
    response = harness.api(
        user, "POST", "/api/conversations/",
        json={
            "title": "note", "note_id": key, "note_id_format": "canonical",
            "messages": [{"id": uuid.uuid4().hex, "role": "user", "content": "original"}],
        },
    )
    assert response.status_code == 200, response.text
    chat_id = response.json()["id"]
    with trash_store._transaction() as tx:
        tx.execute("UPDATE chat_conversations SET legacy_note_state='pending' WHERE id=:id", {"id": chat_id})
    return chat_id


def _history_ids(harness, key):
    response = harness.api(harness.alice, "GET", "/api/conversations/", params={"note_id": key})
    assert response.status_code == 200, response.text
    return [entry["id"] for entry in response.json()]


def test_only_explicit_current_history_is_bound_when_a_legacy_key_names_another_document(harness):
    user = harness.alice
    filename = "original.md"
    key = f"lecture-{filename}"
    harness.put_note(user, "lecture", file_name=filename)
    old = _pending_chat(harness, key)
    harness.put_note(user, key, file_name="another.md")
    search_index.upsert_note(user, key, "another.md", NOTE)

    url = "/api/conversations/"
    assert harness.call(user, "GET", "/chat-note-ids").json()[key] is None
    assert _history_ids(harness, "lecture") == []
    assert _history_ids(harness, key) == []
    assert harness.api(user, "POST", url, json={"note_id": key}).status_code == 409
    stable = {"note_id": key, "note_id_format": "canonical"}
    created = harness.api(user, "POST", url, json={**stable, "title": "current"})
    assert created.status_code == 200, created.text
    current = created.json()["id"]
    assert harness.api(user, "GET", url + current).json()["note_id"] == key
    listed = harness.api(user, "GET", url, params=stable).json()
    assert [row["id"] for row in listed] == [current]
    assert {row["id"]: row["note_id"] for row in harness.api(user, "GET", url).json()} == {
        old: None, current: key,
    }
    detail = harness.api(user, "GET", url + old).json()
    assert detail["note_id"] is None and detail["messages"][0]["content"] == "original"
    assert harness.api(harness.bob, "GET", url + old).status_code == 404
    for scope in ({}, {"note_id": key}):
        hits = harness.api(user, "GET", "/api/search", params={"types": "conversation", "q": "note", **scope})
        group = hits.json()["groups"][0]
        assert group["status"] == "ok"
        assert [(hit["id"], hit["note_kind"], hit["note_id"]) for hit in group["items"]] == (
            [] if scope else [(old, None, None)]
        )
    assert harness.call(user, "DELETE", f"/task/{key}").status_code == 200
    assert harness.call(user, "DELETE", f"/trash/note/{key}").status_code == 200
    assert harness.api(user, "GET", url + current).status_code == 404
    assert harness.api(user, "GET", url + old).status_code == 200


def test_claimed_snapshot_participates_in_chat_migration(harness, monkeypatch):
    from types import SimpleNamespace

    user = harness.alice
    owner = "prior_" + user
    raw = "week-one-第一周.md"
    monkeypatch.setattr(settings, "S3_LEGACY_BUCKET_NAME", settings.S3_BUCKET_NAME)
    monkeypatch.setattr(note_routes, "find_claimed_legacy_namespace", lambda _: SimpleNamespace(owner_key=owner))
    try:
        harness.put_note(owner, "week", file_name="新版.md")
        harness.put_file(owner, "week", "note_history/20261219T000000.000000Z~rename~one-第一周.md")
        cid = _pending_chat(harness, raw)
        assert harness.call(user, "GET", "/chat-note-ids").json()[raw] == "week"
        assert harness.api(user, "GET", f"/api/conversations/{cid}").json()["note_id"] == "week"
        assert _history_ids(harness, "week-one") == []
    finally:
        _remove_namespace(owner)


def _upload_paper(harness, user: str, *paragraphs: str) -> str:
    from tests.paper_reader.conftest import translation_payload

    paragraphs = paragraphs or ("Uploaded paper paragraph.",)
    payload = translation_payload(*paragraphs)
    lines = [(72, 108 + 16 * i, text) for i, text in enumerate(paragraphs)]
    pdf = make_pdf([Page(text=lines, size=(612, 792))])

    upload = harness.api(user, "POST", "/api/paper_reader/upload", data={"display_name": "Paper"}, files={
        "pdf_file": ("test.pdf", pdf, "application/pdf"),
        "json_file": ("test.json", json.dumps(payload).encode(), "application/json"),
    })
    assert upload.status_code == 200, upload.text
    return upload.json()["task_id"]


def test_generated_note_migrates_by_its_short_id_and_rename_snapshot(harness):
    user = harness.alice
    folder = "26-02-14-15-30-a3b7f2"
    job = str(uuid.uuid4())
    harness.add_task(user, job, folder, "completed")
    harness.put_note(user, folder, file_name="第一课.md")
    key = f"{folder}-第一课.md"
    cid = _pending_chat(harness, key)
    renamed = harness.call(user, "PATCH", f"/task/{folder}/title", json={"new_title": "中文长标题" * 12})
    assert renamed.status_code == 200, renamed.text
    assert harness.call(user, "GET", "/chat-note-ids").json()[key] == folder
    assert harness.api(harness.bob, "GET", f"/api/conversations/{cid}").status_code == 404
    assert harness.api(user, "GET", f"/api/conversations/{cid}").json()["note_id"] == folder
    assert _history_ids(harness, job) == []
    assert _history_ids(harness, folder) == [cid]


def test_unavailable_inventory_keeps_migration_pending_and_reports_the_error(harness, monkeypatch):
    from app.document_parsing import unfinished_folders

    user = harness.alice
    harness.put_note(user, "archive", file_name="历史.md")
    cid = _pending_chat(harness, "archive-历史.md")

    def unavailable(_username, **kwargs):
        raise OSError("storage unavailable")

    with monkeypatch.context() as mp:
        mp.setattr(unfinished_folders, "task_folder_inventory", unavailable)
        assert harness.api(user, "GET", "/api/conversations/").status_code == 503
        assert harness.call(user, "GET", "/chat-note-ids").status_code == 503
    assert _history_ids(harness, "archive") == [cid]


@pytest.fixture
def local_chat_storage(harness, monkeypatch):
    with monkeypatch.context() as disk:
        disk.setattr(settings, "S3_ENDPOINT_URL", "")
        disk.setattr(settings, "S3_BUCKET_NAME", "my-app-storage")
        disk.setattr(UniversalFileHandler, "_get_s3_key_from_path", staticmethod(lambda path: None))
        yield harness


@pytest.mark.parametrize("history", [False, True])
def test_incomplete_local_scan_defers_chat_ownership_until_recovery(local_chat_storage, monkeypatch, history):
    import os
    from pathlib import Path

    h = local_chat_storage
    user, key = h.alice, "week-one-复习.md"
    h.put_note(user, "week", file_name="one-复习.md")
    h.put_note(user, "week-one", file_name="新版.md" if history else "复习.md")
    unreadable = Path(resolve_user_task_folder(user, "week-one"))
    if history:
        h.put_file(user, "week-one", "note_history/20261219T000000Z~rename~复习.md")
        unreadable /= "note_history"
    cid = _pending_chat(h, key)
    scan = os.scandir

    def interrupted(path="."):
        if isinstance(path, (str, os.PathLike)) and Path(path) == unreadable:
            raise OSError(5, "interrupted directory scan")
        return scan(path)

    with monkeypatch.context() as failure:
        failure.setattr(os, "scandir", interrupted)
        assert h.call(user, "GET", "/chat-note-ids").status_code == 503
        assert h.api(user, "GET", "/api/conversations/", params={"note_id": "week"}).status_code == 503
        with trash_store._transaction() as tx:
            rows = tx.query("SELECT note_id, legacy_note_state FROM chat_conversations WHERE id=:id", {"id": cid})
        assert rows == [{"note_id": key, "legacy_note_state": "pending"}]
    assert h.call(user, "GET", "/chat-note-ids").json()[key] is None
    assert _history_ids(h, "week") == []
    assert h.api(user, "GET", f"/api/conversations/{cid}").json()["note_id"] is None


def test_a_renamed_note_keeps_and_purges_conversations_under_its_task_id(harness):
    from datetime import datetime, timezone

    from app.chat.attachments import AttachmentNotFoundError, load_attachment, save_attachment
    from app.chat.service import conversation_service
    from app.persistence.chat import NewMessage

    harness.put_note(harness.alice, "lecture", file_name="Old title.md")
    attachment = save_attachment(harness.alice, "renamed.txt", b"renamed").id
    conversation = conversation_service.create_conversation(
        harness.alice,
        "about lecture",
        "lecture",
        messages=[
            NewMessage(
                id="m-renamed",
                role="user",
                content="question",
                created_at=datetime.now(timezone.utc).replace(tzinfo=None),
                extra_metadata={"attachments": [{"id": attachment}]},
            )
        ],
    )

    renamed = harness.call(harness.alice, "PATCH", "/task/lecture/title", json={"new_title": "New title"})
    assert renamed.status_code == 200, renamed.text

    listed = conversation_service.list_conversations(harness.alice, note_id="lecture")
    assert [item.conversation.id for item in listed] == [conversation.id]

    assert harness.call(harness.alice, "DELETE", "/task/lecture").status_code == 200
    assert harness.call(harness.alice, "DELETE", "/trash/note/lecture").status_code == 200

    assert conversation_service.get_conversation(conversation.id, harness.alice) is None
    try:
        load_attachment(harness.alice, attachment)
    except AttachmentNotFoundError:
        pass
    else:
        raise AssertionError("The renamed note's exclusive attachment survived the purge")


def test_purging_a_note_clears_task_conversations_for_legacy_and_multiple_root_files(harness):
    from datetime import datetime, timezone

    from app.chat.attachments import AttachmentNotFoundError, load_attachment, save_attachment
    from app.chat.service import conversation_service
    from app.persistence.chat import NewMessage

    task_id = "two-root"
    harness.put_note(harness.alice, task_id, markdown="# A\n\nfirst\n", file_name="A.md")
    harness.put_note(harness.alice, task_id, markdown="# Z\n\nsecond\n", file_name="Z.md")
    legacy_key = f"users/{harness.alice}/task/{task_id}/Legacy.md"
    assert S3Service().put_object_bytes(legacy_key, b"# Legacy\n\nlegacy\n", content_type="text/markdown")

    attachment = save_attachment(harness.alice, "legacy.txt", b"legacy").id
    conversation = conversation_service.create_conversation(
        harness.alice,
        "about two-root",
        task_id,
        messages=[
            NewMessage(
                id="m-two-root",
                role="user",
                content="question",
                created_at=datetime.now(timezone.utc).replace(tzinfo=None),
                extra_metadata={"attachments": [{"id": attachment}]},
            )
        ],
    )

    assert harness.call(harness.alice, "DELETE", f"/task/{task_id}").status_code == 200
    assert harness.call(harness.alice, "DELETE", f"/trash/note/{task_id}").status_code == 200

    assert conversation_service.get_conversation(conversation.id, harness.alice) is None
    try:
        load_attachment(harness.alice, attachment)
    except AttachmentNotFoundError:
        pass
    else:
        raise AssertionError("The exclusive attachment survived the purge")
    assert harness.stored_files(harness.alice, task_id) == []
    assert S3Service().list_files(prefix=f"users/{harness.alice}/task/{task_id}/") == []


@BOTH_BACKENDS
def test_purged_folder_and_course_release_their_members_for_good(harness):
    folder = harness.create_folder(harness.alice)
    course = harness.create_course(harness.alice)
    harness.put_note(harness.alice, "lecture")
    assert harness.call(harness.alice, "PATCH", "/task/lecture/course", json={"course_id": course["id"]}).status_code == 200
    harness.call(harness.alice, "PATCH", "/task/lecture/folder", json={"folder_id": folder["id"]})
    harness.call(harness.alice, "DELETE", f"/folders/{folder['id']}")
    harness.call(harness.alice, "DELETE", f"/courses/{course['id']}")
    harness.age("note_folders", folder["id"], 8)
    harness.age("courses", course["id"], 8)

    assert trash.purge_expired().purged == 2

    assert harness.trash_list(harness.alice) == []
    assert not harness.row_exists("note_folders", folder["id"])
    assert not harness.row_exists("courses", course["id"])
    assert harness.membership("lecture") == (None, None)
    assert harness.listed_ids(harness.alice) == ["lecture"]


@BOTH_BACKENDS
def test_expired_item_cannot_be_restored_even_before_it_is_purged(harness):
    harness.put_note(harness.alice, "lecture")
    harness.call(harness.alice, "DELETE", "/task/lecture")
    harness.age("note_trash", "lecture", 8)

    assert harness.trash_list(harness.alice) == []
    assert harness.call(harness.alice, "POST", "/trash/note/lecture/restore").status_code == 404
    assert harness.listed_ids(harness.alice) == []


@BOTH_BACKENDS
def test_the_periodic_celery_task_purges_every_users_expired_items(harness):
    from app.notes.trash_tasks import purge_expired_trash_task

    for user in (harness.alice, harness.bob):
        harness.put_note(user, "old")
        harness.call(user, "DELETE", "/task/old")
        harness.age("note_trash", "old", 8)

    assert purge_expired_trash_task() == 2

    for user in (harness.alice, harness.bob):
        assert harness.stored_files(user, "old") == []


def test_listing_the_trash_purges_the_callers_expired_items(harness):
    harness.put_note(harness.alice, "mine")
    harness.put_note(harness.bob, "theirs")
    harness.call(harness.alice, "DELETE", "/task/mine")
    harness.call(harness.bob, "DELETE", "/task/theirs")
    for task in ("mine", "theirs"):
        harness.age("note_trash", task, 7)
        harness.age_hours("note_trash", task, 1)

    harness.trash_list(harness.alice)

    assert harness.stored_files(harness.alice, "mine") == []
    assert harness.stored_files(harness.bob, "theirs"), "another user's expired items wait for the periodic purge"


@BOTH_BACKENDS
def test_a_failing_item_stays_in_the_trash_and_does_not_block_the_rest(harness, monkeypatch):
    for task in ("broken", "fine"):
        harness.put_note(harness.alice, task)
        harness.call(harness.alice, "DELETE", f"/task/{task}")
        harness.age("note_trash", task, 8)
    real_purge = trash.purge_note

    def flaky(username, clerk_user_id, task_id):
        if task_id == "broken":
            raise RuntimeError("storage unavailable")
        return real_purge(username, clerk_user_id, task_id)

    monkeypatch.setattr(trash, "purge_note", flaky)

    outcome = trash.purge_expired()

    assert (outcome.purged, outcome.failed) == (1, 1)
    assert harness.stored_files(harness.alice, "fine") == []
    assert harness.stored_files(harness.alice, "broken")
    assert harness.row_exists("note_trash", "broken")
    monkeypatch.setattr(trash, "purge_note", real_purge)
    assert trash.purge_expired().purged == 1
    assert harness.stored_files(harness.alice, "broken") == []


# --- Permanent delete and empty trash ------------------------------------------------------


@BOTH_BACKENDS
def test_delete_permanently_removes_one_item_and_empty_trash_removes_the_rest(harness):
    harness.put_note(harness.alice, "one")
    harness.put_note(harness.alice, "two")
    folder = harness.create_folder(harness.alice)
    for task in ("one", "two"):
        harness.call(harness.alice, "DELETE", f"/task/{task}")
    harness.call(harness.alice, "DELETE", f"/folders/{folder['id']}")

    assert harness.call(harness.alice, "DELETE", "/trash/note/one").status_code == 200
    assert harness.stored_files(harness.alice, "one") == []
    assert harness.row_exists("note_trash", "one")
    assert harness.trash_ids(harness.alice) == {("note", "two"), ("folder", folder["id"])}
    assert harness.call(harness.alice, "DELETE", "/trash/note/one").status_code == 200

    emptied = harness.call(harness.alice, "DELETE", "/trash/")

    assert emptied.status_code == 200
    assert emptied.json() == {"success": True, "purged": 2}
    assert harness.trash_list(harness.alice) == []
    assert harness.stored_files(harness.alice, "two") == []
    assert not harness.row_exists("note_folders", folder["id"])


@BOTH_BACKENDS
def test_delete_permanently_leaves_a_live_row_of_every_kind_alone(harness):
    from app.chat.service import conversation_service

    user = harness.alice
    conversation = conversation_service.create_conversation(user, title="Entropy notes", note_id="note-1")
    point = harness.create_point(user, "Entropy")
    folder = harness.create_folder(user, "Week 1")
    course = harness.create_course(user, "Course")
    harness.put_note(user, "live")

    for kind, item_id in (
        ("note", "live"),
        ("conversation", conversation.id),
        ("knowledge_point", point["id"]),
        ("folder", folder["id"]),
        ("course", course["id"]),
    ):
        assert harness.call(user, "DELETE", f"/trash/{kind}/{item_id}").status_code == 404

    assert harness.knowledge(user, "GET", f"/points/{point['id']}").status_code == 200
    assert harness.stored_files(user, "live")
    assert harness.listed_ids(user) == ["live"]
    assert harness.folder_ids(user) == [folder["id"]]
    assert harness.course_ids(user) == [course["id"]]
    assert conversation_service.get_conversation(conversation.id, user) is not None
    assert harness.trash_list(user) == []


# --- Late writes after deletion and the retained marker -----------------------------------


@BOTH_BACKENDS
def test_delete_unfinished_note_keeps_its_marker_until_late_writes_are_swept_and_settled(harness):
    user = harness.alice
    task = "draft"
    harness.put_file(user, task, "raw.pdf", "pdf bytes")
    harness.add_task(user, "gen-old", task, "processing")
    folder = resolve_user_task_folder(user, task)
    workspace = workspace_for_task_folder(str(folder))
    artifacts = get_artifact_store()

    deleted = harness.call(user, "DELETE", f"/task/{task}")

    assert deleted.status_code == 200
    assert deleted.json()["restorable"] is False
    assert harness.trash_list(user) == []
    assert harness.stored_files(user, task) == []
    assert not harness.row_exists("task_jobs", task)
    assert harness.row_exists("note_trash", task)

    # A still-running writer lands files, an artifact, and a task row after the delete response.
    harness.put_file(user, task, "late.md", "# Late\n")
    artifacts.put_text(workspace, "note.final", "note", "# Late")
    harness.add_task(user, "gen-late", task, "processing")

    listed = harness.api(user, "GET", "/api/file_parser/tasks").json()["tasks"]
    assert task not in [entry["short_id"] for entry in listed]
    retry = harness.api(user, "POST", "/api/file_parser/task/gen-late/retry", data={"model": "gpt-4o-mini"})
    assert retry.status_code == 404
    assert harness.call(user, "GET", f"/task/{task}/content").status_code == 404
    assert harness.call(user, "GET", f"/task/{task}/markdown/late.md").status_code == 404

    assert trash.purge_expired().purged == 1
    assert harness.stored_files(user, task) == []
    assert artifacts.list_heads(workspace) == []
    assert not harness.row_exists("task_jobs", "gen-late")
    assert harness.row_exists("note_trash", task)

    # Clean, but the claim has not settled yet: the row stays for another round.
    assert trash.purge_expired().purged == 0
    assert harness.row_exists("note_trash", task)

    harness.age_hours("note_trash", task, 25)
    assert trash.purge_expired().purged == 1
    assert not harness.row_exists("note_trash", task)


@BOTH_BACKENDS
def test_a_failed_background_sweep_keeps_the_marker_and_the_delete_still_succeeds(harness, monkeypatch):
    user = harness.alice
    task = "lecture"
    harness.put_note(user, task)

    real_delete = S3Service.delete_file

    def reject_note(self, key, *args, **kwargs):
        if key.endswith(f"/{task}/note.md"):
            return False
        return real_delete(self, key, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(S3Service, "delete_file", reject_note)
        assert harness.call(user, "DELETE", "/task/lecture").status_code == 200
        response = harness.call(user, "DELETE", f"/trash/note/{task}")
        assert response.status_code == 200
        assert response.json()["success"] is True

    assert harness.row_exists("note_trash", task)
    assert harness.stored_files(user, task)
    assert harness.call(user, "GET", f"/task/{task}/content").status_code == 404
    assert harness.call(user, "POST", f"/trash/note/{task}/restore").status_code == 404

    assert trash.purge_expired().purged == 1
    assert harness.stored_files(user, task) == []
    assert harness.row_exists("note_trash", task)
    harness.age_hours("note_trash", task, 25)
    assert trash.purge_expired().purged == 1
    assert not harness.row_exists("note_trash", task)


# --- Import of a shared note ----------------------------------------------------------------


@BOTH_BACKENDS
def test_importing_a_shared_note_again_brings_back_the_trashed_import(harness):
    harness.put_note(harness.alice, "lecture")
    share = harness.call(harness.alice, "POST", "/task/lecture/share", json={"duration_days": 7}).json()
    first = harness.call(harness.bob, "POST", f"/shared/{share['share_id']}/import")
    assert first.status_code == 200, first.text
    imported = first.json()["imported_task_id"]
    assert harness.call(harness.bob, "DELETE", f"/task/{imported}").status_code == 200

    again = harness.call(harness.bob, "POST", f"/shared/{share['share_id']}/import")

    assert again.status_code == 200
    assert again.json()["imported_task_id"] == imported
    assert harness.listed_ids(harness.bob) == [imported]
    assert harness.trash_ids(harness.bob) == set()


class _RecordingTrashTransaction:
    def __init__(self, calls: list[tuple[str, dict]], item_id: str):
        self.calls = calls
        self.item_id = item_id

    def query(self, sql: str, parameters: dict | None = None) -> list[dict]:
        self.calls.append((sql, dict(parameters or {})))
        return [{"item_id": self.item_id}]

    def execute(self, sql: str, parameters: dict | None = None) -> int:
        self.calls.append((sql, dict(parameters or {})))
        return 1


def _record_trash_parameters(monkeypatch) -> list[tuple[str, dict]]:
    calls: list[tuple[str, dict]] = []

    @contextmanager
    def transaction():
        yield _RecordingTrashTransaction(calls, "item-1")

    monkeypatch.setattr(trash_store, "_transaction", transaction)
    return calls


@pytest.mark.parametrize("kind", ["note", "folder", "course", "conversation", "knowledge_point"])
def test_trashing_rows_sends_no_unused_name_parameter(kind, monkeypatch):
    calls = _record_trash_parameters(monkeypatch)

    assert trash_store.TrashStore().trash("user-1", kind, "item-1", name="Week 1") is True

    assert calls
    assert all(parameters == {"id": "item-1", "clerk_user_id": "user-1"} for _, parameters in calls)


@pytest.mark.parametrize("kind", ["cheatsheet", "explanation", "translation"])
def test_trashing_artifact_markers_sends_the_display_name(kind, monkeypatch):
    calls = _record_trash_parameters(monkeypatch)

    assert trash_store.TrashStore().trash("user-1", kind, "item-1", name="Week 1") is True

    assert len(calls) == 1
    sql, parameters = calls[0]
    assert ":name" in sql
    assert parameters == {"id": "item-1", "clerk_user_id": "user-1", "name": "Week 1"}


# --- File-backed artifacts: cheat sheets, explanations, paper translations ---------------------


def _seed_sheet(user: str, sheet_id: str, title: str, markdown: str = "# Memory\n\nTLB.\n") -> None:
    SheetArtifacts(user).save(
        SheetMeta(
            id=sheet_id,
            scope_type="note",
            scope_id="lecture",
            title=title,
            model="gpt-6-luna",
            created_at="2026-12-15T12:00:00Z",
            total_tokens=10,
            note_count=1,
            point_count=0,
            omitted_points=0,
            personalized=False,
            sources_truncated=False,
        ),
        markdown,
    )


def _explanation(summary: str = "A TLB keeps recent translations.") -> dict:
    return {
        "mode": "draw",
        "summary": summary,
        "diagram": {"title": "TLB", "alt": "CPU asks the TLB", "svg": "<svg viewBox='0 0 10 10'></svg>"},
        "steps": [],
        "model": "qwen3.8:27b",
    }


def _save_explanation(user: str, summary: str = "A TLB keeps recent translations.", *, task_id: str = "lecture") -> dict:
    store_explanation(user, user, task_id, ExplanationBody(**_explanation(summary)))
    stored = VibeArtifacts(user).read_explanation(task_id)
    assert stored is not None
    return stored


def test_cheatsheet_purge_failure_keeps_the_item_for_retry(harness, monkeypatch):
    sheet_id = "20261215T120001-abcdef"
    _seed_sheet(harness.alice, sheet_id, "Retry sheet")
    assert harness.api(harness.alice, "DELETE", f"/api/cheatsheets/{sheet_id}").status_code == 200
    harness.age("artifact_trash", sheet_id, 8)

    with monkeypatch.context() as broken:
        broken.setattr(SheetArtifacts, "remove", lambda self, _sheet_id: False)
        outcome = trash.purge_expired(harness.alice)
    assert (outcome.purged, outcome.failed) == (0, 1)
    assert harness.row_exists("artifact_trash", sheet_id)

    assert trash.purge_expired(harness.alice).purged == 1
    assert not harness.row_exists("artifact_trash", sheet_id)
    assert SheetArtifacts(harness.alice).get(sheet_id) is None


@BOTH_BACKENDS
def test_cheatsheet_delete_restore_download_and_purge(harness):
    sheet_id = "20261215T120000-abcdef"
    title = '../速记 / TLB: "x".'
    markdown = "# 速记\n\nTLB caches pages.\n"
    _seed_sheet(harness.alice, sheet_id, title, markdown)

    downloaded = harness.api(harness.alice, "GET", f"/api/cheatsheets/{sheet_id}/download")
    assert downloaded.status_code == 200, downloaded.text
    assert downloaded.text == markdown
    assert downloaded.headers["content-type"].startswith("text/markdown")
    assert downloaded.headers["x-content-type-options"] == "nosniff"
    header = downloaded.headers["content-disposition"]
    assert header.startswith('attachment; filename="')
    filename = unquote(header.split("filename*=UTF-8''", 1)[1])
    assert filename.endswith(".md") and "TLB" in filename
    assert all(char not in filename for char in '/\\:*?"<>|')
    assert ".." not in filename

    assert harness.api(harness.bob, "GET", f"/api/cheatsheets/{sheet_id}/download").status_code == 404
    assert harness.api(harness.bob, "DELETE", f"/api/cheatsheets/{sheet_id}").status_code == 404
    assert [item["id"] for item in harness.api(harness.alice, "GET", "/api/cheatsheets").json()] == [sheet_id]

    deleted = harness.api(harness.alice, "DELETE", f"/api/cheatsheets/{sheet_id}")
    assert deleted.status_code == 200 and deleted.json() == {"success": True}
    assert harness.api(harness.alice, "GET", f"/api/cheatsheets/{sheet_id}").status_code == 404
    assert harness.api(harness.alice, "GET", f"/api/cheatsheets/{sheet_id}/download").status_code == 404
    assert harness.api(harness.alice, "GET", "/api/cheatsheets").json() == []
    entries = harness.trash_list(harness.alice)
    assert [(entry["kind"], entry["id"], entry["name"]) for entry in entries] == [("cheatsheet", sheet_id, title)]

    restored = harness.call(harness.alice, "POST", f"/trash/cheatsheet/{sheet_id}/restore")
    assert restored.status_code == 200
    assert harness.api(harness.alice, "GET", f"/api/cheatsheets/{sheet_id}").json()["markdown"] == markdown
    assert harness.api(harness.alice, "GET", f"/api/cheatsheets/{sheet_id}/download").text == markdown
    assert harness.trash_list(harness.alice) == []

    assert harness.api(harness.alice, "DELETE", f"/api/cheatsheets/{sheet_id}").status_code == 200
    harness.age("artifact_trash", sheet_id, 8)
    outcome = trash.purge_expired(harness.alice)
    assert (outcome.purged, outcome.failed) == (1, 0)
    assert not harness.row_exists("artifact_trash", sheet_id)
    assert harness.trash_list(harness.alice) == []
    assert SheetArtifacts(harness.alice).get(sheet_id) is None
    assert harness.api(harness.alice, "GET", f"/api/cheatsheets/{sheet_id}/download").status_code == 404


@BOTH_BACKENDS
def test_explanation_delete_restore_and_purge_on_both_backends(harness):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/explanation"
    _save_explanation(harness.alice, "First take.")
    first = harness.api(harness.alice, "GET", path)
    assert first.status_code == 200, first.text
    assert first.json()["previous"] is None

    assert harness.api(harness.bob, "DELETE", path).status_code == 404
    assert harness.api(harness.bob, "GET", path).status_code == 404

    deleted = harness.api(harness.alice, "DELETE", path)
    assert deleted.status_code == 200
    delete_id = deleted.json()["delete_id"]
    assert deleted.json() == {"success": True, "delete_id": delete_id}
    assert harness.api(harness.alice, "DELETE", path).status_code == 404
    assert harness.api(harness.alice, "GET", path).status_code == 404
    entries = harness.trash_list(harness.alice)
    assert [(entry["kind"], entry["name"]) for entry in entries] == [("explanation", "Quantum")]
    assert entries[0]["id"] == delete_id
    assert delete_id.startswith("lecture.") and len(delete_id) == len("lecture.") + 12
    assert VibeArtifacts(harness.alice).read_explanation("lecture") is None
    assert VibeArtifacts(harness.alice).read_deleted_explanation(delete_id)["summary"] == "First take."

    assert harness.call(harness.bob, "POST", f"/trash/explanation/{delete_id}/restore").status_code == 404
    assert harness.call(harness.bob, "DELETE", f"/trash/explanation/{delete_id}").status_code == 404
    assert harness.call(harness.alice, "POST", f"/trash/explanation/{delete_id}/restore").status_code == 200
    restored = harness.api(harness.alice, "GET", path)
    assert restored.status_code == 200 and restored.json()["summary"] == "First take."
    assert harness.trash_list(harness.alice) == []

    assert harness.api(harness.alice, "DELETE", path).status_code == 200
    second_id = harness.trash_list(harness.alice)[0]["id"]
    harness.age("artifact_trash", second_id, 8)
    outcome = trash.purge_expired(harness.alice)
    assert (outcome.purged, outcome.failed) == (1, 0)
    assert not harness.row_exists("artifact_trash", second_id)
    assert VibeArtifacts(harness.alice).read_deleted_explanation(second_id) is None
    assert VibeArtifacts(harness.alice).read_explanation("lecture") is None
    assert harness.api(harness.alice, "GET", path).status_code == 404


def test_saving_a_new_explanation_keeps_the_deleted_one_in_the_trash(harness):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/explanation"
    artifacts = VibeArtifacts(harness.alice)
    _save_explanation(harness.alice, "First take.")
    _save_explanation(harness.alice, "Second take.")
    assert harness.api(harness.alice, "DELETE", path).status_code == 200
    old_id = harness.trash_list(harness.alice)[0]["id"]

    replaced = _save_explanation(harness.alice, "Fresh.")

    assert replaced["summary"] == "Fresh." and replaced.get("previous") is None
    assert [entry["id"] for entry in harness.trash_list(harness.alice)] == [old_id]
    assert harness.api(harness.alice, "GET", path).json()["summary"] == "Fresh."

    assert harness.call(harness.alice, "POST", f"/trash/explanation/{old_id}/restore").status_code == 200
    restored = harness.api(harness.alice, "GET", path).json()
    assert restored["summary"] == "Second take."
    assert restored["previous"]["summary"] == "First take."
    entries = harness.trash_list(harness.alice)
    assert [(entry["kind"], entry["name"]) for entry in entries] == [("explanation", "Quantum")]
    fresh_id = entries[0]["id"]
    assert fresh_id != old_id
    assert artifacts.read_deleted_explanation(fresh_id)["summary"] == "Fresh."

    assert harness.call(harness.alice, "POST", f"/trash/explanation/{fresh_id}/restore").status_code == 200
    again = harness.api(harness.alice, "GET", path).json()
    assert again["summary"] == "Fresh." and again["previous"] is None
    entries = harness.trash_list(harness.alice)
    assert len(entries) == 1 and entries[0]["id"] not in {old_id, fresh_id}
    assert artifacts.read_deleted_explanation(entries[0]["id"])["summary"] == "Second take."


def test_a_failed_explanation_restore_keeps_the_current_one_and_the_trash(harness, monkeypatch):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/explanation"
    artifacts = VibeArtifacts(harness.alice)
    _save_explanation(harness.alice, "Old.")
    assert harness.api(harness.alice, "DELETE", path).status_code == 200
    old_id = harness.trash_list(harness.alice)[0]["id"]
    _save_explanation(harness.alice, "New.")

    def fail_restore(self, clerk_user_id, kind, item_id):
        raise RuntimeError("database down")

    with monkeypatch.context() as broken:
        broken.setattr(trash_store.TrashStore, "restore", fail_restore)
        failed = harness.call(harness.alice, "POST", f"/trash/explanation/{old_id}/restore")

    assert failed.status_code == 503
    current = harness.api(harness.alice, "GET", path)
    assert current.status_code == 200
    assert current.json()["summary"] == "New."
    assert [entry["id"] for entry in harness.trash_list(harness.alice)] == [old_id]
    snapshots = S3Service().list_files(prefix=f"users/{harness.alice}/vibe_study/deleted_explanations/")
    assert [obj["name"] for obj in snapshots] == [
        f"users/{harness.alice}/vibe_study/deleted_explanations/{old_id}.json"
    ]

    restored = harness.call(harness.alice, "POST", f"/trash/explanation/{old_id}/restore")

    assert restored.status_code == 200
    assert harness.api(harness.alice, "GET", path).json()["summary"] == "Old."
    assert artifacts.read_deleted_explanation(old_id) is None


def test_a_failed_explanation_restore_discards_the_restored_file_when_there_was_no_current(harness, monkeypatch):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/explanation"
    _save_explanation(harness.alice, "Old.")
    assert harness.api(harness.alice, "DELETE", path).status_code == 200
    old_id = harness.trash_list(harness.alice)[0]["id"]

    def fail_restore(self, clerk_user_id, kind, item_id):
        raise RuntimeError("database down")

    with monkeypatch.context() as broken:
        broken.setattr(trash_store.TrashStore, "restore", fail_restore)
        failed = harness.call(harness.alice, "POST", f"/trash/explanation/{old_id}/restore")

    assert failed.status_code == 503
    assert harness.api(harness.alice, "GET", path).status_code == 404
    assert [entry["id"] for entry in harness.trash_list(harness.alice)] == [old_id]
    snapshots = S3Service().list_files(prefix=f"users/{harness.alice}/vibe_study/deleted_explanations/")
    assert [obj["name"] for obj in snapshots] == [
        f"users/{harness.alice}/vibe_study/deleted_explanations/{old_id}.json"
    ]

    restored = harness.call(harness.alice, "POST", f"/trash/explanation/{old_id}/restore")

    assert restored.status_code == 200
    assert harness.api(harness.alice, "GET", path).json()["summary"] == "Old."


def test_explanation_deletions_return_ids_that_restore_their_own_contents(harness):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/explanation"
    artifacts = VibeArtifacts(harness.alice)
    _save_explanation(harness.alice, "First take.")
    first = harness.api(harness.alice, "DELETE", path)
    assert first.status_code == 200
    assert first.json()["success"] is True
    first_id = first.json()["delete_id"]
    assert first_id.startswith("lecture.") and len(first_id) == len("lecture.") + 12
    assert artifacts.read_deleted_explanation(first_id)["summary"] == "First take."

    _save_explanation(harness.alice, "Second take.")
    second = harness.api(harness.alice, "DELETE", path)
    assert second.status_code == 200
    second_id = second.json()["delete_id"]
    assert second_id != first_id
    assert {entry["id"] for entry in harness.trash_list(harness.alice)} == {first_id, second_id}

    assert harness.call(harness.alice, "POST", f"/trash/explanation/{first_id}/restore").status_code == 200
    assert harness.api(harness.alice, "GET", path).json()["summary"] == "First take."
    assert harness.call(harness.alice, "POST", f"/trash/explanation/{second_id}/restore").status_code == 200
    assert harness.api(harness.alice, "GET", path).json()["summary"] == "Second take."


def test_a_failed_restore_snapshot_cleanup_keeps_both_explanations_reachable(harness, monkeypatch):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/explanation"
    artifacts = VibeArtifacts(harness.alice)
    _save_explanation(harness.alice, "Old.")
    deleted = harness.api(harness.alice, "DELETE", path)
    assert deleted.status_code == 200
    old_id = deleted.json()["delete_id"]
    _save_explanation(harness.alice, "New.")
    original_delete = VibeArtifacts.delete_deleted_explanation

    def fail_once(self, delete_id):
        if delete_id == old_id:
            raise FileArtifactError("storage down")
        return original_delete(self, delete_id)

    with monkeypatch.context() as broken:
        broken.setattr(VibeArtifacts, "delete_deleted_explanation", fail_once)
        restored = harness.call(harness.alice, "POST", f"/trash/explanation/{old_id}/restore")

    assert restored.status_code == 200, restored.text
    assert harness.api(harness.alice, "GET", path).json()["summary"] == "Old."
    entries = harness.trash_list(harness.alice)
    assert len(entries) == 1
    new_id = entries[0]["id"]
    assert new_id != old_id
    assert artifacts.read_deleted_explanation(new_id)["summary"] == "New."
    assert artifacts.read_deleted_explanation(old_id)["summary"] == "Old."

    assert harness.call(harness.alice, "POST", f"/trash/explanation/{new_id}/restore").status_code == 200
    assert harness.api(harness.alice, "GET", path).json()["summary"] == "New."
    entries = harness.trash_list(harness.alice)
    assert len(entries) == 1
    old_again_id = entries[0]["id"]
    assert artifacts.read_deleted_explanation(old_again_id)["summary"] == "Old."
    assert harness.call(harness.alice, "POST", f"/trash/explanation/{old_again_id}/restore").status_code == 200
    assert harness.api(harness.alice, "GET", path).json()["summary"] == "Old."


def test_a_failed_explanation_purge_keeps_the_entry_for_the_next_run(harness, monkeypatch):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/explanation"
    artifacts = VibeArtifacts(harness.alice)
    _save_explanation(harness.alice, "Expired.")
    deleted = harness.api(harness.alice, "DELETE", path)
    assert deleted.status_code == 200
    delete_id = deleted.json()["delete_id"]
    harness.age("artifact_trash", delete_id, 8)
    original_delete = VibeArtifacts.delete_deleted_explanation

    def fail_once(self, item_id):
        if item_id == delete_id:
            raise FileArtifactError("storage down")
        return original_delete(self, item_id)

    with monkeypatch.context() as broken:
        broken.setattr(VibeArtifacts, "delete_deleted_explanation", fail_once)
        outcome = trash.purge_expired(harness.alice)

    assert (outcome.purged, outcome.failed) == (0, 1)
    assert harness.row_exists("artifact_trash", delete_id)
    outcome = trash.purge_expired(harness.alice)
    assert (outcome.purged, outcome.failed) == (1, 0)
    assert not harness.row_exists("artifact_trash", delete_id)
    assert artifacts.read_deleted_explanation(delete_id) is None


def test_purge_all_of_note_clears_residual_explanation_snapshots_and_keeps_similar_task_ids(harness):
    from app.vibe_study.deleted_explanations import purge_all_of_note

    artifacts = VibeArtifacts(harness.alice)
    for task_id in ("task-1", "task-10"):
        harness.put_note(harness.alice, task_id)
        _save_explanation(harness.alice, f"Take of {task_id}.", task_id=task_id)
    residual_id = "task-1.0123456789ab"
    artifacts.write_deleted_explanation(residual_id, _explanation("Residual."))
    deleted_one = harness.api(harness.alice, "DELETE", "/api/vibe-study/notes/task-1/explanation")
    assert deleted_one.status_code == 200
    marked_id = deleted_one.json()["delete_id"]
    deleted_ten = harness.api(harness.alice, "DELETE", "/api/vibe-study/notes/task-10/explanation")
    assert deleted_ten.status_code == 200
    ten_id = deleted_ten.json()["delete_id"]

    purge_all_of_note(harness.alice, harness.alice, "task-1")

    assert artifacts.read_deleted_explanation(residual_id) is None
    assert artifacts.read_deleted_explanation(marked_id) is None
    assert not harness.row_exists("artifact_trash", marked_id)
    assert artifacts.read_deleted_explanation(ten_id)["summary"] == "Take of task-10."
    assert harness.row_exists("artifact_trash", ten_id)


def test_expiring_a_deleted_explanation_keeps_the_new_current_one(harness):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/explanation"
    artifacts = VibeArtifacts(harness.alice)
    _save_explanation(harness.alice, "Old.")
    assert harness.api(harness.alice, "DELETE", path).status_code == 200
    old_id = harness.trash_list(harness.alice)[0]["id"]
    _save_explanation(harness.alice, "Fresh.")
    harness.age("artifact_trash", old_id, 8)

    outcome = trash.purge_expired(harness.alice)

    assert (outcome.purged, outcome.failed) == (1, 0)
    assert not harness.row_exists("artifact_trash", old_id)
    assert artifacts.read_deleted_explanation(old_id) is None
    assert harness.api(harness.alice, "GET", path).json()["summary"] == "Fresh."
    assert harness.trash_list(harness.alice) == []


def test_a_failed_explanation_delete_keeps_the_current_explanation(harness, monkeypatch, failing_storage):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/explanation"
    artifacts = VibeArtifacts(harness.alice)
    _save_explanation(harness.alice, "Stored.")
    snapshots = f"users/{harness.alice}/vibe_study/deleted_explanations/"

    def fail_snapshot(self, delete_id, document):
        raise FileArtifactError("storage down")

    with monkeypatch.context() as broken:
        broken.setattr(VibeArtifacts, "write_deleted_explanation", fail_snapshot)
        failed = harness.api(harness.alice, "DELETE", path)
    assert failed.status_code == 503
    assert harness.api(harness.alice, "GET", path).json()["summary"] == "Stored."
    assert harness.trash_list(harness.alice) == []
    assert S3Service().list_files(prefix=snapshots) == []

    with failing_storage("DeleteObject", "/vibe_study/explanations/lecture.json"):
        failed = harness.api(harness.alice, "DELETE", path)
    assert failed.status_code == 503
    assert harness.api(harness.alice, "GET", path).json()["summary"] == "Stored."
    assert harness.trash_list(harness.alice) == []
    assert S3Service().list_files(prefix=snapshots) == []
    assert artifacts.read_explanation("lecture") is not None


@BOTH_BACKENDS
def test_permanent_delete_maps_artifact_store_errors_to_500_and_file_errors_to_503(harness, monkeypatch):
    store_failure, file_failure = "20261215T120003-aaaaaa", "20261215T120004-bbbbbb"
    _seed_sheet(harness.alice, store_failure, "Store failure sheet")
    _seed_sheet(harness.alice, file_failure, "File failure sheet")
    for sheet_id in (store_failure, file_failure):
        assert harness.api(harness.alice, "DELETE", f"/api/cheatsheets/{sheet_id}").status_code == 200

    def fail_with(error):
        def fail(self, _sheet_id):
            raise error

        return fail

    with monkeypatch.context() as broken:
        broken.setattr(SheetArtifacts, "remove", fail_with(ArtifactStoreError("artifact index unavailable")))
        failed = harness.call(harness.alice, "DELETE", f"/trash/cheatsheet/{store_failure}")
    assert failed.status_code == 500, failed.text
    assert harness.row_exists("artifact_trash", store_failure)

    with monkeypatch.context() as broken:
        broken.setattr(SheetArtifacts, "remove", fail_with(FileArtifactError("file storage unavailable")))
        failed = harness.call(harness.alice, "DELETE", f"/trash/cheatsheet/{file_failure}")
    assert failed.status_code == 503, failed.text
    assert harness.row_exists("artifact_trash", file_failure)

    for sheet_id in (store_failure, file_failure):
        assert harness.call(harness.alice, "DELETE", f"/trash/cheatsheet/{sheet_id}").status_code == 200
        assert not harness.row_exists("artifact_trash", sheet_id)
        assert SheetArtifacts(harness.alice).get(sheet_id) is None


def _seed_translation(user: str, task_id: str, file_name: str = "paper.md") -> dict:
    store = {
        "version": 1,
        "file_name": file_name,
        "target_language": "zh-CN",
        "blocks": {
            "p0-b1": {
                "source_text": "Hello world.",
                "source_hash": "hash-one",
                "translated_text": "你好世界。",
            },
            "p0-b2": {
                "source_text": "Second block.",
                "source_hash": "hash-two",
                "translated_text": "第二段。",
            },
        },
    }
    write_translation_store(user, task_id, store)
    return store


def _upload_translated_paper(harness) -> str:
    task_id = _upload_paper(harness, harness.alice, "Hello world.", "Second block.")
    _seed_translation(harness.alice, task_id)
    return task_id


@BOTH_BACKENDS
def test_translation_delete_restore_and_purge(harness):
    task_id = _upload_translated_paper(harness)
    endpoint = f"/api/paper_reader/task/{task_id}/translations"

    fetched = harness.api(harness.alice, "GET", endpoint, params={"file_name": "paper.md"})
    assert fetched.status_code == 200
    assert fetched.json()["translations"] == {"p0-b1": "你好世界。", "p0-b2": "第二段。"}

    assert harness.api(harness.bob, "GET", endpoint, params={"file_name": "paper.md"}).status_code == 404
    assert harness.api(harness.bob, "DELETE", endpoint, params={"file_name": "paper.md"}).status_code == 404
    assert (
        harness.api(
            harness.bob,
            "POST",
            f"{endpoint}/retranslate",
            json={
                "file_name": "paper.md",
                "model": "gpt-4o-mini",
                "provider": "openrouter",
                "target_language": "zh-CN",
                "block": {"id": "p0-b1", "text": "Hello world."},
            },
        ).status_code
        == 404
    )

    assert harness.api(harness.alice, "DELETE", endpoint, params={"file_name": "../escape.md"}).status_code == 400
    assert harness.api(harness.alice, "DELETE", endpoint, params={"file_name": "other.md"}).status_code == 404
    deleted = harness.api(harness.alice, "DELETE", endpoint, params={"file_name": "paper.md"})
    assert deleted.status_code == 200, deleted.text
    assert deleted.json() == {"success": True, "trash_id": task_id}
    assert harness.api(harness.alice, "DELETE", endpoint, params={"file_name": "paper.md"}).status_code == 404
    assert harness.api(harness.alice, "GET", endpoint, params={"file_name": "paper.md"}).json()["translations"] == {}
    assert [
        (entry["kind"], entry["id"], entry["name"]) for entry in harness.trash_list(harness.alice)
    ] == [("translation", task_id, "Paper")]
    retranslate = harness.api(
        harness.alice,
        "POST",
        f"{endpoint}/retranslate",
        json={
            "file_name": "paper.md",
            "model": "gpt-4o-mini",
            "provider": "openrouter",
            "target_language": "zh-CN",
            "block": {"id": "p0-b1", "text": "Hello world."},
        },
    )
    assert retranslate.status_code == 404

    assert harness.call(harness.alice, "POST", f"/trash/translation/{task_id}/restore").status_code == 200
    restored = harness.api(harness.alice, "GET", endpoint, params={"file_name": "paper.md"})
    assert restored.json()["translations"] == {"p0-b1": "你好世界。", "p0-b2": "第二段。"}
    assert harness.trash_list(harness.alice) == []

    assert harness.api(harness.alice, "DELETE", endpoint, params={"file_name": "paper.md"}).status_code == 200
    harness.age("artifact_trash", task_id, 8)
    outcome = trash.purge_expired(harness.alice)
    assert (outcome.purged, outcome.failed) == (1, 0)
    assert not harness.row_exists("artifact_trash", task_id)
    assert UniversalFileHandler.read_file(get_translation_store_path(harness.alice, task_id)) is None
    assert harness.api(harness.alice, "GET", endpoint, params={"file_name": "paper.md"}).json()["translations"] == {}


def test_purging_a_note_clears_its_trashed_artifact_markers(harness):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/explanation"
    artifacts = VibeArtifacts(harness.alice)
    delete_ids: list[str] = []
    for summary in ("First.", "Second."):
        _save_explanation(harness.alice, summary)
        assert harness.api(harness.alice, "DELETE", path).status_code == 200
        entries = harness.trash_list(harness.alice)
        delete_ids.append(next(entry["id"] for entry in entries if entry["id"] not in delete_ids))
    assert all(artifacts.read_deleted_explanation(delete_id) is not None for delete_id in delete_ids)
    _seed_translation(harness.alice, "lecture")
    assert trash.trash_artifact(harness.alice, "translation", "lecture", "paper.md")
    assert {entry["kind"] for entry in harness.trash_list(harness.alice)} == {"explanation", "translation"}

    assert harness.call(harness.alice, "DELETE", "/task/lecture").status_code == 200
    assert harness.call(harness.alice, "DELETE", "/trash/note/lecture").status_code == 200

    assert harness.trash_list(harness.alice) == []
    for delete_id in delete_ids:
        assert harness.row_exists("artifact_trash", delete_id) is False
        assert artifacts.read_deleted_explanation(delete_id) is None
    assert harness.row_exists("artifact_trash", "lecture") is False


def test_purging_a_claimed_deleted_explanation_keeps_a_new_save(harness, monkeypatch):
    harness.put_note(harness.alice, "lecture")
    path = "/api/vibe-study/notes/lecture/explanation"
    _save_explanation(harness.alice, "Old.")
    assert harness.api(harness.alice, "DELETE", path).status_code == 200
    delete_id = harness.trash_list(harness.alice)[0]["id"]

    original_claim = trash_store.TrashStore.claim_item
    threads: list[threading.Thread] = []
    responses: list = []

    def claim_then_save(self, clerk_user_id, kind, item_id):
        claimed = original_claim(self, clerk_user_id, kind, item_id)
        if claimed and kind == "explanation":
            def save():
                try:
                    _save_explanation(harness.alice, "Fresh after claim.")
                    responses.append(None)
                except Exception as exc:
                    responses.append(exc)

            thread = threading.Thread(target=save)
            threads.append(thread)
            thread.start()
        return claimed

    monkeypatch.setattr(trash_store.TrashStore, "claim_item", claim_then_save)
    user = CurrentUser(clerk_user_id=harness.alice, username=harness.alice, role="user")

    assert trash.purge_item(user, "explanation", delete_id) is True
    assert len(threads) == 1
    threads[0].join(timeout=30)
    assert not threads[0].is_alive()
    assert len(responses) == 1
    assert responses[0] is None, responses[0]
    stored = harness.api(harness.alice, "GET", path)
    assert stored.status_code == 200, stored.text
    assert stored.json()["summary"] == "Fresh after claim."
    assert harness.trash_list(harness.alice) == []
    assert VibeArtifacts(harness.alice).read_deleted_explanation(delete_id) is None


def test_purging_a_translation_removes_only_the_claimed_layer_after_a_new_save(harness, monkeypatch):
    from unittest.mock import patch

    task_id = _upload_translated_paper(harness)
    endpoint = f"/api/paper_reader/task/{task_id}/translations"
    assert (
        harness.api(harness.alice, "DELETE", endpoint, params={"file_name": "paper.md"}).status_code
        == 200
    )

    original_claim = trash_store.TrashStore.claim_item
    saved: list[dict] = []

    def claim_then_save(self, clerk_user_id, kind, item_id):
        claimed = original_claim(self, clerk_user_id, kind, item_id)
        if claimed and kind == "translation":
            with patch(
                "app.llm.gpt_handler.gpt_handler.generate_response",
                side_effect=[
                    {"choices": [{"message": {"content": "新译文一"}}]},
                    {"choices": [{"message": {"content": "新译文二"}}]},
                ],
            ):
                response = harness.api(
                    harness.alice,
                    "POST",
                    f"{endpoint}/generate",
                    json={
                        "file_name": "paper.md",
                        "model": "gpt-4o-mini",
                        "provider": "openrouter",
                        "target_language": "zh-CN",
                        "blocks": [
                            {"id": "p0-b1", "text": "Hello world."},
                            {"id": "p0-b2", "text": "Second block."},
                        ],
                    },
                )
            assert response.status_code == 200, response.text
            assert self.is_trashed(clerk_user_id, kind, item_id)
            saved.append(response.json())
        return claimed

    monkeypatch.setattr(trash_store.TrashStore, "claim_item", claim_then_save)
    user = CurrentUser(clerk_user_id=harness.alice, username=harness.alice, role="user")

    assert trash.purge_item(user, "translation", task_id) is True
    assert saved
    fetched = harness.api(harness.alice, "GET", endpoint, params={"file_name": "paper.md"})
    assert fetched.status_code == 200
    assert fetched.json()["translations"] == {"p0-b1": "新译文一", "p0-b2": "新译文二"}
    content = UniversalFileHandler.read_file(get_translation_store_path(harness.alice, task_id), strict=True)
    assert content
    assert "trashed_layers" not in json.loads(content)
    assert not harness.row_exists("artifact_trash", task_id)
    assert harness.trash_list(harness.alice) == []



@BOTH_BACKENDS
def test_batch_notes_scope_idempotency_and_search_visibility(harness, monkeypatch):
    h = harness
    owner = h.alice
    ids = ["one", "foreign", "missing", "paper", "unfinished", "two", "two"]
    for task_id in ("one", "paper", "two"):
        h.put_note(owner, task_id)
    h.put_file(owner, "unfinished", "input.pdf")
    h.put_note(h.bob, "foreign")
    monkeypatch.setattr("app.notes.operation_routes.paper_document_ids", lambda _: {"paper"})
    folder = h.create_folder(owner)["id"]
    course = h.create_course(owner)["id"]

    def batch(action, target=None, tasks=ids):
        response = h.call(owner, "POST", "/batch", json={"action": action, "task_ids": tasks, "target_id": target})
        assert response.status_code == 200, response.text
        return response.json()["results"]

    for size in (0, 101):
        assert h.call(owner, "POST", "/batch", json={"action": "delete", "task_ids": ["one"] * size}).status_code == 422
    trashed_folder = h.create_folder(owner, "Trashed folder")["id"]
    assert h.call(owner, "DELETE", f"/folders/{trashed_folder}").status_code == 200
    for action, target, detail in (
        ("move_course", h.create_course(h.bob)["id"], "Course not found"),
        ("move_folder", h.create_folder(h.bob)["id"], "Folder not found"),
        ("move_folder", trashed_folder, "Folder not found"),
    ):
        rejected = h.call(
            owner, "POST", "/batch", json={"action": action, "task_ids": ids, "target_id": target}
        )
        assert rejected.status_code == 404
        assert rejected.json()["detail"] == detail

    def check(results):
        assert [item["task_id"] for item in results if item["ok"]] == ["one", "two"]
        assert results[1:5] == [{"task_id": key, "ok": False, "error": "not_found"} for key in ids[1:5]]

    for action, target, field in (("move_folder", folder, "folder_id"), ("move_course", course, "course_id")):
        for _ in range(2):
            check(batch(action, target))
        assert {note["task_id"] for note in h.listed(owner) if note[field] == target} == {"one", "two"}
        for changed in (True, False):
            deleted = batch("delete")
            check(deleted)
            assert all(item["changed"] is changed for item in deleted if item["ok"])
            if changed:
                assert not ({"one", "two"} & set(h.search(owner, "needle")))
        assert not any(note[field] == target for note in h.listed(owner))
        assert not any(item["ok"] for item in batch(action, target))
        for task_id in ("one", "two", "foreign"):
            assert h.call(owner, "GET", f"/task/{task_id}/content").status_code == 404
        for _ in range(2):
            check(batch("restore"))
        assert {note["task_id"] for note in h.listed(owner) if note[field] == target} == {"one", "two"}
        assert {"one", "two"} <= set(h.search(owner, "needle"))
    assert h.listed_ids(h.bob) == ["foreign"]


@BOTH_BACKENDS
def test_batch_welcome_note_shared_id_uses_each_users_own_directory(harness):
    h = harness
    html = "<html><body>Welcome</body></html>"
    for user in (h.alice, h.bob):
        h.put_note(user, "welcome", html, file_name="welcome_note.html")
    pinned = h.call(h.alice, "PATCH", "/task/welcome/pin", json={"pinned": True})
    assert pinned.status_code == 200, pinned.text

    def batch(user: str, action: str, target: str | None = None) -> list[dict]:
        response = h.call(
            user,
            "POST",
            "/batch",
            json={"action": action, "task_ids": ["welcome"], "target_id": target},
        )
        assert response.status_code == 200, response.text
        return response.json()["results"]

    folder = h.create_folder(h.bob)["id"]
    assert batch(h.bob, "move_folder", folder) == [{"task_id": "welcome", "ok": False, "error": "not_found"}]
    assert h.membership("welcome") == (None, None)

    for owner, other in ((h.alice, h.bob), (h.bob, h.alice)):
        deleted = batch(owner, "delete")
        assert deleted == [{"task_id": "welcome", "ok": True, "changed": True}]
        assert h.listed_ids(owner) == []
        assert h.listed_ids(other) == ["welcome"]
        assert ("note", "welcome") in h.trash_ids(owner)
        assert ("note", "welcome") not in h.trash_ids(other)
        restored = batch(owner, "restore")
        assert restored == [{"task_id": "welcome", "ok": True}]
        assert h.listed_ids(owner) == ["welcome"]

    with trash_store._transaction() as tx:
        rows = tx.query(
            "SELECT clerk_user_id, note_pinned FROM task_jobs WHERE id = :id",
            {"id": "welcome"},
        )
    assert rows == [{"clerk_user_id": h.alice, "note_pinned": True}]


def test_batch_continues_after_storage_failure(harness, monkeypatch):
    for task_id in ("broken", "ok"):
        harness.put_note(harness.alice, task_id)
    original = trash.trash_notes

    def fail_broken(username, owner, task_ids):
        if "broken" in task_ids:
            raise RuntimeError("simulated failure")
        return original(username, owner, task_ids)

    monkeypatch.setattr("app.notes.operation_routes.BATCH_SLICE_SIZE", 1)
    monkeypatch.setattr(trash, "trash_notes", fail_broken)
    response = harness.call(
        harness.alice, "POST", "/batch", json={"action": "delete", "task_ids": ["broken", "ok"]}
    )
    assert response.status_code == 200
    assert response.json()["results"] == [
        {"task_id": "broken", "ok": False, "error": "failed"},
        {"task_id": "ok", "ok": True, "changed": True},
    ]
    assert harness.listed_ids(harness.alice) == ["broken"]


def test_batch_returns_retryable_for_work_past_time_budget(harness, monkeypatch):
    h = harness
    ids = ["a", "b", "c"]
    for task_id in ids:
        h.put_note(h.alice, task_id)
    operations = pytest.importorskip("app.notes.operation_routes")

    class Clock:
        now = 0.0

        def monotonic(self):
            return self.now

    clock = Clock()
    original = getattr(trash, "trash_notes", None)

    def slow_trash(username, owner, task_ids):
        result = original(username, owner, task_ids)
        clock.now += getattr(operations, "BATCH_TIME_BUDGET_SECONDS", 20.0) + 1
        return result

    monkeypatch.setattr(operations, "time", clock)
    monkeypatch.setattr(operations, "BATCH_SLICE_SIZE", 1, raising=False)
    monkeypatch.setattr(trash, "trash_notes", slow_trash, raising=False)
    response = h.call(h.alice, "POST", "/batch", json={"action": "delete", "task_ids": ids})
    assert response.status_code == 200
    assert response.json()["results"] == [
        {"task_id": "a", "ok": True, "changed": True},
        {"task_id": "b", "ok": False, "error": "failed", "retryable": True},
        {"task_id": "c", "ok": False, "error": "failed", "retryable": True},
    ]
    assert set(h.listed_ids(h.alice)) == {"b", "c"}


def test_batch_rejects_overlong_ids(harness):
    h = harness
    h.put_note(h.alice, "one")
    long_id = "x" * 300
    too_many = h.call(
        h.alice, "POST", "/batch", json={"action": "delete", "task_ids": [long_id]}
    )
    assert too_many.status_code == 422
    long_target = h.call(
        h.alice,
        "POST",
        "/batch",
        json={"action": "move_folder", "task_ids": ["one"], "target_id": long_id},
    )
    assert long_target.status_code == 422


@BOTH_BACKENDS
def test_concurrent_batch_trash_and_restore_retries_are_idempotent(harness, monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    h = harness
    h.put_note(h.alice, "a")
    barrier = threading.Barrier(2, timeout=10)

    class CoordinatedTransaction:
        def __init__(self, transaction):
            self._transaction = transaction
            self._statements = 0

        def query(self, sql, parameters=None):
            rows = self._transaction.query(sql, parameters)
            statement = sql.lstrip().upper()
            first_statements = self._statements == 0
            self._statements += 1
            if first_statements and statement.startswith("SELECT") and "NOTE_TRASH" in statement:
                barrier.wait()
            return rows

        def execute(self, sql, parameters=None):
            self._statements += 1
            return self._transaction.execute(sql, parameters)

    real_transaction = trash_store._transaction

    @contextmanager
    def coordinated_transaction():
        with real_transaction() as transaction:
            yield CoordinatedTransaction(transaction)

    def run_both(call):
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(call) for _ in range(2)]
            return [future.result(timeout=15) for future in futures]

    monkeypatch.setattr(trash_store, "_transaction", coordinated_transaction)
    trash_results = run_both(lambda: trash.trash_notes(h.alice, h.alice, ["a"]))
    monkeypatch.setattr(trash_store, "_transaction", real_transaction)

    assert sorted([sorted(newly) for newly, _ in trash_results]) == [[], ["a"]]
    for newly, already in trash_results:
        if newly:
            assert newly == {"a"} and already == set()
        else:
            assert already == {"a"}
    assert h.row_exists("note_trash", "a")

    monkeypatch.setattr(trash_store, "_transaction", coordinated_transaction)
    user = CurrentUser(clerk_user_id=h.alice, username=h.alice, role="user")
    restore_results = run_both(lambda: trash.restore_notes(user, ["a"], {"a": "note.md"}))
    monkeypatch.setattr(trash_store, "_transaction", real_transaction)

    assert sorted([sorted(restored) for restored, _ in restore_results]) == [[], ["a"]]
    for restored, still_trashed in restore_results:
        assert still_trashed == set()
    assert not h.row_exists("note_trash", "a")


@BOTH_BACKENDS
def test_public_share_lifecycle(harness):
    from concurrent.futures import ThreadPoolExecutor

    owner, other = harness.alice, harness.bob
    task = uuid.uuid4().hex
    harness.put_note(owner, task)
    path = f"/task/{task}/share"

    def publish():
        return harness.call(owner, "POST", path, json={"duration_days": 7}).json()["share_id"]

    token = publish()
    assert len(token) >= 43 and token != task and publish() == token
    link = f"/api/html_notes/shared/{token}"
    assert harness.client.get(f"/api/html_notes/shared/{task}").status_code == 404
    assert harness.call(other, "GET", "/shares").json() == []
    assert harness.call(other, "POST", path, json={"duration_days": 7}).status_code == 404
    assert harness.call(other, "DELETE", path).status_code == 404
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert all(
            response.status_code == 200 and "task_id" not in response.json()
            for response in pool.map(harness.client.get, [link] * 8)
        )
    row, = harness.call(owner, "GET", "/shares").json()
    assert row["title"] == "note"
    assert row["visit_count"] == 8 and row["last_visited_at"]
    with trash_store._transaction() as tx:
        tx.execute("UPDATE note_shares SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 day' WHERE token = :token",
                   {"token": token})
    assert harness.client.get(link).status_code == 404
    assert not harness.call(owner, "GET", "/shares").json()[0]["is_active"]
    renewal = {"duration_days": 30, "share_id": token}
    assert harness.call(owner, "POST", path, json=renewal).json()["is_active"]
    assert harness.call(other, "DELETE", path, json={"share_id": token}).status_code == 404
    assert harness.call(owner, "DELETE", path, json={"share_id": token}).status_code == 200
    assert harness.call(owner, "POST", path, json=renewal).status_code == 404
    assert harness.client.get(link).status_code == 404
    replacement = publish()
    assert replacement != token
    assert harness.call(owner, "DELETE", path, json={"share_id": token}).status_code == 404
    assert harness.call(owner, "POST", path, json=renewal).status_code == 404
    assert harness.client.get(link).status_code == 404
    assert harness.call(other, "POST", f"/shared/{token}/import").status_code == 404
    assert harness.call(owner, "GET", path).json()["visit_count"] == 0

    assert harness.call(owner, "DELETE", f"/task/{task}").status_code == 200
    assert harness.call(owner, "GET", "/shares").json() == []
    assert harness.call(owner, "DELETE", "/trash/").json()["purged"] == 1
    harness.put_note(owner, task)
    assert harness.call(owner, "GET", "/shares").json() == []
    assert harness.client.get(f"/api/html_notes/shared/{replacement}").status_code == 404


def test_untrashed_source_check_uses_provided_session(monkeypatch):
    from fastapi import HTTPException

    class FalsySession:
        def __bool__(self):
            return False

        def get(self, model, key):
            assert model is NoteTrash
            assert key == ("owner", "task")
            return object()

    class Share:
        owner_clerk_user_id = "owner"
        source_task_id = "task"

    def unexpected_store():
        raise AssertionError("provided session must be used for the trash check")

    monkeypatch.setattr(trash_store, "get_trash_store", unexpected_store)
    with pytest.raises(HTTPException) as raised:
        share_routes._require_untrashed_source(Share(), session=FalsySession())
    assert raised.value.status_code == 404


def test_hard_delete_forgets_share(harness):
    task = uuid.uuid4().hex
    harness.put_note(harness.alice, task)
    path = f"/task/{task}"
    share = harness.call(harness.alice, "POST", path + "/share", json={"duration_days": 1}).json()
    harness.put_file(harness.alice, task, "raw.pdf")
    key = next(key for key in harness.stored_files(harness.alice, task) if key.endswith("note.md"))
    S3Service().delete_file(key)
    assert harness.call(harness.alice, "DELETE", path).json()["restorable"] is False
    harness.put_note(harness.alice, task)
    assert harness.call(harness.alice, "GET", path + "/share").status_code == 404
    assert harness.client.get("/api/html_notes" + share["share_path"]).status_code == 404


def test_concurrent_share_creation_keeps_requested_expiry(harness):
    from concurrent.futures import ThreadPoolExecutor
    from datetime import datetime, timedelta, timezone

    task = uuid.uuid4().hex
    harness.put_note(harness.alice, task)
    path = f"/task/{task}/share"
    now = datetime.now(timezone.utc)

    def publish():
        return harness.call(harness.alice, "POST", path, json={"duration_days": 7})

    with ThreadPoolExecutor(max_workers=8) as pool:
        responses = list(pool.map(lambda _: publish(), range(8)))

    assert [response.status_code for response in responses] == [200] * 8
    token, = {response.json()["share_id"] for response in responses}
    for response in responses:
        expires_at = datetime.fromisoformat(response.json()["expires_at"])
        assert abs(expires_at - now - timedelta(days=7)) < timedelta(seconds=30)

    created = harness.call(harness.alice, "GET", path).json()
    renewed = harness.call(
        harness.alice, "POST", path, json={"duration_days": 7, "share_id": token},
    ).json()
    created_expiry = datetime.fromisoformat(created["expires_at"])
    renewed_expiry = datetime.fromisoformat(renewed["expires_at"])
    assert abs(renewed_expiry - created_expiry - timedelta(days=7)) < timedelta(seconds=30)


def test_expired_active_share_creation_rotates_token(harness):
    task = uuid.uuid4().hex
    harness.put_note(harness.alice, task)
    path = f"/task/{task}/share"
    old_token = harness.call(harness.alice, "POST", path, json={"duration_days": 1}).json()["share_id"]
    old_link = f"/api/html_notes/shared/{old_token}"
    assert harness.client.get(old_link).status_code == 200
    with trash_store._transaction() as tx:
        tx.execute(
            "UPDATE note_shares SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 hour' WHERE token = :token",
            {"token": old_token},
        )
    assert harness.client.get(old_link).status_code == 404

    created = harness.call(harness.alice, "POST", path, json={"duration_days": 1})
    assert created.status_code == 200
    updated = created.json()
    assert updated["share_id"] != old_token
    assert updated["visit_count"] == 0
    assert updated["is_active"] is True
    assert harness.client.get(old_link).status_code == 404
    assert harness.client.get(f"/api/html_notes/shared/{updated['share_id']}").status_code == 200


def test_share_creation_title_uses_file_metadata_without_reading_content(harness, monkeypatch):
    task = uuid.uuid4().hex
    harness.put_note(harness.alice, task, file_name="Optics.md")

    def fail_read(*args, **kwargs):
        raise AssertionError("share creation must not read note content")

    monkeypatch.setattr(share_helpers, "_read_file_content", fail_read)
    created = harness.call(harness.alice, "POST", f"/task/{task}/share", json={"duration_days": 1})
    assert created.status_code == 200
    assert created.json()["title"] == "Optics"


def _backdate_stored_files(monkeypatch) -> None:
    """Report every object stored so far as a minute older: storage keeps whole seconds only."""
    stored = {(obj["name"], obj["last_modified"]) for obj in S3Service().list_files(prefix="users/")}
    for method in ("list_files", "list_files_strict"):
        real = getattr(S3Service, method)

        def listed(self, *args, _real=real, **kwargs):
            return [
                {**obj, "last_modified": obj["last_modified"] - timedelta(minutes=1)}
                if (obj["name"], obj["last_modified"]) in stored
                else obj
                for obj in _real(self, *args, **kwargs)
            ]

        monkeypatch.setattr(S3Service, method, listed)


def _note_files(harness, user, task):
    prefix = f"users/{user}/tasks/{task}/"
    return sorted(
        name.removeprefix(prefix)
        for name in harness.stored_files(user, task)
        if name.endswith(".md") and "/" not in name.removeprefix(prefix)
    )


def test_failed_old_file_deletion_versions_the_new_text_and_a_retry_converges(harness, monkeypatch):
    from app.notes import note_helpers, note_store

    user, task = harness.alice, "week-one"
    note_store.save_note(user, task, "# 旧标题\n\n正文\n", source="generate", file_name="旧标题.md")
    before = harness.call(user, "GET", f"/task/{task}/content").json()
    _backdate_stored_files(monkeypatch)
    storage = note_helpers.S3Service()

    def refuse(**_kwargs):
        raise OSError("storage unavailable during deletion")

    with monkeypatch.context() as outage:
        outage.setattr(storage.s3_client, "delete_object", refuse)
        outage.setattr(note_helpers, "S3Service", lambda: storage)
        failed = harness.call(user, "PATCH", f"/task/{task}/title", json={"new_title": "新标题"})

    assert failed.status_code == 500, failed.text
    after = harness.call(user, "GET", f"/task/{task}/content").json()
    assert "# 新标题" in after["content"]
    assert after["version"] == before["version"] + 1
    stale = harness.call(user, "PUT", f"/task/{task}/note", json={"version": before["version"], "content": "# stale"})
    assert stale.status_code == 409, stale.text

    retried = harness.call(user, "PATCH", f"/task/{task}/title", json={"new_title": "第三标题"})

    assert retried.status_code == 200, retried.text
    assert _note_files(harness, user, task) == ["第三标题.md"]
    current = harness.call(user, "GET", f"/task/{task}/content").json()
    assert "# 第三标题" in current["content"] and current["version"] == after["version"] + 1


def test_failed_rename_write_keeps_the_old_text_and_version(harness, monkeypatch):
    from app.notes import note_store

    user, task = harness.alice, "week-one"
    note_store.save_note(user, task, "# 旧标题\n\n正文\n", source="generate", file_name="旧标题.md")
    before = harness.call(user, "GET", f"/task/{task}/content").json()
    write = UniversalFileHandler.write_file

    def refuse_new_name(path, *args, **kwargs):
        return False if path.endswith("新标题.md") else write(path, *args, **kwargs)

    with monkeypatch.context() as outage:
        outage.setattr(UniversalFileHandler, "write_file", staticmethod(refuse_new_name))
        failed = harness.call(user, "PATCH", f"/task/{task}/title", json={"new_title": "新标题"})

    assert failed.status_code == 500, failed.text
    assert harness.call(user, "GET", f"/task/{task}/content").json() == before
    assert _note_files(harness, user, task) == ["旧标题.md"]


def _register_data_api_owner(harness, user: str) -> None:
    if harness.kind != "data_api":
        return
    with trash_store._transaction() as tx:
        tx.execute(
            """INSERT INTO users (id, clerk_issuer, clerk_subject, verified_email_normalized,
            storage_owner_key, balance, status)
            VALUES (CAST(:id AS uuid), :issuer, :subject, :email, :owner, 0, 'active')
            ON CONFLICT (clerk_issuer, clerk_subject) DO NOTHING""",
            {
                "id": str(uuid.uuid4()),
                "issuer": settings.CLERK_ISSUER,
                "subject": user,
                "email": f"{user}@example.test".lower(),
                "owner": user,
            },
        )


@BOTH_BACKENDS
def test_trashed_ids_of_owner_lists_kind_rows_including_expired(harness):
    for user in (harness.alice, harness.bob):
        _register_data_api_owner(harness, user)
    assert trash.trash_artifact(harness.alice, "translation", "paper-old", "old.md")
    assert trash.trash_artifact(harness.alice, "translation", "paper-new", "new.md")
    assert trash.trash_artifact(harness.alice, "explanation", "explain-1", "exp.json")
    assert trash.trash_artifact(harness.bob, "translation", "paper-bob", "bob.md")
    harness.age("artifact_trash", "paper-old", 8)

    store = trash_store.get_trash_store()

    assert store.trashed_ids_of_owner(harness.alice, "translation") == {"paper-old", "paper-new"}
    assert store.trashed_ids_of_owner(harness.bob, "translation") == {"paper-bob"}
    assert store.trashed_ids_of_owner(harness.alice, "explanation") == {"explain-1"}


def test_paper_parse_tasks_follow_paper_trash_while_other_types_follow_notes(harness):
    from types import SimpleNamespace

    from app.document_parsing.task_service import TaskType

    user = harness.alice
    _register_data_api_owner(harness, user)
    with trash_store._transaction() as tx:
        tx.execute(
            """INSERT INTO artifact_trash (clerk_user_id, kind, item_id, name, deleted_at)
            VALUES (:user, 'paper', 'shared', 'paper.pdf', CURRENT_TIMESTAMP)""",
            {"user": user},
        )
    paper = {"short_id": "shared", "type": "paper_parse"}
    slides = {"short_id": "shared", "type": "slides"}
    assert trash.task_is_trashed(user, paper) is True
    assert trash.task_is_trashed(user, slides) is False
    current_user = CurrentUser(clerk_user_id=user, username=user, role="user")
    assert trash.visible_tasks(current_user, [paper, slides]) == [slides]
    with pytest.raises(HTTPException) as exc:
        trash.ensure_live_task(user, paper)
    assert exc.value.status_code == 404

    with trash_store._transaction() as tx:
        tx.execute(
            "DELETE FROM artifact_trash WHERE clerk_user_id = :user AND kind = 'paper' AND item_id = 'shared'",
            {"user": user},
        )
        tx.execute(
            """INSERT INTO note_trash (clerk_user_id, task_id, deleted_at)
            VALUES (:user, 'shared-note', CURRENT_TIMESTAMP)""",
            {"user": user},
        )
    paper_note = SimpleNamespace(short_id="shared-note", type=TaskType.PAPER_PARSE)
    note = SimpleNamespace(short_id="shared-note", type=TaskType.NOTE_GENERATION)
    assert trash.task_is_trashed(user, paper_note) is False
    assert trash.task_is_trashed(user, note) is True
    assert trash.visible_tasks(current_user, [paper_note, note]) == [paper_note]
