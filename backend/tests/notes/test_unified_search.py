"""`GET /api/search` behavior on both persistence backends.

Tests run against the RDS Data API store, whose SQL runs on a scratch Postgres migrated with the
packaged `sql/*.sql` files; `BOTH_BACKENDS` marks the main hit and tenant isolation tests, which
also run against the SQLAlchemy store (the test Postgres). Notes are
keyword-projection rows plus their task row; papers are real objects in the isolated object storage.
"""

from __future__ import annotations

import json
import time
import uuid
from datetime import UTC, datetime

import pytest
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient
from sqlalchemy import bindparam, text
from sqlmodel import Session, SQLModel, create_engine

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import (
    ArtifactTrash,
    AuthUser,
    Course,
    NoteFolder,
    NoteSearchDocument,
    NoteSearchState,
    NoteTrash,
    TaskJob,
)
from app.main import app
from app.notes import search_index
from app.paper_reader.storage_service import (
    PAPER_READER_MARKDOWN_FILE,
    PAPER_READER_METADATA_FILE,
    build_paper_reader_s3_key,
)
from app.persistence import artifacts as data_api_artifacts
from app.persistence import chat as data_api_chat
from app.persistence import courses as data_api_courses
from app.persistence import legacy_namespace
from app.persistence import note_folders as data_api_folders
from app.persistence import task_jobs as data_api_tasks
from app.persistence.chat import ConversationSearch, title_pattern
from app.persistence.knowledge_points import DataApiKnowledgeStore
from app.shared.document_ownership import invalidate_paper_document_ids
from app.shared.s3_service import S3Service
from tests.notes.data_api_scratch import scratch_database as scratch_database_context

TRUNCATE = (
    "courses, task_jobs, note_trash, note_folders, note_search_documents, note_search_states, "
    "chat_conversations, chat_messages, knowledge_points"
)
TOKEN = "entropy"
DAY = 86_400


def titles(group: dict) -> list[str]:
    return [item["title"] for item in group["items"]]


class Harness:
    """HTTP calls for two users plus the storage and projection writes the search reads."""

    def __init__(self, kind: str, users: tuple[str, str]):
        self.kind = kind
        self.alice, self.bob = users
        self.client = TestClient(app)

    # --- HTTP -------------------------------------------------------------------------

    def api(self, user: str, method: str, path: str, **kwargs):
        return self.client.request(method, path, headers={"x-test-user": user}, **kwargs)

    def notes(self, user: str, method: str, path: str, **kwargs):
        return self.api(user, method, f"/api/html_notes{path}", **kwargs)

    def groups(self, user: str, **params) -> dict[str, dict]:
        response = self.api(user, "GET", "/api/search", params=params)
        assert response.status_code == 200, response.text
        return {group["type"]: group for group in response.json()["groups"]}

    def search_payload(self, user: str, **params) -> dict:
        response = self.api(user, "GET", "/api/search", params=params)
        assert response.status_code == 200, response.text
        return response.json()

    def create_course(self, user: str, name: str) -> dict:
        response = self.notes(user, "POST", "/courses/", json={"name": name})
        assert response.status_code == 201, response.text
        return response.json()

    def create_folder(self, user: str, name: str, course_id: str | None = None) -> dict:
        body = {"name": name}
        if course_id is not None:
            body["course_id"] = course_id
        response = self.notes(user, "POST", "/folders/", json=body)
        assert response.status_code == 201, response.text
        return response.json()

    def create_point(self, user: str, term: str, definition: str = "") -> dict:
        response = self.api(user, "POST", "/api/knowledge/points", json={"term": term, "definition": definition})
        assert response.status_code == 201, response.text
        return response.json()

    def create_conversation(self, user: str, title: str, note_id: str | None = None) -> dict:
        body = {"title": title}
        if note_id is not None:
            body["note_id"] = note_id
        response = self.api(user, "POST", "/api/conversations/", json=body)
        assert response.status_code == 200, response.text
        return response.json()

    # --- storage and rows --------------------------------------------------------------

    def execute(self, sql: str, parameters: dict | None = None) -> None:
        with search_index._transaction() as tx:
            tx.execute(sql, parameters)

    def query(self, sql: str, parameters: dict | None = None) -> list[dict]:
        with search_index._transaction() as tx:
            return tx.query(sql, parameters)

    def add_task(self, user: str, task_id: str, *, course_id: str | None = None, folder_id: str | None = None) -> None:
        self.execute(
            """INSERT INTO task_jobs (id, clerk_user_id, type, status, short_id, course_id, folder_id,
            note_sort_order, note_pinned, model, original_filename, progress, created_at, updated_at)
            VALUES (:id, :user, 'note_generation', 'completed', :short_id, :course_id, :folder_id, 0, FALSE, '', '',
            0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)""",
            {"id": task_id, "user": user, "short_id": task_id, "course_id": course_id, "folder_id": folder_id},
        )

    def index_note(
        self,
        user: str,
        task_id: str,
        content: str,
        *,
        course_id: str | None = None,
        folder_id: str | None = None,
        modified_at: int | None = None,
        file_name: str = "note.md",
    ) -> str:
        """Give a note its task row and its keyword-projection row, as a note save would."""
        self.add_task(user, task_id, course_id=course_id, folder_id=folder_id)
        search_index.upsert_note(user, task_id, file_name, content, modified_at=modified_at)
        return task_id

    def put_paper(
        self,
        user: str,
        document_id: str,
        display_name: str,
        *,
        course_id: str | None = None,
        folder_id: str | None = None,
    ) -> str:
        storage = S3Service()
        metadata = {"display_name": display_name, "pdf_file_name": "paper.pdf", "json_file_name": ""}
        if course_id:
            metadata["course_id"] = course_id
        if folder_id:
            metadata["folder_id"] = folder_id
        assert storage.put_object_bytes(
            build_paper_reader_s3_key(user, document_id, PAPER_READER_METADATA_FILE),
            json.dumps(metadata).encode(),
        )
        assert storage.put_object_bytes(
            build_paper_reader_s3_key(user, document_id, PAPER_READER_MARKDOWN_FILE),
            f"# {display_name}\n\n{TOKEN} in the body\n".encode(),
        )
        # A real upload goes through the paper routes, which drop the cached paper listing.
        invalidate_paper_document_ids(user)
        return document_id

    def create_paper_folder(self, user: str, name: str, course_id: str | None = None) -> dict:
        response = self.api(
            user,
            "POST",
            "/api/paper_reader/folders",
            json={"folder_id": str(uuid.uuid4()), "name": name, "course_id": course_id},
        )
        assert response.status_code == 201, response.text
        return response.json()

    def delete_paper_folder(self, user: str, folder: dict) -> None:
        response = self.api(
            user,
            "DELETE",
            f"/api/paper_reader/folders/{folder['id']}",
            params={"base_version": folder["version"]},
        )
        assert response.status_code == 200, response.text

    def age(self, table: str, item_id: str, days: int) -> None:
        """Pretend a row was last touched `days` ago."""
        self.execute(
            f"UPDATE {table} SET updated_at = CURRENT_TIMESTAMP - INTERVAL '{days} days' WHERE CAST(id AS text) = :id",
            {"id": item_id},
        )


def _remove_namespace(username: str) -> None:
    storage = S3Service()
    for item in storage.list_files(prefix=f"users/{username}/"):
        storage.delete_file(item["name"])


@pytest.fixture(scope="module")
def scratch_database():
    with scratch_database_context("test_unified_search_data_api", TRUNCATE) as database:
        yield database


BOTH_BACKENDS = pytest.mark.parametrize("harness", ["data_api", "sqlalchemy"], indirect=True)


@pytest.fixture
def harness(request, monkeypatch, scratch_database):
    users = (f"search_alice_{uuid.uuid4().hex[:8]}", f"search_bob_{uuid.uuid4().hex[:8]}")

    def fake_current_user(request: Request) -> CurrentUser:
        clerk_user_id = request.headers.get("x-test-user")
        if clerk_user_id is None:
            raise HTTPException(401, "Sign in to search")
        return CurrentUser(clerk_user_id=clerk_user_id, username=clerk_user_id, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_current_user)

    if getattr(request, "param", "data_api") == "data_api":
        scratch_database.reset()
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        store = DataApiKnowledgeStore(scratch_database)
        monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_store", lambda: store)
        for module in (
            data_api_artifacts,
            data_api_chat,
            data_api_courses,
            data_api_folders,
            data_api_tasks,
            search_index,
            legacy_namespace,
        ):
            monkeypatch.setattr(module, "_database", lambda: scratch_database)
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
    with Session(engine) as session:
        for statement in (
            "DELETE FROM chat_messages WHERE conversation_id IN (SELECT id FROM chat_conversations WHERE clerk_user_id IN :users)",
            "DELETE FROM chat_conversations WHERE clerk_user_id IN :users",
            "DELETE FROM knowledge_points WHERE clerk_user_id IN :users",
            "DELETE FROM task_jobs WHERE clerk_user_id IN :users",
            "DELETE FROM note_trash WHERE clerk_user_id IN :users",
            "DELETE FROM note_search_documents WHERE username IN :users",
            "DELETE FROM note_search_states WHERE username IN :users",
            "DELETE FROM note_folders WHERE clerk_user_id IN :users",
            "DELETE FROM courses WHERE clerk_user_id IN :users",
            "DELETE FROM auth_users WHERE clerk_user_id IN :users",
        ):
            session.execute(
                text(statement).bindparams(bindparam("users", expanding=True)),
                {"users": list(users)},
            )
        session.commit()


@pytest.fixture
def library(harness):
    """One matching hit per group for alice, so a query can be checked group by group."""
    search_index.mark_ready(harness.alice)
    course = harness.create_course(harness.alice, f"{TOKEN} 101")
    folder = harness.create_folder(harness.alice, f"{TOKEN}-readings", course["id"])
    note = harness.index_note(
        harness.alice,
        "note-entropy",
        f"# {TOKEN}\n\nThe {TOKEN} sentence.\n",
        course_id=course["id"],
        folder_id=folder["id"],
    )
    conversation = harness.create_conversation(harness.alice, f"{TOKEN} questions", note)
    point = harness.create_point(harness.alice, TOKEN, "disorder of a system")
    paper = harness.put_paper(harness.alice, "paper-entropy", f"{TOKEN} paper", course_id=course["id"])
    return {
        "course": course,
        "folder": folder,
        "note": note,
        "conversation": conversation,
        "point": point,
        "paper": paper,
    }


@BOTH_BACKENDS
def test_every_group_returns_its_own_hit_with_navigation_fields(harness, library):
    groups = harness.groups(harness.alice, q=TOKEN)

    assert [group["status"] for group in groups.values()] == ["ok"] * 6
    note = groups["note"]["items"][0]
    assert note["task_id"] == library["note"]
    assert note["course_id"] == library["course"]["id"] and note["course_name"] == f"{TOKEN} 101"
    assert note["folder_id"] == library["folder"]["id"] and note["folder_name"] == f"{TOKEN}-readings"
    assert TOKEN in note["snippet"]
    assert groups["course"]["items"][0]["id"] == library["course"]["id"]
    assert groups["folder"]["items"][0]["id"] == library["folder"]["id"]
    assert groups["knowledge"]["items"][0]["id"] == library["point"]["id"]
    assert groups["paper"]["items"][0]["id"] == library["paper"]
    hit = groups["conversation"]["items"][0]
    assert hit["id"] == library["conversation"]["id"]
    assert hit["note_id"] == library["note"] and hit["note_kind"] == "note"


def test_types_selects_the_groups(harness, library):
    groups = harness.groups(harness.alice, q=TOKEN, types="note,paper")

    assert set(groups) == {"note", "paper"}
    assert groups["note"]["items"] and groups["paper"]["items"]


def test_the_course_filter_narrows_every_group_it_applies_to(
    harness,
    library,
):
    other = harness.create_course(harness.alice, "Statistics")
    other_folder = harness.create_folder(harness.alice, "Statistics readings", other["id"])
    harness.index_note(
        harness.alice, "note-stats", f"# {TOKEN} in statistics\n", course_id=other["id"], folder_id=other_folder["id"]
    )
    harness.put_paper(harness.alice, "paper-stats", f"{TOKEN} of dice", course_id=other["id"])

    groups = harness.groups(harness.alice, q=TOKEN, course_id=library["course"]["id"])

    assert [item["task_id"] for item in groups["note"]["items"]] == [library["note"]]
    assert titles(groups["folder"]) == [f"{TOKEN}-readings"]
    assert titles(groups["paper"]) == [f"{TOKEN} paper"]
    assert titles(groups["conversation"]) == [f"{TOKEN} questions"]
    assert titles(groups["course"]) == [f"{TOKEN} 101"]
    # Knowledge points have no course link yet, so the group is reported as skipped, not silently empty.
    assert groups["knowledge"]["status"] == "skipped"
    assert groups["knowledge"]["unsupported_filters"] == ["course"]
    assert (
        harness.search_payload(harness.alice, q=TOKEN, course_id=library["course"]["id"])["applied_filters"][
            "course_id"
        ]
        == library["course"]["id"]
    )


def test_the_folder_filter_follows_the_note_a_conversation_belongs_to(harness, library):
    elsewhere = harness.create_folder(harness.alice, "Lecture notes")
    note_elsewhere = harness.index_note(
        harness.alice, "note-elsewhere", f"# {TOKEN} elsewhere\n", folder_id=elsewhere["id"]
    )
    harness.create_conversation(harness.alice, f"{TOKEN} about elsewhere", note_elsewhere)

    groups = harness.groups(harness.alice, q=TOKEN, folder_id=library["folder"]["id"])

    assert [item["task_id"] for item in groups["note"]["items"]] == [library["note"]]
    assert titles(groups["conversation"]) == [f"{TOKEN} questions"]
    # Folders are contained in a course, not in another folder, and a course holds notes of many folders.
    assert groups["folder"]["status"] == "skipped"
    assert groups["course"]["status"] == "skipped"
    # Papers honour the folder filter, and no paper lives in a note folder.
    assert groups["paper"]["status"] == "ok"
    assert groups["paper"]["items"] == []


def test_the_note_filter_limits_every_group_to_one_note(harness, library):
    other_note = harness.index_note(harness.alice, "note-second", f"# second {TOKEN}\n")
    harness.create_conversation(harness.alice, f"{TOKEN} in the second note", other_note)

    groups = harness.groups(harness.alice, q=TOKEN, note_id=library["note"])

    assert [item["task_id"] for item in groups["note"]["items"]] == [library["note"]]
    assert titles(groups["conversation"]) == [f"{TOKEN} questions"]
    assert groups["folder"]["status"] == "skipped"
    assert groups["knowledge"]["status"] == "skipped"
    assert groups["paper"]["status"] == "skipped"


def test_an_empty_filter_value_means_uncategorized(harness, library):
    loose_note = harness.index_note(harness.alice, "note-loose", f"# loose {TOKEN}\n")
    loose_folder = harness.create_folder(harness.alice, f"{TOKEN} inbox")
    harness.create_conversation(harness.alice, f"{TOKEN} standalone")

    groups = harness.groups(harness.alice, q=TOKEN, course_id="")
    assert titles(groups["conversation"]) == [f"{TOKEN} standalone"]

    assert [item["task_id"] for item in groups["note"]["items"]] == [loose_note]
    assert titles(groups["folder"]) == [f"{TOKEN} inbox"]

    folders = harness.groups(harness.alice, q=TOKEN, folder_id="")
    assert [item["task_id"] for item in folders["note"]["items"]] == [loose_note]


def test_the_date_filter_keeps_one_day_and_excludes_the_next(harness, library):
    now = int(time.time())
    three_days_ago = now - 3 * DAY
    yesterday = now - DAY
    harness.index_note(harness.alice, "note-bound", f"# boundary {TOKEN}\n", modified_at=three_days_ago)
    harness.index_note(harness.alice, "note-inside", f"# inside {TOKEN}\n", modified_at=yesterday)
    stale_point = harness.create_point(harness.alice, f"{TOKEN} legacy")
    harness.age("knowledge_points", stale_point["id"], 30)
    stale_conversation = harness.create_conversation(harness.alice, f"{TOKEN} archived", library["note"])
    harness.age("chat_conversations", stale_conversation["id"], 30)

    week = harness.groups(
        harness.alice,
        q=TOKEN,
        modified_after=datetime_utc(now - 7 * DAY).isoformat(),
        modified_before=datetime_utc(now + DAY).isoformat(),
    )

    assert {"note-bound", "note-inside"} <= {item["task_id"] for item in week["note"]["items"]}
    assert titles(week["knowledge"]) == [TOKEN]
    assert titles(week["conversation"]) == [f"{TOKEN} questions"]

    older = harness.groups(harness.alice, q=TOKEN, modified_after=datetime_utc(now + 60).isoformat())
    assert older["note"]["items"] == []
    assert older["knowledge"]["items"] == []
    assert older["conversation"]["items"] == []
    assert older["paper"]["items"] == []
    assert older["folder"]["items"] == []


def test_each_group_pages_on_its_own_cursor(harness, library):
    # Pinned modification times keep the ranking deterministic across second boundaries.
    for index in range(3):
        harness.index_note(
            harness.alice, f"note-more-{index}", f"# more {TOKEN} {index}\n", modified_at=1_700_000_000 - index
        )

    first = harness.groups(harness.alice, q=TOKEN, limit=2, types="note,folder")
    assert len(first["note"]["items"]) == 2
    assert first["note"]["next_cursor"] == 2
    assert first["folder"]["next_cursor"] is None

    second = harness.groups(
        harness.alice, q=TOKEN, limit=2, types="note,folder", cursors=json.dumps({"note": first["note"]["next_cursor"]})
    )
    assert len(second["note"]["items"]) == 2
    assert second["note"]["items"][0]["task_id"] == "note-more-1"
    assert second["folder"]["items"] == first["folder"]["items"]
    # The second note page holds the remaining hits, so the group closes its paging.
    assert second["note"]["next_cursor"] is None


def test_a_paper_of_a_deleted_course_reads_as_uncategorized(harness, library):
    """The paper group sees courses the way the paper list does: a deleted course uncategorizes its papers."""
    doomed = harness.create_course(harness.alice, "Doomed course")
    paper = harness.put_paper(harness.alice, "paper-doomed", f"{TOKEN} doomed", course_id=doomed["id"])
    assert harness.notes(harness.alice, "DELETE", f"/courses/{doomed['id']}").status_code == 200

    items = {item["id"]: item for item in harness.groups(harness.alice, q=TOKEN, types="paper")["paper"]["items"]}

    assert items[paper]["course_id"] is None
    assert items[paper]["course_name"] is None
    assert harness.groups(harness.alice, q=TOKEN, types="paper", course_id=doomed["id"])["paper"]["items"] == []


def test_paper_folders_are_hits_with_their_kind_and_paper_count(harness, library):
    search_index.mark_ready(harness.alice)
    paper_folder = harness.create_paper_folder(harness.alice, f"{TOKEN} papers", library["course"]["id"])
    harness.put_paper(harness.alice, "paper-filed", f"{TOKEN} filed", folder_id=paper_folder["id"])

    items = {item["id"]: item for item in harness.groups(harness.alice, q=TOKEN, types="folder")["folder"]["items"]}

    paper_hit = items[paper_folder["id"]]
    assert paper_hit["folder_kind"] == "paper"
    assert paper_hit["paper_count"] == 1
    assert "note_count" not in paper_hit
    assert paper_hit["course_name"] == f"{TOKEN} 101"
    note_hit = items[library["folder"]["id"]]
    assert note_hit["folder_kind"] == "note"
    assert note_hit["note_count"] == 1
    assert "paper_count" not in note_hit


@BOTH_BACKENDS
def test_note_and_paper_folders_page_as_one_list(harness):
    search_index.mark_ready(harness.alice)
    note_folder = harness.create_folder(harness.alice, f"{TOKEN} old")
    paper_folder = harness.create_paper_folder(harness.alice, f"{TOKEN} new")
    harness.age("note_folders", note_folder["id"], 2)

    first = harness.groups(harness.alice, q=TOKEN, types="folder", limit=1)["folder"]
    assert [item["id"] for item in first["items"]] == [paper_folder["id"]]
    assert first["next_cursor"] == 1
    second = harness.groups(
        harness.alice, q=TOKEN, types="folder", limit=1, cursors=json.dumps({"folder": first["next_cursor"]})
    )["folder"]
    assert [item["id"] for item in second["items"]] == [note_folder["id"]]
    assert second["next_cursor"] is None


@BOTH_BACKENDS
def test_a_paper_folder_of_a_deleted_course_reads_as_uncategorized(harness):
    doomed = harness.create_course(harness.alice, "Doomed")
    folder = harness.create_paper_folder(harness.alice, f"{TOKEN} doomed papers", doomed["id"])
    assert harness.notes(harness.alice, "DELETE", f"/courses/{doomed['id']}").status_code == 200

    items = harness.groups(harness.alice, q=TOKEN, course_id="", types="folder")["folder"]["items"]

    assert [item["id"] for item in items] == [folder["id"]]
    assert items[0]["course_id"] is None and items[0]["course_name"] is None


def test_the_folder_filter_selects_papers_and_their_conversations(harness):
    paper_folder = harness.create_paper_folder(harness.alice, f"{TOKEN} papers")
    filed = harness.put_paper(harness.alice, "paper-filed", f"{TOKEN} filed", folder_id=paper_folder["id"])
    loose = harness.put_paper(harness.alice, "paper-loose", f"{TOKEN} loose")
    harness.create_conversation(harness.alice, f"{TOKEN} filed chat", filed)
    harness.create_conversation(harness.alice, f"{TOKEN} loose chat", loose)

    groups = harness.groups(
        harness.alice, q=TOKEN, folder_id=paper_folder["id"], types="paper,conversation,note,folder,course"
    )

    assert [item["id"] for item in groups["paper"]["items"]] == [filed]
    hit = groups["paper"]["items"][0]
    assert hit["course_id"] is None and hit["course_name"] is None
    assert hit["folder_id"] == paper_folder["id"] and hit["folder_name"] == f"{TOKEN} papers"
    assert [item["title"] for item in groups["conversation"]["items"]] == [f"{TOKEN} filed chat"]
    assert groups["note"]["items"] == []
    assert groups["folder"]["status"] == "skipped"
    assert groups["course"]["status"] == "skipped"


@BOTH_BACKENDS
def test_an_empty_folder_filter_keeps_unfiled_papers_and_their_conversations(harness):
    paper_folder = harness.create_paper_folder(harness.alice, f"{TOKEN} papers")
    filed = harness.put_paper(harness.alice, "paper-filed", f"{TOKEN} filed", folder_id=paper_folder["id"])
    loose = harness.put_paper(harness.alice, "paper-loose", f"{TOKEN} loose")
    harness.create_conversation(harness.alice, f"{TOKEN} filed chat", filed)
    harness.create_conversation(harness.alice, f"{TOKEN} loose chat", loose)

    groups = harness.groups(harness.alice, q=TOKEN, folder_id="", types="paper,conversation")

    assert [item["id"] for item in groups["paper"]["items"]] == [loose]
    assert groups["paper"]["items"][0]["folder_id"] is None
    assert [item["title"] for item in groups["conversation"]["items"]] == [f"{TOKEN} loose chat"]


def test_a_trashed_paper_folder_is_not_a_hit_and_leaves_its_papers_unfiled(harness):
    paper_folder = harness.create_paper_folder(harness.alice, f"{TOKEN} papers")
    filed = harness.put_paper(harness.alice, "paper-filed", f"{TOKEN} filed", folder_id=paper_folder["id"])
    conversation = harness.create_conversation(harness.alice, f"{TOKEN} filed chat", filed)
    harness.delete_paper_folder(harness.alice, paper_folder)

    assert harness.groups(harness.alice, q=TOKEN, types="folder")["folder"]["items"] == []
    unfiled = harness.groups(harness.alice, q=TOKEN, folder_id="", types="paper,conversation")
    hit = unfiled["paper"]["items"][0]
    assert hit["id"] == filed and hit["folder_id"] is None and hit["folder_name"] is None
    assert [item["id"] for item in unfiled["conversation"]["items"]] == [conversation["id"]]
    trashed = harness.groups(
        harness.alice, q=TOKEN, folder_id=paper_folder["id"], types="paper,conversation"
    )
    assert trashed["paper"]["items"] == []
    assert trashed["conversation"]["items"] == []


def test_targets_in_the_trash_are_not_offered(harness, library):
    trashed_note = harness.index_note(harness.alice, "note-trashed", f"# gone {TOKEN}\n")
    trashed_conversation = harness.create_conversation(harness.alice, f"{TOKEN} of the trashed note", trashed_note)
    trashed_folder = harness.create_folder(harness.alice, f"{TOKEN} folder")
    trashed_point = harness.create_point(harness.alice, f"{TOKEN} point")
    assert harness.notes(harness.alice, "DELETE", f"/task/{trashed_note}").status_code == 200
    harness.notes(harness.alice, "DELETE", f"/folders/{trashed_folder['id']}")
    harness.api(harness.alice, "DELETE", f"/api/knowledge/points/{trashed_point['id']}")
    harness.execute(
        "UPDATE chat_conversations SET deleted_at = CURRENT_TIMESTAMP WHERE id = :id",
        {"id": trashed_conversation["id"]},
    )

    groups = harness.groups(harness.alice, q=TOKEN)

    assert "note-trashed" not in {item["task_id"] for item in groups["note"]["items"]}
    assert trashed_conversation["id"] not in {item["id"] for item in groups["conversation"]["items"]}
    assert trashed_folder["id"] not in {item["id"] for item in groups["folder"]["items"]}
    assert trashed_point["id"] not in {item["id"] for item in groups["knowledge"]["items"]}


@BOTH_BACKENDS
def test_another_users_content_never_appears(harness, library):
    search_index.mark_ready(harness.bob)
    bob_course = harness.create_course(harness.bob, f"{TOKEN} for bob")
    harness.create_folder(harness.bob, f"{TOKEN} bob folder", bob_course["id"])
    harness.index_note(harness.bob, "bob-note", f"# bob {TOKEN}\n", course_id=bob_course["id"])
    harness.create_conversation(harness.bob, f"{TOKEN} bob chat", "bob-note")
    harness.create_point(harness.bob, TOKEN, "bob's definition")
    harness.put_paper(harness.bob, "bob-paper", f"{TOKEN} bob paper", course_id=bob_course["id"])

    groups = harness.groups(harness.alice, q=TOKEN)

    assert {item["id"] for item in groups["course"]["items"]} == {library["course"]["id"]}
    assert {item["task_id"] for item in groups["note"]["items"]} == {library["note"]}
    assert {item["id"] for item in groups["conversation"]["items"]} == {library["conversation"]["id"]}
    assert {item["id"] for item in groups["knowledge"]["items"]} == {library["point"]["id"]}
    assert {item["id"] for item in groups["paper"]["items"]} == {library["paper"]}
    # Bob's filters cannot reach alice's rows either.
    assert harness.groups(harness.bob, q=TOKEN, course_id=library["course"]["id"])["note"]["items"] == []


def test_invalid_requests_are_rejected(harness, library):
    client = harness.client

    def get(**params):
        return client.request("GET", "/api/search", headers={"x-test-user": harness.alice}, params=params)

    assert get(q=TOKEN, types="notes").status_code == 422
    assert get(q=TOKEN, types="").status_code == 422
    assert get(q=TOKEN, cursors="not json").status_code == 422
    assert get(q=TOKEN, cursors='{"notes": 1}').status_code == 422
    assert get(q=TOKEN, cursors='{"note": -1}').status_code == 422
    assert get(q=TOKEN, modified_after="yesterday").status_code == 422


def test_search_requires_a_signed_in_caller(harness, library):
    response = harness.client.get("/api/search", params={"q": TOKEN})

    assert response.status_code == 401


def test_an_empty_query_lists_no_hits_and_keeps_the_group_contract(harness, library):
    groups = harness.groups(harness.alice, q="   ")

    assert {group["status"] for group in groups.values()} == {"ok"}
    assert all(group["items"] == [] for group in groups.values())


def test_the_note_search_route_applies_the_same_filters(harness, library):
    """`/api/html_notes/search` and the note group of `/api/search` are one implementation."""
    harness.index_note(harness.alice, "note-elsewhere", f"# elsewhere {TOKEN}\n")

    def note_route(**params):
        response = harness.notes(harness.alice, "GET", "/search", params={"q": TOKEN, "scope": "all", **params})
        assert response.status_code == 200, response.text
        return response.json()

    everything = note_route()
    assert {result["task_id"] for result in everything["results"]} == {library["note"], "note-elsewhere"}
    by_task = {result["task_id"]: result for result in everything["results"]}
    assert by_task[library["note"]]["course_name"] == f"{TOKEN} 101"
    assert everything["index_status"] == "ready"

    narrowed = note_route(course_id=library["course"]["id"], folder_id=library["folder"]["id"])
    unified = harness.groups(
        harness.alice, q=TOKEN, course_id=library["course"]["id"], folder_id=library["folder"]["id"]
    )
    assert (
        {result["task_id"] for result in narrowed["results"]}
        == {item["task_id"] for item in unified["note"]["items"]}
        == {library["note"]}
    )

    dated = note_route(modified_after=datetime_utc(int(time.time()) + 600).isoformat())
    assert dated["results"] == []
    rejected = harness.notes(
        harness.alice, "GET", "/search", params={"q": TOKEN, "scope": "all", "modified_before": "nonsense"}
    )
    assert rejected.status_code == 422


def test_the_note_search_route_keeps_its_older_contract(harness, library):
    harness.index_note(harness.alice, "note-file", f"# file scope {TOKEN}\n", file_name="second.md")

    scoped = harness.notes(
        harness.alice,
        "GET",
        "/search",
        params={"q": TOKEN, "scope": "file", "task_id": "note-file", "file_name": "second.md"},
    )
    assert [result["task_id"] for result in scoped.json()["results"]] == ["note-file"]
    assert scoped.json()["has_more"] is False
    assert harness.notes(harness.alice, "GET", "/search", params={"q": TOKEN, "scope": "folder"}).status_code == 422
    assert harness.notes(harness.alice, "GET", "/search", params={"q": TOKEN, "scope": "all"}).json()["results"]


def datetime_utc(epoch: int) -> datetime:
    return datetime.fromtimestamp(epoch, tz=UTC).replace(tzinfo=None)


def test_a_trashed_container_reads_as_uncategorized(harness, library):
    """A soft-deleted folder or course uncategorizes its notes and conversations everywhere."""
    folder, course = library["folder"]["id"], library["course"]["id"]
    assert harness.notes(harness.alice, "DELETE", f"/folders/{folder}").status_code == 200

    uncategorized = harness.groups(harness.alice, q=TOKEN, types="note,conversation", folder_id="")
    assert [item["task_id"] for item in uncategorized["note"]["items"]] == [library["note"]]
    hit = uncategorized["note"]["items"][0]
    assert hit["folder_id"] is None and hit["folder_name"] is None
    assert titles(uncategorized["conversation"]) == [f"{TOKEN} questions"]
    assert harness.groups(harness.alice, q=TOKEN, types="note,conversation", folder_id=folder)["note"]["items"] == []
    legacy = harness.notes(harness.alice, "GET", "/search", params={"q": TOKEN, "scope": "all", "folder_id": ""})
    assert [result["task_id"] for result in legacy.json()["results"]] == [library["note"]]

    assert harness.notes(harness.alice, "DELETE", f"/courses/{course}").status_code == 200
    by_course = harness.groups(harness.alice, q=TOKEN, types="note,conversation", course_id="")
    assert [item["task_id"] for item in by_course["note"]["items"]] == [library["note"]]
    assert by_course["note"]["items"][0]["course_id"] is None
    assert titles(by_course["conversation"]) == [f"{TOKEN} questions"]
    assert harness.groups(harness.alice, q=TOKEN, types="note,conversation", course_id=course)["note"]["items"] == []


def test_a_cross_user_alias_never_becomes_a_container(harness, library):
    """A short_id that repeats another user's task id stays inside its own account."""
    search_index.mark_ready(harness.bob)
    harness.add_task(harness.bob, "bob-task")
    harness.execute("UPDATE task_jobs SET short_id = :t WHERE id = 'bob-task'", {"t": library["note"]})
    harness.create_conversation(harness.bob, f"{TOKEN} bob chat", "bob-task")
    search_index.upsert_note(harness.bob, library["note"], "bob.md", f"{TOKEN} bob note")

    groups = harness.groups(harness.bob, q=TOKEN, types="note,conversation", course_id=library["course"]["id"])
    assert groups["note"]["items"] == []
    assert groups["conversation"]["items"] == []

    visible = harness.groups(harness.bob, q=TOKEN, types="note,conversation")
    assert [item["task_id"] for item in visible["note"]["items"]] == [library["note"]]
    hit = visible["conversation"]["items"][0]
    assert hit["note_id"] == "bob-task" and hit["note_kind"] == "note"
    # Bob's chat reads as uncategorized: an uncategorized filter keeps it, alice's course does not.
    assert harness.groups(harness.bob, q=TOKEN, types="conversation", course_id="")["conversation"]["items"]


def test_a_conversation_only_claims_a_kind_it_can_open(harness, library):
    """Standalone chats and chats whose document is gone carry a null kind, never a fake note."""
    harness.create_conversation(harness.alice, f"{TOKEN} standalone")
    harness.create_conversation(harness.alice, f"{TOKEN} on paper", f"{library['paper']}-note.md")

    def kinds():
        return {
            item["title"]: (item["note_id"], item["note_kind"])
            for item in harness.groups(harness.alice, q=TOKEN, types="conversation")["conversation"]["items"]
        }

    kinds_now = kinds()
    assert kinds_now[f"{TOKEN} standalone"] == (None, None)
    assert kinds_now[f"{TOKEN} on paper"] == (library["paper"], "paper")
    assert kinds_now[f"{TOKEN} questions"] == (library["note"], "note")

    assert harness.api(harness.alice, "DELETE", f"/api/paper_reader/task/{library['paper']}").status_code == 200
    assert f"{TOKEN} on paper" not in kinds()


def test_the_projection_resolves_labels_on_sqlite(monkeypatch):
    sqlite_engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(
        sqlite_engine,
        tables=[
            TaskJob.__table__,
            NoteTrash.__table__,
            NoteSearchDocument.__table__,
            NoteSearchState.__table__,
            Course.__table__,
            NoteFolder.__table__,
        ],
    )
    monkeypatch.setattr(search_index, "engine", sqlite_engine)
    monkeypatch.setattr(search_index.settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    search_index.upsert_note("sqlite-owner", "sqlite-task", "note.md", f"{TOKEN} body")

    found = search_index.search("sqlite-owner", "sqlite-owner", TOKEN, "all", None, None, 0, 20, include_labels=True)

    assert found["results"][0]["task_id"] == "sqlite-task"
    assert found["results"][0]["course_id"] is None and found["results"][0]["course_name"] is None
    assert found["results"][0]["folder_id"] is None



def test_a_conversation_is_found_by_its_own_unicode_title(harness, library):
    harness.create_conversation(harness.alice, "Straße entropy")

    assert titles(harness.groups(harness.alice, q="Straße", types="conversation")["conversation"]) == [
        "Straße entropy"
    ]


def test_an_s3_client_outage_fails_groups_and_backfill_recovers(harness, library, monkeypatch):
    """A ClientError raised by the S3 client itself propagates: every storage-backed group
    fails, a cold index stays pending instead of being marked ready against an empty
    listing, and once the outage clears the same query backfills and answers."""
    import boto3
    from botocore.exceptions import ClientError

    # A cold index: the projection is dropped, so the search must list real files.
    search_index.delete_user(harness.alice)
    storage = S3Service()
    task_id = "recovered-note"
    assert storage.put_object_bytes(
        f"users/{harness.alice}/tasks/{task_id}/note.md",
        f"# recovered {TOKEN}\n".encode(),
    )

    real_client = storage.s3_client

    class OutageClient:
        """Real client with the paginator and object reads failing at the service."""

        def __init__(self, inner):
            self._inner = inner

        def get_paginator(self, operation):
            raise ClientError({"Error": {"Code": "SlowDown", "Message": "simulated outage"}}, operation)

        def get_object(self, **kwargs):
            raise ClientError({"Error": {"Code": "SlowDown", "Message": "simulated outage"}}, "GetObject")

        def __getattr__(self, name):
            return getattr(self._inner, name)

    types = "note,paper,conversation,course"
    with monkeypatch.context() as scope:
        scope.setattr(boto3, "client", lambda *args, **kwargs: OutageClient(real_client))
        response = harness.api(harness.alice, "GET", "/api/search", params={"q": TOKEN, "types": types})
        assert response.status_code == 200
        groups = {group["type"]: group for group in response.json()["groups"]}
        # The database-only course group still answers; everything behind S3 fails visibly.
        assert groups["course"]["status"] == "ok" and groups["course"]["items"]
        assert groups["note"]["status"] == "failed" and groups["note"]["items"] == []
        assert groups["paper"]["status"] == "failed" and groups["paper"]["items"] == []
        assert groups["conversation"]["status"] == "failed"

    response = harness.api(harness.alice, "GET", "/api/search", params={"q": TOKEN, "types": types})
    assert response.status_code == 200
    groups = {group["type"]: group for group in response.json()["groups"]}
    assert groups["note"]["status"] == "ok"
    assert task_id in {item["task_id"] for item in groups["note"]["items"]}
    assert groups["paper"]["status"] == "ok" and groups["paper"]["items"]
    assert groups["conversation"]["status"] == "ok"
    assert groups["course"]["status"] == "ok"


def test_the_note_group_pages_from_the_start_while_building(harness, monkeypatch):
    """A page offset earned while the projection is filling is unsound, so no cursor is issued."""
    from app.notes import note_helpers, routes
    from app.notes.note_helpers import NoteItem

    def listing(user):
        return [
            NoteItem(
                task_id=f"doc-{idx:02}",
                file_name="entropy.md" if idx == 20 else "note.md",
                mtime=1_700_000_000 - idx,
                size=10,
            )
            for idx in range(21)
        ]

    monkeypatch.setattr(routes, "list_user_notes", listing)
    monkeypatch.setattr(note_helpers, "_read_file_content", lambda *args: f"{TOKEN} here")

    def page(offset):
        group = harness.groups(harness.alice, q=TOKEN, types="note", limit=2, cursors=json.dumps({"note": offset}))[
            "note"
        ]
        return group["index_status"], [item["task_id"] for item in group["items"]], group["next_cursor"]

    assert page(0) == ("building", ["doc-00", "doc-01"], None)
    assert page(0) == ("ready", ["doc-20", "doc-00"], 2)


def test_a_renamed_note_keeps_its_composite_conversations(harness, library):
    """A rename changes the file name, and the stored composite id still resolves: the chat
    stays attributed to the note while it lives, and leaves with it into the trash."""
    note = library["note"]
    assert S3Service().put_object_bytes(f"users/{harness.alice}/tasks/{note}/note.md", b"# Entropy\n\nentropy here")
    composite = f"{note}-note.md"
    harness.create_conversation(harness.alice, f"{TOKEN} composite", composite)

    def scoped_group():
        return harness.groups(harness.alice, q=TOKEN, types="conversation", note_id=composite)["conversation"]

    def scoped():
        return scoped_group()["items"]

    def every_view():
        return [
            (item["title"], item["note_id"], item["note_kind"])
            for item in harness.groups(harness.alice, q=TOKEN, types="conversation")["conversation"]["items"]
        ]

    assert scoped()
    renamed = harness.notes(harness.alice, "PATCH", f"/task/{note}/title", json={"new_title": "A renamed note"})
    assert renamed.status_code == 200, renamed.text
    # The scoped filter judges by the resolved task, so the old composite, the pure id and
    # the new composite all answer with the same conversations before and after the rename.
    by_pure = set(titles(harness.groups(harness.alice, q=TOKEN, types="conversation", note_id=note)["conversation"]))
    assert set(titles(scoped_group())) == by_pure
    by_renamed = set(
        titles(harness.groups(harness.alice, q=TOKEN, types="conversation", note_id=f"{note}-A renamed note.md")["conversation"])
    )
    assert by_renamed == by_pure == {f"{TOKEN} composite", f"{TOKEN} questions"}
    assert [(title, note_id, kind) for title, note_id, kind in every_view() if "composite" in title] == [
        (f"{TOKEN} composite", note, "note")
    ]

    assert harness.notes(harness.alice, "DELETE", f"/task/{note}").status_code == 200
    assert scoped() == []
    assert every_view() == []


@pytest.mark.parametrize("scoped_first", [False, True])
def test_first_conversation_search_finds_the_canonical_storage_only_note(harness, scoped_first):
    user = harness.alice
    task = "week-one"
    filename = "长标题笔记" * 11 + ".md"
    assert len(f"{task}-{filename}") == 67
    assert S3Service().put_object_bytes(f"users/{user}/tasks/{task}/{filename}", b"# Lecture")
    search_index.mark_ready(user)
    response = harness.api(user, "POST", "/api/conversations/", json={
        "note_id": task, "note_id_format": "canonical", "title": TOKEN,
    })
    assert response.status_code == 200
    for scoped in (scoped_first, not scoped_first):
        params = {"note_id": task} if scoped else {}
        group = harness.groups(user, q=TOKEN, types="conversation", **params)["conversation"]
        assert [(hit["id"], hit["note_id"], hit["note_kind"]) for hit in group["items"]] == [
            (response.json()["id"], task, "note")
        ]


def test_conversation_search_runs_on_sqlite(monkeypatch):
    """The SQLAlchemy conversation search compiles and runs on SQLite, whose dialect differs
    from PostgreSQL in how correlated subqueries are rendered."""
    from app.chat import service
    from app.core.db_models import ChatConversation, ChatMessage

    sqlite_engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(
        sqlite_engine,
        tables=[
            TaskJob.__table__,
            NoteTrash.__table__,
            ArtifactTrash.__table__,
            NoteSearchDocument.__table__,
            NoteSearchState.__table__,
            Course.__table__,
            NoteFolder.__table__,
            ChatConversation.__table__,
            ChatMessage.__table__,
        ],
    )
    monkeypatch.setattr(service, "engine", sqlite_engine)
    monkeypatch.setattr(search_index, "engine", sqlite_engine)
    monkeypatch.setattr(search_index.settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    search_index.upsert_note("owner", "task", "note.md", "entropy")

    summaries = service.conversation_service.search_conversations(
        "subject", ConversationSearch(pattern=title_pattern("entropy"), username="owner")
    )
    assert summaries == []


def test_legacy_file_scope_reports_a_projection_outage_as_unavailable(harness, library, monkeypatch):
    """Every scope answers 503 when the projection itself fails, so the workbench can retry."""
    from contextlib import contextmanager

    @contextmanager
    def broken():
        raise RuntimeError("simulated projection read failure")
        yield

    monkeypatch.setattr(search_index, "_transaction", broken)
    for scope in ("all", "file"):
        response = harness.notes(
            harness.alice,
            "GET",
            "/search",
            params={"q": TOKEN, "scope": scope, "task_id": library["note"]},
        )
        assert response.status_code == 503, (scope, response.status_code, response.text)


def test_a_trashed_s3_only_note_hides_its_conversations_until_restored(harness, library):
    """A historical note without any task row still carries its chats with it into the
    trash - resolved through the user's own trash keys - and releases them on restore."""
    note, file_name = "legacy-note-02", "legacy.md"
    assert S3Service().put_object_bytes(f"users/{harness.alice}/tasks/{note}/{file_name}", b"# Historical lecture\n")
    search_index.upsert_note(harness.alice, note, file_name, "historical lecture")
    for raw in (note, f"{note}-{file_name}"):
        harness.create_conversation(harness.alice, f"{TOKEN} lecture {raw}", raw)

    def find():
        groups = harness.groups(harness.alice, q="lecture", types="note,conversation")
        return (
            [item["task_id"] for item in groups["note"]["items"]],
            [(item["title"], item["note_id"], item["note_kind"]) for item in groups["conversation"]["items"]],
        )

    def scoped(**params):
        return set(titles(harness.groups(harness.alice, q="lecture", types="conversation", **params)["conversation"]))

    both = {f"{TOKEN} lecture {note}", f"{TOKEN} lecture {note}-{file_name}"}
    assert find()[0] == [note]
    assert {(t, nid, kind) for t, nid, kind in find()[1]} == {
        (f"{TOKEN} lecture {note}", note, "note"),
        (f"{TOKEN} lecture {note}-{file_name}", note, "note"),
    }
    assert scoped(note_id=note) == both
    assert scoped(note_id=f"{note}-{file_name}") == both

    deleted = harness.notes(harness.alice, "DELETE", f"/task/{note}")
    assert deleted.status_code == 200 and deleted.json().get("restorable"), deleted.text
    assert find() == ([], [])
    assert scoped() == set()

    restored = harness.notes(harness.alice, "POST", f"/trash/note/{note}/restore")
    assert restored.status_code == 200, restored.text
    assert find()[0] == [note]
    assert {(t, nid, kind) for t, nid, kind in find()[1]} == {
        (f"{TOKEN} lecture {note}", note, "note"),
        (f"{TOKEN} lecture {note}-{file_name}", note, "note"),
    }
