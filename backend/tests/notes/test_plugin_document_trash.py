"""Plugin documents follow notes, knowledge points and courses into and out of the trash.

The tests run against both persistence backends like `test_trash.py`: the Data API store executes
its SQL on a scratch PostgreSQL database, the SQLAlchemy store uses the test database. Documents
are created through `plugin_document.put` with a plugin caller; reads, listing and deletion use the
HTTP operation route a logged-in user calls.
"""

from __future__ import annotations

import os
import uuid

import pytest
from fastapi import Request
from sqlalchemy import bindparam, text
from sqlalchemy import delete as sql_delete
from sqlmodel import Session, select

from app.auth.dependencies import CurrentUser, get_current_user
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
from app.kernel import artifacts
from app.kernel import operations as ops
from app.kernel.artifacts import ArtifactStoreError, get_artifact_store
from app.kernel.history_usage import StoredFiles
from app.kernel.operations import OperationCaller, execute_operation
from app.learning.relation_routes import get_relation_service
from app.learning.relation_service import RelationService
from app.main import app
from app.notes import routes as note_routes
from app.notes import search_index, share_routes, trash, trash_store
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
from tests.notes.data_api_scratch import scratch_database as scratch_database_context
from tests.notes.test_trash import BOTH_BACKENDS, Harness, _remove_namespace

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

PLUGIN = "puzzle"
COLLECTION = "cards"
KIND = f"plugin.{PLUGIN}.{COLLECTION}"
STATE_FIELDS = ("id", "plugin_id", "collection", "key", "title", "links", "version", "size", "markdown", "data")


@pytest.fixture(scope="module")
def scratch_database():
    tables = (
        "courses, task_jobs, note_trash, study_branch_trash, artifact_trash, note_folders, note_shares, "
        "note_search_documents, note_search_states, knowledge_points, knowledge_changes, knowledge_answers, "
        "knowledge_relations, knowledge_relation_trash, note_reading_progress, note_chapter_progress, "
        "note_chapter_reads, quiz_sets, quiz_questions, translation_attempts, plugin_documents, "
        "plugin_document_links, artifacts, artifact_heads, op_records, workspace_migrations"
    )
    with scratch_database_context("test_plugin_document_trash_data_api", tables) as database:
        yield database


@pytest.fixture
def harness(request, monkeypatch, scratch_database):
    users = (f"pdoc_alice_{uuid.uuid4().hex[:8]}", f"pdoc_bob_{uuid.uuid4().hex[:8]}")

    def fake_current_user(request: Request):
        clerk_user_id = request.headers["x-test-user"]
        return CurrentUser(clerk_user_id=clerk_user_id, username=clerk_user_id, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_current_user)

    if getattr(request, "param", "data_api") == "data_api":
        scratch_database.reset()
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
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
            data_api_artifacts,
            data_api_chat,
            data_api_courses,
            data_api_folders,
            data_api_tasks,
            data_api_shares,
            search_index,
            paid_attempts,
        ):
            monkeypatch.setattr(module, "_database", lambda: scratch_database)
        for module in (data_api_progress, data_api_quiz):
            monkeypatch.setattr(module, "default_database", lambda: scratch_database)
        monkeypatch.setattr(knowledge_points, "default_database", lambda: scratch_database)
        monkeypatch.setattr(note_routes, "find_claimed_legacy_namespace", lambda _clerk_user_id: None)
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
    get_artifact_store().delete_workspaces([_workspace(user) for user in users])
    with Session(engine) as session:
        session.execute(
            text(
                "DELETE FROM plugin_document_links WHERE document_id IN "
                "(SELECT id FROM plugin_documents WHERE clerk_user_id IN :users)"
            ).bindparams(bindparam("users", expanding=True)),
            {"users": list(users)},
        )
        session.execute(
            text("DELETE FROM plugin_documents WHERE clerk_user_id IN :users").bindparams(
                bindparam("users", expanding=True)
            ),
            {"users": list(users)},
        )
        session.execute(sql_delete(NoteShare).where(NoteShare.owner_clerk_user_id.in_(users)))  # type: ignore[attr-defined]
        session.execute(
            text(
                "DELETE FROM chat_messages WHERE conversation_id IN "
                "(SELECT id FROM chat_conversations WHERE clerk_user_id IN :users)"
            ).bindparams(bindparam("users", expanding=True)),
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
            session.execute(
                text(f"DELETE FROM {table} WHERE clerk_user_id IN :users").bindparams(
                    bindparam("users", expanding=True)
                ),
                {"users": list(users)},
            )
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


def _workspace(user: str) -> str:
    return f"users/{user}/plugin_documents"


def _current_user(user: str) -> CurrentUser:
    return CurrentUser(clerk_user_id=user, username=user, role="user")


def put_document(
    user: str,
    key: str,
    *,
    title: str = "Card",
    markdown: str = "# Card\n\nBody\n",
    data: object = None,
    links: list[str] | tuple[str, ...] = (),
    base_version: int = 0,
    plugin: str = PLUGIN,
    collection: str = COLLECTION,
) -> dict:
    payload = {
        "collection": collection,
        "key": key,
        "title": title,
        "markdown": markdown,
        "data": data,
        "links": list(links),
        "base_version": base_version,
    }
    caller = OperationCaller(user=_current_user(user), scopes=ops.ALL_SCOPES, plugin_id=plugin)
    return execute_operation("plugin_document.put", payload, caller).model_dump()


def operation(harness: Harness, user: str, name: str, payload: dict):
    return harness.api(user, "POST", f"/api/operations/{name}", json=payload)


def visible_ids(harness: Harness, user: str) -> set[str]:
    response = operation(harness, user, "plugin_document.list", {})
    assert response.status_code == 200, response.text
    return {document["id"] for document in response.json()["documents"]}


def read_document(harness: Harness, user: str, document_id: str) -> dict:
    response = operation(harness, user, "plugin_document.get", {"document_id": document_id})
    assert response.status_code == 200, response.text
    return response.json()


def document_status(harness: Harness, user: str, document_id: str) -> int:
    return operation(harness, user, "plugin_document.get", {"document_id": document_id}).status_code


def delete_document(harness: Harness, user: str, document_id: str) -> None:
    response = operation(harness, user, "plugin_document.delete", {"document_id": document_id})
    assert response.status_code == 200, response.text
    assert response.json() == {"success": True}


def restore_item(harness: Harness, user: str, kind: str, item_id: str):
    return harness.call(user, "POST", f"/trash/{kind}/{item_id}/restore")


def trash_entries(harness: Harness, user: str) -> set[tuple[str, str]]:
    return {(entry["kind"], entry["id"]) for entry in harness.trash_list(user)}


def document_row_exists(document_id: str) -> bool:
    with trash_store._transaction() as tx:
        return bool(tx.query("SELECT 1 AS found FROM plugin_documents WHERE id = :id", {"id": document_id}))


def age_document(document_id: str, days: int) -> None:
    with trash_store._transaction() as tx:
        tx.execute(
            f"UPDATE plugin_documents SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '{int(days)} days' "
            "WHERE id = :id",
            {"id": document_id},
        )


def content_paths(user: str, kind: str, key: str) -> list[str]:
    workspace = _workspace(user)
    paths = []
    for artifact in get_artifact_store().history(workspace, kind, key):
        path = (artifact.content_ref or {}).get("path")
        if path:
            paths.append(os.path.join(artifacts.workspace_root(workspace), path))
    return paths


def state_of(document: dict) -> dict:
    return {field: document[field] for field in STATE_FIELDS}


@BOTH_BACKENDS
def test_note_trash_hides_linked_document_for_single_and_batch_delete(harness):
    user = harness.alice
    for task_id in ("single", "batch"):
        harness.put_note(user, task_id)
    single = put_document(user, "single-doc", links=["note:single"])
    batch = put_document(user, "batch-doc", links=["note:batch"])
    single_before = state_of(read_document(harness, user, single["id"]))
    batch_before = state_of(read_document(harness, user, batch["id"]))
    assert visible_ids(harness, user) == {single["id"], batch["id"]}

    assert harness.call(user, "DELETE", "/task/single").status_code == 200
    assert single["id"] not in visible_ids(harness, user)
    assert document_status(harness, user, single["id"]) == 404
    assert batch["id"] in visible_ids(harness, user)

    deleted = harness.call(user, "POST", "/batch", json={"action": "delete", "task_ids": ["batch"]})
    assert deleted.status_code == 200, deleted.text
    assert batch["id"] not in visible_ids(harness, user)
    assert document_status(harness, user, batch["id"]) == 404

    assert restore_item(harness, user, "note", "single").status_code == 200
    assert single["id"] in visible_ids(harness, user)
    assert state_of(read_document(harness, user, single["id"])) == single_before

    restored = harness.call(user, "POST", "/batch", json={"action": "restore", "task_ids": ["batch"]})
    assert restored.status_code == 200, restored.text
    assert batch["id"] in visible_ids(harness, user)
    assert state_of(read_document(harness, user, batch["id"])) == batch_before


@BOTH_BACKENDS
def test_knowledge_point_and_course_trash_hides_and_restores_linked_document(harness):
    user = harness.alice
    point = harness.create_point(user, "Entropy")
    course = harness.create_course(user, "Thermodynamics")
    point_doc = put_document(user, "point-doc", links=[f"point:{point['id']}"])
    course_doc = put_document(user, "course-doc", links=[f"course:{course['id']}"])
    point_before = state_of(read_document(harness, user, point_doc["id"]))
    course_before = state_of(read_document(harness, user, course_doc["id"]))
    assert visible_ids(harness, user) == {point_doc["id"], course_doc["id"]}

    assert harness.knowledge(user, "DELETE", f"/points/{point['id']}").status_code == 200
    assert point_doc["id"] not in visible_ids(harness, user)
    assert document_status(harness, user, point_doc["id"]) == 404
    assert course_doc["id"] in visible_ids(harness, user)
    assert restore_item(harness, user, "knowledge_point", point["id"]).status_code == 200
    assert point_doc["id"] in visible_ids(harness, user)
    assert state_of(read_document(harness, user, point_doc["id"])) == point_before

    assert harness.call(user, "DELETE", f"/courses/{course['id']}").status_code == 200
    assert course_doc["id"] not in visible_ids(harness, user)
    assert document_status(harness, user, course_doc["id"]) == 404
    assert point_doc["id"] in visible_ids(harness, user)
    assert restore_item(harness, user, "course", course["id"]).status_code == 200
    assert course_doc["id"] in visible_ids(harness, user)
    assert state_of(read_document(harness, user, course_doc["id"])) == course_before


@BOTH_BACKENDS
def test_document_linked_to_note_and_point_hides_only_when_both_are_trashed(harness):
    user = harness.alice
    harness.put_note(user, "lecture")
    point = harness.create_point(user, "Entropy")
    doc = put_document(user, "shared", links=["note:lecture", f"point:{point['id']}"])
    assert set(doc["links"]) == {"note:lecture", f"point:{point['id']}"}

    assert harness.call(user, "DELETE", "/task/lecture").status_code == 200
    assert doc["id"] in visible_ids(harness, user)
    assert document_status(harness, user, doc["id"]) == 200

    assert harness.knowledge(user, "DELETE", f"/points/{point['id']}").status_code == 200
    assert doc["id"] not in visible_ids(harness, user)
    assert document_status(harness, user, doc["id"]) == 404
    assert ("plugin_document", doc["id"]) not in trash_entries(harness, user)

    assert restore_item(harness, user, "knowledge_point", point["id"]).status_code == 200
    assert doc["id"] in visible_ids(harness, user)
    assert document_status(harness, user, doc["id"]) == 200

    assert harness.knowledge(user, "DELETE", f"/points/{point['id']}").status_code == 200
    assert doc["id"] not in visible_ids(harness, user)
    assert restore_item(harness, user, "note", "lecture").status_code == 200
    assert doc["id"] in visible_ids(harness, user)
    assert document_status(harness, user, doc["id"]) == 200


@BOTH_BACKENDS
def test_permanent_delete_drops_released_link_and_purges_document_after_last_link(harness):
    user = harness.alice
    harness.put_note(user, "lecture")
    point = harness.create_point(user, "Entropy")
    doc = put_document(user, "shared", links=["note:lecture", f"point:{point['id']}"])
    paths = content_paths(user, KIND, "shared")
    assert paths
    assert all(UniversalFileHandler.read_file(path, strict=True) is not None for path in paths)

    assert harness.call(user, "DELETE", "/task/lecture").status_code == 200
    assert harness.call(user, "DELETE", "/trash/note/lecture").status_code == 200
    remaining = read_document(harness, user, doc["id"])
    assert remaining["links"] == [f"point:{point['id']}"]
    assert doc["id"] in visible_ids(harness, user)

    assert harness.knowledge(user, "DELETE", f"/points/{point['id']}").status_code == 200
    assert harness.call(user, "DELETE", f"/trash/knowledge_point/{point['id']}").status_code == 200
    assert document_status(harness, user, doc["id"]) == 404
    assert doc["id"] not in visible_ids(harness, user)
    assert not document_row_exists(doc["id"])

    store = get_artifact_store()
    workspace = _workspace(user)
    assert store.history(workspace, KIND, "shared") == []
    assert [
        record
        for record in store.list_op_records([workspace])
        if record.artifact_kind == KIND and record.artifact_key == "shared"
    ] == []
    assert all(UniversalFileHandler.read_file(path, strict=True) is None for path in paths)


@BOTH_BACKENDS
def test_individually_deleted_document_stays_deleted_across_note_trash_and_restore(harness):
    user = harness.alice
    harness.put_note(user, "lecture")
    doc = put_document(user, "guide", title="Study guide", links=["note:lecture"])
    before = state_of(read_document(harness, user, doc["id"]))

    delete_document(harness, user, doc["id"])
    entries = harness.trash_list(user)
    assert [(entry["kind"], entry["id"], entry["name"]) for entry in entries] == [
        ("plugin_document", doc["id"], "Study guide")
    ]
    assert doc["id"] not in visible_ids(harness, user)
    assert document_status(harness, user, doc["id"]) == 404

    assert harness.call(user, "DELETE", "/task/lecture").status_code == 200
    assert restore_item(harness, user, "note", "lecture").status_code == 200

    assert ("plugin_document", doc["id"]) in trash_entries(harness, user)
    assert doc["id"] not in visible_ids(harness, user)
    assert document_status(harness, user, doc["id"]) == 404

    assert restore_item(harness, user, "plugin_document", doc["id"]).status_code == 200
    assert doc["id"] in visible_ids(harness, user)
    assert state_of(read_document(harness, user, doc["id"])) == before
    assert ("plugin_document", doc["id"]) not in trash_entries(harness, user)


@BOTH_BACKENDS
def test_restoring_deleted_document_while_its_note_is_trashed_is_refused(harness):
    user = harness.alice
    harness.put_note(user, "lecture")
    doc = put_document(user, "guide", links=["note:lecture"])
    delete_document(harness, user, doc["id"])
    assert harness.call(user, "DELETE", "/task/lecture").status_code == 200

    refused = restore_item(harness, user, "plugin_document", doc["id"])

    assert refused.status_code == 409
    assert refused.json()["detail"] == "Restore a linked note, knowledge point or course first"
    assert ("plugin_document", doc["id"]) in trash_entries(harness, user)
    assert doc["id"] not in visible_ids(harness, user)
    assert document_status(harness, user, doc["id"]) == 404


@BOTH_BACKENDS
def test_expired_note_and_deleted_document_purge_together(harness):
    user = harness.alice
    harness.put_note(user, "lecture")
    doc = put_document(user, "guide", links=["note:lecture"])
    paths = content_paths(user, KIND, "guide")
    delete_document(harness, user, doc["id"])
    assert harness.call(user, "DELETE", "/task/lecture").status_code == 200
    harness.age("note_trash", "lecture", 8)
    age_document(doc["id"], 8)

    outcome = trash.purge_expired()

    assert outcome.failed == 0
    assert harness.stored_files(user, "lecture") == []
    assert not document_row_exists(doc["id"])
    assert get_artifact_store().history(_workspace(user), KIND, "guide") == []
    assert all(UniversalFileHandler.read_file(path, strict=True) is None for path in paths)
    assert harness.trash_list(user) == []


@BOTH_BACKENDS
def test_failed_document_content_purge_keeps_note_cleanup_and_retries_on_next_run(harness, monkeypatch):
    user = harness.alice
    harness.put_note(user, "lecture")
    doc = put_document(user, "guide", links=["note:lecture"])
    paths = content_paths(user, KIND, "guide")
    assert harness.call(user, "DELETE", "/task/lecture").status_code == 200
    harness.age("note_trash", "lecture", 8)

    def fail(*_args, **_kwargs):
        raise ArtifactStoreError("storage down")

    with monkeypatch.context() as broken:
        broken.setattr(artifacts, "_delete_artifact_kind_files", fail)
        outcome = trash.purge_expired()

    assert outcome.failed == 0
    assert harness.stored_files(user, "lecture") == []
    assert document_row_exists(doc["id"])
    assert get_artifact_store().history(_workspace(user), KIND, "guide")
    assert all(UniversalFileHandler.read_file(path, strict=True) is not None for path in paths)

    outcome = trash.purge_expired()

    assert outcome.failed == 0
    assert not document_row_exists(doc["id"])
    assert get_artifact_store().history(_workspace(user), KIND, "guide") == []
    assert all(UniversalFileHandler.read_file(path, strict=True) is None for path in paths)


@BOTH_BACKENDS
def test_unlinked_document_is_unaffected_by_note_point_and_course_deletions(harness):
    user = harness.alice
    doc = put_document(user, "standalone")
    before = state_of(read_document(harness, user, doc["id"]))
    harness.put_note(user, "lecture")
    point = harness.create_point(user, "Entropy")
    course = harness.create_course(user, "Thermodynamics")

    assert harness.call(user, "DELETE", "/task/lecture").status_code == 200
    assert harness.knowledge(user, "DELETE", f"/points/{point['id']}").status_code == 200
    assert harness.call(user, "DELETE", f"/courses/{course['id']}").status_code == 200
    assert doc["id"] in visible_ids(harness, user)
    assert state_of(read_document(harness, user, doc["id"])) == before

    assert harness.call(user, "DELETE", "/trash/note/lecture").status_code == 200
    assert harness.call(user, "DELETE", f"/trash/knowledge_point/{point['id']}").status_code == 200
    assert harness.call(user, "DELETE", f"/trash/course/{course['id']}").status_code == 200

    assert doc["id"] in visible_ids(harness, user)
    assert state_of(read_document(harness, user, doc["id"])) == before
    assert ("plugin_document", doc["id"]) not in trash_entries(harness, user)


@BOTH_BACKENDS
def test_knowledge_point_merge_follows_target_and_undo_keeps_only_the_source_link(harness):
    user = harness.alice
    target = harness.create_point(user, "Chain rule")
    source = harness.create_point(user, "Composite derivative")
    doc = put_document(user, "guide", links=[f"point:{source['id']}"])

    merged = harness.knowledge(user, "POST", f"/points/{target['id']}/merge", json={"source_id": source["id"]})
    assert merged.status_code == 200, merged.text
    change_id = merged.json()["change_id"]
    assert change_id
    assert set(read_document(harness, user, doc["id"])["links"]) == {
        f"point:{source['id']}",
        f"point:{target['id']}",
    }
    assert doc["id"] in visible_ids(harness, user)

    assert restore_item(harness, user, "knowledge_merge", change_id).status_code == 200
    assert read_document(harness, user, doc["id"])["links"] == [f"point:{source['id']}"]
    assert doc["id"] in visible_ids(harness, user)

    assert harness.knowledge(user, "DELETE", f"/points/{source['id']}").status_code == 200
    assert doc["id"] not in visible_ids(harness, user)
    assert document_status(harness, user, doc["id"]) == 404


@BOTH_BACKENDS
def test_purging_merge_record_and_target_point_clears_linked_document(harness):
    user = harness.alice
    target = harness.create_point(user, "Chain rule")
    source = harness.create_point(user, "Composite derivative")
    doc = put_document(
        user, "guide", title="Study guide", markdown="# Guide\n\nBody\n", links=[f"point:{source['id']}"]
    )
    before = state_of(read_document(harness, user, doc["id"]))
    paths = content_paths(user, KIND, "guide")
    assert paths

    merged = harness.knowledge(user, "POST", f"/points/{target['id']}/merge", json={"source_id": source["id"]})
    assert merged.status_code == 200, merged.text
    change_id = merged.json()["change_id"]
    assert harness.call(user, "DELETE", f"/trash/knowledge_merge/{change_id}").status_code == 200

    kept = read_document(harness, user, doc["id"])
    assert kept["links"] == [f"point:{target['id']}"]
    assert {key: value for key, value in state_of(kept).items() if key != "links"} == {
        key: value for key, value in before.items() if key != "links"
    }
    assert doc["id"] in visible_ids(harness, user)

    assert harness.knowledge(user, "DELETE", f"/points/{target['id']}").status_code == 200
    assert doc["id"] not in visible_ids(harness, user)
    assert harness.call(user, "DELETE", f"/trash/knowledge_point/{target['id']}").status_code == 200

    assert document_status(harness, user, doc["id"]) == 404
    assert not document_row_exists(doc["id"])
    assert get_artifact_store().history(_workspace(user), KIND, "guide") == []
    assert all(UniversalFileHandler.read_file(path, strict=True) is None for path in paths)


@BOTH_BACKENDS
def test_hidden_and_deleted_documents_count_toward_trash_storage_usage(harness):
    user = harness.alice
    harness.put_note(user, "lecture")
    doc = put_document(user, "guide", markdown="# Guide\n\nFirst version\n", links=["note:lecture"])
    doc = put_document(
        user,
        "guide",
        markdown="# Guide\n\nSecond version\n",
        links=["note:lecture"],
        base_version=doc["version"],
    )
    doc_files = trash.item_files(StoredFiles.load(user), user, user, "plugin_document", doc["id"])
    assert len(doc_files) >= 2
    assert all(".artifacts/structured/plugin.puzzle.cards/guide/" in key for key in doc_files)

    assert harness.call(user, "DELETE", "/task/lecture").status_code == 200
    note_files = trash.item_files(StoredFiles.load(user), user, user, "note", "lecture")
    for key, size in doc_files.items():
        assert note_files.get(key) == size

    harness.put_note(user, "other")
    other = put_document(user, "other-doc", links=["note:other"])
    other_files = trash.item_files(StoredFiles.load(user), user, user, "plugin_document", other["id"])
    assert other_files
    delete_document(harness, user, other["id"])
    assert trash.item_files(StoredFiles.load(user), user, user, "plugin_document", other["id"]) == other_files
    other_note_files = trash.item_files(StoredFiles.load(user), user, user, "note", "other")
    assert set(other_files).isdisjoint(other_note_files)
