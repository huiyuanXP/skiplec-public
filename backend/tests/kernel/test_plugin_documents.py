"""Plugin document Operations on both persistence backends.

Plugin documents belong to a plugin, a collection and a key. The tests call them as the plugin id
"ghost", which has no plugin package, so every passing call shows the kernel needs no plugin code.
"""

from __future__ import annotations

import json
import os
import shutil
import uuid
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi import Request
from fastapi.testclient import TestClient
from sqlalchemy import bindparam, text
from sqlmodel import Session

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser
from app.kernel import plugin_registry
from app.kernel.artifacts import get_artifact_store
from app.kernel.operations import ALL_SCOPES, OperationCaller, OperationError, execute_operation
from app.kernel.plugin_registry import PluginInfo
from app.kernel.proposals import apply_proposal, get_proposal
from app.main import app
from app.notes import trash, trash_store
from app.persistence import artifacts as data_api_artifacts
from app.persistence import plugin_documents as index
from app.persistence import task_jobs as data_api_tasks
from app.shared.path_helper import UniversalFileHandler, get_app_dir
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_base_dir, resolve_user_task_folder
from tests.notes.data_api_scratch import scratch_database

pytestmark = pytest.mark.skipif(engine.dialect.name != "postgresql", reason="kernel tests run on PostgreSQL")

_TABLES = (
    "artifacts, artifact_heads, op_records, workspace_migrations, plugin_documents, "
    "plugin_document_links, plugin_titles, courses, knowledge_points, note_trash, note_folders, task_jobs"
)


@pytest.fixture(scope="module")
def data_api_database():
    with scratch_database("test_plugin_documents_data_api", _TABLES) as database:
        yield database


def _clean_sql() -> None:
    with engine.begin() as connection:
        connection.execute(text(f"TRUNCATE {_TABLES} CASCADE"))


def _delete_sql_users(users: list[CurrentUser]) -> None:
    params = {"users": [user.clerk_user_id for user in users]}
    with engine.begin() as connection:
        for statement in (
            "DELETE FROM plugin_document_links WHERE document_id IN "
            "(SELECT id FROM plugin_documents WHERE clerk_user_id IN :users)",
            "DELETE FROM plugin_documents WHERE clerk_user_id IN :users",
            "DELETE FROM courses WHERE clerk_user_id IN :users",
            "DELETE FROM knowledge_points WHERE clerk_user_id IN :users",
            "DELETE FROM note_trash WHERE clerk_user_id IN :users",
        ):
            connection.execute(text(statement).bindparams(bindparam("users", expanding=True)), params)
        for user in users:
            workspace = f"users/{user.username}/plugin_documents"
            for table in ("artifacts", "artifact_heads", "op_records", "workspace_migrations"):
                connection.execute(text(f"DELETE FROM {table} WHERE workspace = :workspace"), {"workspace": workspace})
        connection.execute(
            text("DELETE FROM auth_users WHERE clerk_user_id IN :users").bindparams(bindparam("users", expanding=True)),
            params,
        )


def _remove_namespace(username: str) -> None:
    try:
        service = S3Service()
        for obj in service.list_files(prefix=f"users/{username}/"):
            service.delete_file(obj["name"])
    except Exception:
        pass
    shutil.rmtree(get_user_base_dir(username), ignore_errors=True)


class Harness:
    def __init__(self, alice: CurrentUser, bob: CurrentUser) -> None:
        self.alice = alice
        self.bob = bob
        self.client = TestClient(app)

    def plugin(self, plugin_id: str = "ghost", user: CurrentUser | None = None) -> OperationCaller:
        return OperationCaller(user or self.alice, ALL_SCOPES, plugin_id=plugin_id)

    def session(self, user: CurrentUser | None = None) -> OperationCaller:
        return OperationCaller.session(user or self.alice)

    def workspace(self, user: CurrentUser | None = None) -> str:
        return f"users/{(user or self.alice).username}/plugin_documents"

    @staticmethod
    def kind(plugin_id: str = "ghost", collection: str = "cards") -> str:
        return f"plugin.{plugin_id}.{collection}"

    def put_note(self, user: CurrentUser, task_id: str, markdown: str) -> None:
        path = os.path.join(resolve_user_task_folder(user.username, task_id), "note.md")
        assert UniversalFileHandler.write_file(
            path, markdown, require_s3_sync=True, sync_search_index=False
        )

    def create_course(self, user: CurrentUser, name: str) -> str:
        course_id = str(uuid.uuid4())
        with trash_store._transaction() as tx:
            tx.execute(
                "INSERT INTO courses (id, clerk_user_id, name, sort_order, created_at, updated_at) "
                "VALUES (:id, CAST(:user AS text), :name, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
                {"id": course_id, "user": user.clerk_user_id, "name": name},
            )
        return course_id

    def create_point(self, user: CurrentUser, term: str) -> str:
        point_id = str(uuid.uuid4())
        with trash_store._transaction() as tx:
            tx.execute(
                "INSERT INTO knowledge_points (id, clerk_user_id, term, term_key, kind, definition, aliases, "
                "definition_source, explanation_key, tags, mastery, mastery_source, review_step, "
                "created_at, updated_at) VALUES (:id, CAST(:user AS text), CAST(:term AS text), "
                "CAST(:term_key AS text), 'concept', '', '[]', 'user', :explanation_key, '', 0, 'computed', -1, "
                "CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
                {
                    "id": point_id,
                    "user": user.clerk_user_id,
                    "term": term,
                    "term_key": term.lower(),
                    "explanation_key": str(uuid.uuid4()),
                },
            )
        return point_id

    def index_counts(self, user: CurrentUser | None = None) -> tuple[int, int]:
        params = {"user": (user or self.alice).clerk_user_id}
        with trash_store._transaction() as tx:
            documents = tx.query(
                "SELECT count(*) AS total FROM plugin_documents WHERE clerk_user_id = CAST(:user AS text)",
                params,
            )
            links = tx.query(
                "SELECT count(*) AS total FROM plugin_document_links l "
                "JOIN plugin_documents d ON d.id = l.document_id "
                "WHERE d.clerk_user_id = CAST(:user AS text)",
                params,
            )
        return int(documents[0]["total"]), int(links[0]["total"])


@pytest.fixture(params=["sqlalchemy", "data_api"])
def harness(request, monkeypatch) -> Iterator[Harness]:
    suffix = uuid.uuid4().hex[:8]
    alice = CurrentUser(username=f"pd_alice_{suffix}", clerk_user_id=f"clerk_pd_alice_{suffix}", role="user")
    bob = CurrentUser(username=f"pd_bob_{suffix}", clerk_user_id=f"clerk_pd_bob_{suffix}", role="user")

    def fake_current_user(http_request: Request) -> CurrentUser:
        subject = http_request.headers["x-test-user"]
        return {alice.clerk_user_id: alice, bob.clerk_user_id: bob}[subject]

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_current_user)

    if request.param == "sqlalchemy":
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
        _clean_sql()
        with Session(engine) as session:
            for user in (alice, bob):
                session.add(AuthUser(clerk_user_id=user.clerk_user_id, username=user.username, role="user"))
            session.commit()
        yield Harness(alice, bob)
        _delete_sql_users([alice, bob])
    else:
        database = request.getfixturevalue("data_api_database")
        database.reset()
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        monkeypatch.setattr(data_api_artifacts, "_database", lambda: database)
        monkeypatch.setattr(data_api_tasks, "_database", lambda: database)
        yield Harness(alice, bob)
        database.reset()
    for user in (alice, bob):
        _remove_namespace(user.username)


def _put(caller: OperationCaller, **overrides):
    payload = {
        "collection": "cards",
        "key": "deck",
        "title": "Deck",
        "markdown": "# Deck\n",
        "data": {"count": 1},
        "links": [],
        "base_version": 0,
    }
    payload.update(overrides)
    return execute_operation("plugin_document.put", payload, caller)


def test_plugin_document_create_update_read_history_and_rewind(harness):
    plugin = harness.plugin()
    harness.put_note(harness.alice, "linked-note", "# Linked\n")
    note_link = "note:linked-note"

    first = _put(plugin, title="First", markdown="# First\none\n", links=[], base_version=0)
    assert first.version == 1
    second = _put(plugin, title="Second", markdown="# Second\ntwo\n", links=[note_link], base_version=1)
    assert (second.id, second.version) == (first.id, 2)

    current = execute_operation("plugin_document.get", {"document_id": first.id}, plugin)
    assert (current.title, current.markdown, current.data, current.version) == ("Second", "# Second\ntwo\n", {"count": 1}, 2)
    assert current.links == [note_link]

    history = execute_operation("plugin_document.history", {"document_id": first.id}, plugin)
    assert [(item.version, item.title, item.status) for item in history.versions] == [
        (2, "Second", "accepted"),
        (1, "First", "superseded"),
    ]
    assert history.has_more is False
    page = execute_operation("plugin_document.history", {"document_id": first.id, "limit": 1}, plugin)
    assert [item.version for item in page.versions] == [2] and page.has_more is True
    older = execute_operation("plugin_document.history", {"document_id": first.id, "limit": 1, "offset": 1}, plugin)
    assert [item.version for item in older.versions] == [1] and older.has_more is False

    old = execute_operation("plugin_document.get", {"document_id": first.id, "version": 1}, plugin)
    assert (old.title, old.markdown, old.version) == ("First", "# First\none\n", 1)
    assert old.links == [note_link]

    workspace = harness.workspace()
    records = get_artifact_store().list_workspace_checkpoints(workspace)
    assert [(record.writer_type, record.writer_id) for record in records] == [("plugin", "ghost")] * 2

    restored = execute_operation(
        "plugin_document.rewind", {"document_id": first.id, "version": 1, "base_version": 2}, plugin
    )
    assert (restored.title, restored.version, restored.links) == ("First", 3, [note_link])
    after = execute_operation("plugin_document.get", {"document_id": first.id}, plugin)
    assert (after.title, after.markdown, after.version, after.links) == ("First", "# First\none\n", 3, [note_link])


def test_stale_base_version_conflicts_and_duplicate_content_returns_current(harness):
    plugin = harness.plugin()
    first = _put(plugin, markdown="one\n", base_version=0)
    second = _put(plugin, markdown="two\n", base_version=1)
    assert second.version == 2

    with pytest.raises(OperationError) as conflict:
        _put(plugin, markdown="three\n", base_version=1)
    assert (conflict.value.status_code, conflict.value.code) == (409, "conflict")
    assert conflict.value.details == {"server_version": 2}
    current = execute_operation("plugin_document.get", {"document_id": first.id}, plugin)
    assert (current.version, current.markdown) == (2, "two\n")

    duplicate = _put(plugin, markdown="two\n", base_version=1)
    assert (duplicate.id, duplicate.version) == (first.id, 2)
    history = execute_operation("plugin_document.history", {"document_id": first.id}, plugin)
    assert [item.version for item in history.versions] == [2, 1]


def test_account_session_lists_reads_exports_and_deletes_but_cannot_put_or_rewind(harness):
    plugin = harness.plugin()
    session = harness.session()
    document = _put(plugin, title="Cards", markdown="body\n", data={"n": 2})

    listed = execute_operation("plugin_document.list", {}, session)
    assert listed.total == 1
    summary = listed.documents[0]
    assert (summary.id, summary.plugin_id, summary.collection, summary.key, summary.title, summary.version) == (
        document.id,
        "ghost",
        "cards",
        "deck",
        "Cards",
        1,
    )
    read = execute_operation("plugin_document.get", {"document_id": document.id}, session)
    assert (read.title, read.markdown, read.data) == ("Cards", "body\n", {"n": 2})

    markdown = execute_operation(
        "plugin_document.export", {"document_id": document.id, "format": "markdown"}, session
    )
    assert (markdown.file_name, markdown.media_type, markdown.content) == ("Cards.md", "text/markdown", "body\n")
    exported = execute_operation("plugin_document.export", {"document_id": document.id, "format": "json"}, session)
    assert (exported.file_name, exported.media_type) == ("Cards.json", "application/json")
    assert json.loads(exported.content) == {"title": "Cards", "markdown": "body\n", "data": {"n": 2}, "links": []}

    deleted = execute_operation("plugin_document.delete", {"document_id": document.id}, session)
    assert deleted.success is True
    assert execute_operation("plugin_document.list", {}, session).total == 0

    with pytest.raises(OperationError) as put_error:
        _put(session, key="new", base_version=0)
    assert (put_error.value.status_code, put_error.value.code) == (403, "forbidden")
    with pytest.raises(OperationError) as rewind_error:
        execute_operation(
            "plugin_document.rewind", {"document_id": document.id, "version": 1, "base_version": 1}, session
        )
    assert (rewind_error.value.status_code, rewind_error.value.code) == (403, "forbidden")


def test_other_plugin_and_other_user_get_not_found_for_the_document_id(harness):
    owner = harness.plugin()
    document = _put(owner, title="Cards", markdown="body\n")
    other_plugin = harness.plugin("other-plugin")
    other_user = harness.plugin("ghost", harness.bob)

    document_operations = (
        ("plugin_document.get", {"document_id": document.id}),
        ("plugin_document.history", {"document_id": document.id}),
        ("plugin_document.export", {"document_id": document.id}),
        ("plugin_document.rewind", {"document_id": document.id, "version": 1, "base_version": 1}),
        ("plugin_document.delete", {"document_id": document.id}),
    )
    for caller in (other_plugin, other_user):
        for name, payload in document_operations:
            with pytest.raises(OperationError) as error:
                execute_operation(name, payload, caller)
            assert (error.value.status_code, error.value.code) == (404, "not_found"), (caller, name)
        assert execute_operation("plugin_document.list", {}, caller).total == 0

    assert _put(other_plugin, base_version=0).id != document.id
    assert _put(other_user, base_version=0).id != document.id
    intact = execute_operation("plugin_document.get", {"document_id": document.id}, owner)
    assert (intact.version, intact.title, intact.markdown) == (1, "Cards", "body\n")


def test_list_documents_filters_by_plugin_id_and_restricts_plugin_callers(harness):
    ghost = harness.plugin()
    other = harness.plugin("other-plugin")
    session = harness.session()
    _put(ghost, key="ghost-card", base_version=0)
    _put(other, key="other-card", base_version=0)
    _put(other, key="other-deck", collection="decks", base_version=0)

    listed = execute_operation("plugin_document.list", {"plugin_id": "other-plugin", "limit": 1}, session)
    assert listed.total == 2
    assert len(listed.documents) == 1 and listed.documents[0].plugin_id == "other-plugin"
    assert execute_operation("plugin_document.list", {}, session).total == 3

    own = execute_operation("plugin_document.list", {"plugin_id": "ghost"}, ghost)
    assert own.total == 1
    assert [(item.plugin_id, item.key) for item in own.documents] == [("ghost", "ghost-card")]
    with pytest.raises(OperationError) as error:
        execute_operation("plugin_document.list", {"plugin_id": "other-plugin"}, ghost)
    assert (error.value.status_code, error.value.code) == (403, "forbidden")


def test_list_documents_search_matches_titles_case_insensitively_and_literally(harness):
    plugin = harness.plugin()
    session = harness.session()
    _put(plugin, key="percent", title="100% Pure", base_version=0)
    _put(plugin, key="thousand", title="1000 items", base_version=0)
    _put(plugin, key="cards", title="Study Cards", base_version=0)
    _put(plugin, key="path", title="a\\b", base_version=0)

    def listed(query: str) -> list[str]:
        result = execute_operation("plugin_document.list", {"query": query}, session)
        return sorted(item.key for item in result.documents)

    assert listed("STUDY") == ["cards"]
    assert listed("100%") == ["percent"]
    assert listed("%") == ["percent"]
    assert listed("_") == []
    assert listed("a\\b") == ["path"]


def test_summaries_keep_recorded_plugin_titles_and_count_visible_owned_documents(harness, monkeypatch):
    monkeypatch.setitem(
        plugin_registry._plugins,
        "ghost",
        PluginInfo(id="ghost", text={"en": {"title": "Study cards"}, "zh": {"title": "学习卡片"}}),
    )
    plugin = harness.plugin()
    alice_live = _put(plugin, key="deck", title="Deck", base_version=0)
    alice_trashed = _put(plugin, key="trashed", title="Trashed", base_version=0)
    assert execute_operation(
        "plugin_document.delete", {"document_id": alice_trashed.id}, harness.session()
    ).success is True
    bob_plugin = harness.plugin("ghost", harness.bob)
    _put(bob_plugin, key="deck", title="Deck", base_version=0)
    _put(bob_plugin, key="extra", title="Extra", base_version=0)

    monkeypatch.delitem(plugin_registry._plugins, "ghost")

    with trash_store._transaction() as tx:
        alice = index.summaries(tx, harness.alice.clerk_user_id)
        bob = index.summaries(tx, harness.bob.clerk_user_id)

    assert set(alice) == {"ghost"}
    assert alice["ghost"]["count"] == 1
    assert alice["ghost"]["titles"] == {"en": "Study cards", "zh": "学习卡片"}
    assert alice["ghost"]["updated_at"] == alice_live.updated_at
    assert bob["ghost"]["count"] == 2
    assert bob["ghost"]["titles"] == {"en": "Study cards", "zh": "学习卡片"}


def test_dead_links_are_not_found_and_leave_no_document(harness):
    plugin = harness.plugin()
    point_id = harness.create_point(harness.bob, "Bob's point")
    course_id = harness.create_course(harness.alice, "Trashed course")
    assert trash_store.get_trash_store().trash(harness.alice.clerk_user_id, "course", course_id)

    for link in (f"point:{point_id}", "note:missing-note", f"course:{course_id}"):
        with pytest.raises(OperationError) as error:
            _put(plugin, links=[link], base_version=0)
        assert (error.value.status_code, error.value.code) == (404, "not_found"), link
        assert harness.index_counts() == (0, 0)
        workspace = harness.workspace()
        assert get_artifact_store().history(workspace, harness.kind(), "deck") == []
        assert get_artifact_store().list_artifacts([workspace]) == []
        artifacts_root = Path(get_app_dir(workspace)) / ".artifacts"
        assert not (artifacts_root.exists() and any(item.is_file() for item in artifacts_root.rglob("*")))


def test_deleted_document_conflicts_until_restored(harness):
    plugin = harness.plugin()
    session = harness.session()
    document = _put(plugin, title="Cards", markdown="one\n", base_version=0)

    assert execute_operation("plugin_document.delete", {"document_id": document.id}, session).success is True
    with pytest.raises(OperationError) as conflict:
        _put(plugin, title="Cards", markdown="one\n", base_version=1)
    assert (conflict.value.status_code, conflict.value.code) == (409, "conflict")
    assert conflict.value.details == {"reason": "in_trash"}
    assert len(get_artifact_store().history(harness.workspace(), harness.kind(), "deck")) == 1

    assert trash.restore(harness.alice, "plugin_document", document.id) is True
    restored = execute_operation("plugin_document.get", {"document_id": document.id}, plugin)
    assert (restored.version, restored.title, restored.markdown) == (1, "Cards", "one\n")
    listed = execute_operation("plugin_document.list", {}, session)
    assert [item.id for item in listed.documents] == [document.id]


def test_checkpoint_rewind_restores_document_and_syncs_listed_title(harness):
    plugin = harness.plugin()
    session = harness.session()
    first = _put(plugin, title="First", markdown="one\n", base_version=0)
    second = _put(plugin, title="Second", markdown="two\n", base_version=1)
    assert second.version == 2

    workspace = harness.workspace()
    checkpoints = execute_operation("checkpoint.list", {"workspace": workspace}, session)
    target = next(item for item in checkpoints.checkpoints if item.version_after == 1)
    assert (target.kind, target.key, target.rewindable) == (harness.kind(), "deck", True)

    result = execute_operation("checkpoint.rewind", {"checkpoint_id": target.id}, session)
    assert [
        (item.kind, item.key, item.target_version, item.new_version) for item in result.conflicts
    ] == [(harness.kind(), "deck", 1, 3)]
    document = execute_operation("plugin_document.get", {"document_id": first.id}, plugin)
    assert (document.title, document.markdown, document.version) == ("First", "one\n", 3)
    listed = execute_operation("plugin_document.list", {}, session)
    assert [(item.id, item.title, item.version) for item in listed.documents] == [(first.id, "First", 3)]


def test_propose_plugin_put_diffs_and_applies_as_the_plugin(harness):
    plugin = harness.plugin()
    document = _put(plugin, title="Cards", markdown="old line\n", base_version=0)
    proposer = OperationCaller(
        harness.alice,
        ALL_SCOPES,
        writer_id="token:one",
        writer_label="Assistant",
        write_tier="propose",
        plugin_id="ghost",
    )

    pending = _put(proposer, title="Cards", markdown="new line\n", base_version=1)
    assert pending.operation == "plugin_document.put"
    assert "-old line" in pending.diff and "+new line" in pending.diff
    proposal = get_proposal(harness.alice, pending.proposal_id)
    assert (proposal.status, proposal.writer_type, proposal.writer_id, proposal.plugin_id) == (
        "pending",
        "plugin",
        "ghost",
        "ghost",
    )
    before = execute_operation("plugin_document.get", {"document_id": document.id}, plugin)
    assert (before.version, before.markdown) == (1, "old line\n")

    applied = apply_proposal(harness.alice, pending.proposal_id)
    assert applied.status == "applied", applied.error
    assert applied.result["version"] == 2
    after = execute_operation("plugin_document.get", {"document_id": document.id}, plugin)
    assert (after.version, after.markdown) == (2, "new line\n")
    records = get_artifact_store().list_workspace_checkpoints(harness.workspace())
    assert [(record.writer_type, record.writer_id) for record in records] == [("plugin", "ghost")] * 2


def test_invalid_names_and_oversized_content_return_422(harness):
    plugin = harness.plugin()
    limit = 2 * 1024 * 1024
    exact = _put(plugin, markdown="a" * (limit - 4), data=None, base_version=0)
    assert exact.version == 1

    invalid = [
        ("collection slash", {"collection": "a/b"}),
        ("key traversal", {"key": "../escape"}),
        ("title nul", {"title": "bad\x00title"}),
        ("oversized", {"markdown": "a" * (limit - 3), "data": None}),
    ]
    for label, patch in invalid:
        with pytest.raises(OperationError) as error:
            _put(plugin, base_version=1, **patch)
        assert (error.value.status_code, error.value.code) == (422, "invalid_input"), label


def test_rest_session_operation_access(harness):
    plugin = harness.plugin()
    document = _put(plugin, title="Cards", markdown="body\n")
    headers = {"x-test-user": harness.alice.clerk_user_id}

    listed = harness.client.post("/api/operations/plugin_document.list", headers=headers, json={})
    assert listed.status_code == 200, listed.text
    body = listed.json()
    assert body["total"] == 1
    assert body["documents"][0]["id"] == document.id

    forbidden = harness.client.post(
        "/api/operations/plugin_document.put",
        headers=headers,
        json={
            "collection": "cards",
            "key": "new",
            "title": "New",
            "markdown": "body\n",
            "links": [],
            "base_version": 0,
        },
    )
    assert forbidden.status_code == 403
    assert forbidden.json() == {
        "code": "forbidden",
        "status": 403,
        "detail": "Only a plugin can call plugin_document.put",
    }


def test_unreadable_note_storage_returns_503_without_writing(harness, failing_storage):
    plugin = harness.plugin()
    task_id = "blocked-note"
    with failing_storage("GetObject", f"/tasks/{task_id}/note.md"):
        with pytest.raises(OperationError) as error:
            _put(plugin, links=[f"note:{task_id}"], base_version=0)
    assert (error.value.status_code, error.value.code) == (503, "unavailable")
    assert harness.index_counts() == (0, 0)
    workspace = harness.workspace()
    assert get_artifact_store().list_artifacts([workspace]) == []
    assert not os.path.exists(os.path.join(get_app_dir(workspace), ".artifacts"))
