"""HTTP contract for checkpoints, rewind, retention and the storage-quota setting."""

from __future__ import annotations

import shutil
import uuid
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi import Request
from fastapi.testclient import TestClient
from sqlalchemy import event, text
from sqlmodel import Session

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.main import app
from app.shared.path_helper import get_app_dir
from app.shared.s3_service import S3Service

pytestmark = pytest.mark.skipif(engine.dialect.name != "postgresql", reason="kernel API tests run on PostgreSQL")


def _remove_namespace(username: str) -> None:
    try:
        service = S3Service()
        for obj in service.list_files(prefix=f"users/{username}/"):
            service.delete_file(obj["name"])
    except Exception:
        pass
    shutil.rmtree(get_app_dir(f"users/{username}"), ignore_errors=True)


@pytest.fixture
def api(monkeypatch):
    alice = f"cp_alice_{uuid.uuid4().hex[:8]}"
    bob = f"cp_bob_{uuid.uuid4().hex[:8]}"

    def fake_current_user(request: Request) -> CurrentUser:
        clerk_user_id = request.headers["x-test-user"]
        return CurrentUser(clerk_user_id=clerk_user_id, username=clerk_user_id, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_current_user)
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    with engine.begin() as connection:
        connection.execute(text("TRUNCATE artifacts, artifact_heads, op_records CASCADE"))
    client = TestClient(app)
    yield client, alice, bob
    app.dependency_overrides.pop(get_current_user, None)
    for user in (alice, bob):
        workspace = f"users/{user}/tasks/task-{uuid.uuid4().hex[:6]}"
        get_artifact_store().delete_workspaces([workspace])
        _remove_namespace(user)
    with engine.begin() as connection:
        connection.execute(text("TRUNCATE artifacts, artifact_heads, op_records CASCADE"))


def _workspace(username: str):
    folder = get_app_dir(f"users/{username}/tasks/task-{uuid.uuid4().hex[:8]}")
    Path(folder).mkdir(parents=True, exist_ok=True)
    return folder, workspace_for_task_folder(folder)


def test_checkpoint_list_rewind_and_tenant_isolation(api):
    client, alice, bob = api
    _folder, workspace = _workspace(alice)
    store = get_artifact_store()
    from app.kernel.artifacts import get_artifact_store as get_store

    store = get_store()
    v1 = {"page_001": {"summary": "v1"}}
    v2 = {"page_001": {"summary": "v2"}}
    store.put_json(workspace, "slides.page_analysis", "all_pages", v1, writer_type="user", writer_id=alice)
    store.put_json(workspace, "slides.page_analysis", "all_pages", v2, writer_type="user", writer_id=alice)
    listed = client.get("/api/checkpoints", params={"workspace": workspace}, headers={"x-test-user": alice})
    assert listed.status_code == 200, listed.text
    checkpoints = listed.json()
    assert len(checkpoints) == 2
    assert [item["version_after"] for item in checkpoints] == [2, 1]
    assert all(item["rewindable"] is True and item["rewind_reason"] is None for item in checkpoints)
    first_id = checkpoints[-1]["id"]

    rewind = client.post(
        f"/api/checkpoints/{first_id}/rewind",
        headers={"x-test-user": alice},
        json={"workspace": workspace},
    )
    assert rewind.status_code == 200, rewind.text
    body = rewind.json()
    assert body["conflicts"] == [
        {
            "kind": "slides.page_analysis",
            "key": "all_pages",
            "previous_head_version": 2,
            "target_version": 1,
            "new_version": 3,
        }
    ]
    assert store.read_json(store.head(workspace, "slides.page_analysis", "all_pages")) == v1

    forbidden_rewind = client.post(f"/api/checkpoints/{first_id}/rewind", headers={"x-test-user": bob})
    assert forbidden_rewind.status_code == 404
    forbidden_list = client.get("/api/checkpoints", params={"workspace": workspace}, headers={"x-test-user": bob})
    assert forbidden_list.status_code == 404
    unknown = client.post("/api/checkpoints/missing/rewind", headers={"x-test-user": alice}, json={})
    assert unknown.status_code == 404
    assert unknown.json()["detail"] == "Checkpoint not found"


def test_retention_api_rejects_another_users_workspace(api):
    client, alice, bob = api
    _folder, workspace = _workspace(alice)
    store = get_artifact_store()
    store.put_text(workspace, "note.chapter", "a", "A" * 100, writer_type="user", writer_id=alice)

    forbidden = client.post(
        "/api/checkpoints/retention/run",
        headers={"x-test-user": bob},
        json={"workspace": workspace},
    )
    assert forbidden.status_code == 404
    assert store.head(workspace, "note.chapter", "a") is not None

    run = client.post(
        "/api/checkpoints/retention/run",
        headers={"x-test-user": alice},
        json={"workspace": workspace},
    )
    assert run.status_code == 200, run.text
    assert run.json()["pruned_versions"] == 0


def test_storage_quota_setting_is_editable_in_self_hosted_mode(api, monkeypatch):
    client, alice, _bob = api
    monkeypatch.setattr(settings, "APP_MODE", "local")
    with Session(engine) as session:
        if session.get(AuthUser, alice) is None:
            session.add(AuthUser(clerk_user_id=alice, username=alice, role="admin", token_balance=0.0))
            session.commit()
    try:
        initial = client.get("/api/settings/storage-quota", headers={"x-test-user": alice})
        assert initial.status_code == 200, initial.text
        assert initial.json()["quota_bytes"] == 1024**3
        assert initial.json()["editable"] is True

        updated = client.put(
            "/api/settings/storage-quota",
            headers={"x-test-user": alice},
            json={"quota_bytes": 5000},
        )
        assert updated.status_code == 200, updated.text
        assert updated.json()["quota_bytes"] == 5000
        assert (
            client.get("/api/settings/storage-quota", headers={"x-test-user": alice}).json()["quota_bytes"]
            == 5000
        )
        invalid = client.put(
            "/api/settings/storage-quota",
            headers={"x-test-user": alice},
            json={"quota_bytes": 0},
        )
        assert invalid.status_code == 422
    finally:
        with Session(engine) as session:
            row = session.get(AuthUser, alice)
            if row is not None:
                session.delete(row)
                session.commit()


def test_undo_group_route_checks_ownership_and_restores_pre_group_version(api):
    client, alice, bob = api
    folder, workspace = _workspace(alice)
    store = get_artifact_store()
    v1 = {"page_001": {"summary": "v1"}}
    v2 = {"page_001": {"summary": "v2"}}
    store.put_json(workspace, "slides.page_analysis", "all_pages", v1, writer_type="user", writer_id=alice)
    store.put_json(
        workspace, "slides.page_analysis", "all_pages", v2, writer_type="user", writer_id=alice, group_id="undo-http"
    )
    from app.notes.note_rewind import register_builtin_rewind_hooks

    register_builtin_rewind_hooks()

    forbidden = client.post("/api/checkpoints/groups/undo-http/undo", headers={"x-test-user": bob})
    assert forbidden.status_code == 404
    assert store.read_json(store.head(workspace, "slides.page_analysis", "all_pages")) == v2

    response = client.post("/api/checkpoints/groups/undo-http/undo", headers={"x-test-user": alice})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["group_id"] == "undo-http"
    assert body["changes"][0]["target_version"] == 1
    assert store.read_json(store.head(workspace, "slides.page_analysis", "all_pages")) == v1
    assert (Path(folder) / "slides_img" / "all_pages.json").exists()


def test_rewind_hook_failure_returns_500_and_next_rewind_repairs_projection(api):
    from app.kernel.rewind_registry import register_rewind_hook, rewind_lock_for
    from app.notes import note_rewind
    from app.notes.note_rewind import register_builtin_rewind_hooks

    client, alice, _bob = api
    folder, workspace = _workspace(alice)
    store = get_artifact_store()
    v1 = {"page_001": {"summary": "v1"}}
    store.put_json(workspace, "slides.page_analysis", "all_pages", v1, writer_type="user", writer_id=alice)
    checkpoint = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == "slides.page_analysis" and record.version_after == 1
    )
    store.put_json(
        workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": "v2"}},
        writer_type="user", writer_id=alice,
    )
    original = note_rewind.apply_slides_page_analysis_rewind
    lock_factory = rewind_lock_for("slides.page_analysis")
    attempts = {"count": 0}

    def flaky(ws, artifact):
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise RuntimeError("projection down")
        return original(ws, artifact)

    register_rewind_hook("slides.page_analysis", flaky, lock_factory=lock_factory)
    try:
        failing_client = TestClient(app, raise_server_exceptions=False)
        failed = failing_client.post(
            f"/api/checkpoints/{checkpoint.id}/rewind",
            headers={"x-test-user": alice},
            json={"workspace": workspace},
        )
        assert failed.status_code == 500
        assert not (Path(folder) / "slides_img" / "all_pages.json").exists()
        repaired = client.post(
            f"/api/checkpoints/{checkpoint.id}/rewind",
            headers={"x-test-user": alice},
            json={"workspace": workspace},
        )
        assert repaired.status_code == 200, repaired.text
        assert store.read_json(store.head(workspace, "slides.page_analysis", "all_pages")) == v1
        assert (Path(folder) / "slides_img" / "all_pages.json").exists()
    finally:
        register_builtin_rewind_hooks()


def test_recording_page_analysis_rewind_updates_frames_projection(api):
    import json

    client, alice, _bob = api
    folder, workspace = _workspace(alice)
    store = get_artifact_store()
    v1 = {"page_001": {"summary": "recording-v1"}}
    store.put_json(workspace, "recording.page_analysis", "all_pages", v1, writer_type="user", writer_id=alice)
    checkpoint = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == "recording.page_analysis" and record.version_after == 1
    )
    store.put_json(
        workspace, "recording.page_analysis", "all_pages", {"page_001": {"summary": "recording-v2"}},
        writer_type="user", writer_id=alice,
    )
    response = client.post(
        f"/api/checkpoints/{checkpoint.id}/rewind",
        headers={"x-test-user": alice},
        json={"workspace": workspace},
    )
    assert response.status_code == 200, response.text
    assert json.loads((Path(folder) / "frames" / "all_pages.json").read_text(encoding="utf-8")) == v1


def test_rewind_of_unprojected_kind_returns_409(api):
    client, alice, _bob = api
    _folder, workspace = _workspace(alice)
    store = get_artifact_store()
    store.put_json(workspace, "note.outline", "outline", {"v": 1}, writer_type="user", writer_id=alice)
    checkpoint = store.list_workspace_checkpoints(workspace)[0]
    response = client.post(
        f"/api/checkpoints/{checkpoint.id}/rewind",
        headers={"x-test-user": alice},
        json={"workspace": workspace},
    )
    assert response.status_code == 409
    assert "projection" in response.json()["detail"]
    listed = client.get("/api/checkpoints", params={"workspace": workspace}, headers={"x-test-user": alice})
    assert listed.status_code == 200, listed.text
    assert listed.json()[0]["rewindable"] is False
    assert "projection" in listed.json()[0]["rewind_reason"]


def test_rewind_and_undo_timeouts_return_503(api, monkeypatch):
    from app.kernel import checkpoint_operations, checkpoint_routes
    from app.persistence.locking import NamedLockTimeout

    client, alice, _bob = api
    _folder, workspace = _workspace(alice)
    store = get_artifact_store()
    v1 = {"page_001": {"summary": "v1"}}
    store.put_json(workspace, "slides.page_analysis", "all_pages", v1, writer_type="user", writer_id=alice)
    checkpoint = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == "slides.page_analysis" and record.version_after == 1
    )
    store.put_json(
        workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": "v2"}},
        writer_type="user", writer_id=alice, group_id="timeout-group",
    )

    def timeout(*args, **kwargs):
        raise NamedLockTimeout("note:x:task-1")

    monkeypatch.setattr(checkpoint_operations, "rewind_checkpoint", timeout)
    rewind = client.post(
        f"/api/checkpoints/{checkpoint.id}/rewind",
        headers={"x-test-user": alice},
        json={"workspace": workspace},
    )
    assert rewind.status_code == 503
    assert rewind.headers["Retry-After"] == "1"
    assert "retry" in rewind.json()["detail"].lower()

    monkeypatch.setattr(checkpoint_routes, "undo_group", timeout)
    undo = client.post(
        "/api/checkpoints/groups/timeout-group/undo", headers={"x-test-user": alice}, json={"workspace": workspace}
    )
    assert undo.status_code == 503
    assert undo.headers["Retry-After"] == "1"
    assert "retry" in undo.json()["detail"].lower()


@pytest.mark.parametrize("kind", ["slides.page_analysis", "paper.layout", "paper.translation"])
def test_rewind_returns_503_when_non_note_writer_lock_is_held(api, monkeypatch, kind):
    import os

    from app.kernel.projection_locks import folder_projection_lock
    from app.notes import note_store
    from app.paper_reader.translation_service import locked_translation

    client, alice, _bob = api
    folder, workspace = _workspace(alice)
    task_id = os.path.basename(folder.rstrip(os.sep))
    store = get_artifact_store()
    monkeypatch.setattr(note_store, "NOTE_LOCK_TIMEOUT_SECONDS", 1)

    if kind == "paper.translation":
        key = "translations"
        v1 = {"blocks": {"b1": {"translated_text": "v1"}}}
        v2 = {"blocks": {"b1": {"translated_text": "v2"}}}
        writer_lock = locked_translation(alice, task_id)
    else:
        key = "layout.json" if kind == "paper.layout" else "all_pages"
        v1 = {"pages": [{"pageIndex": 0, "width": 10.0, "height": 10.0, "blocks": []}]} if kind == "paper.layout" else {
            "page_001": {"summary": "v1"}
        }
        v2 = {"pages": [{"pageIndex": 0, "width": 20.0, "height": 20.0, "blocks": []}]} if kind == "paper.layout" else {
            "page_001": {"summary": "v2"}
        }
        writer_lock = folder_projection_lock(kind, folder)

    store.put_json(workspace, kind, key, v1, writer_type="user", writer_id=alice)
    checkpoint = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == kind and record.version_after == 1
    )
    store.put_json(workspace, kind, key, v2, writer_type="user", writer_id=alice)
    expected_head = store.read_json(store.get(workspace, kind, key, 2))

    with writer_lock:
        response = client.post(
            f"/api/checkpoints/{checkpoint.id}/rewind",
            headers={"x-test-user": alice},
            json={"workspace": workspace},
        )

    assert response.status_code == 503, response.text
    assert response.headers["Retry-After"] == "1"
    assert store.read_json(store.head(workspace, kind, key)) == expected_head


def test_rewind_and_undo_record_the_username_as_writer_id(api, monkeypatch):
    from app.auth.dependencies import CurrentUser, get_current_user

    client, alice, _bob = api

    def distinct_identity(request: Request) -> CurrentUser:
        username = request.headers["x-test-user"]
        return CurrentUser(clerk_user_id=f"clerk_distinct_{username}", username=username, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, distinct_identity)
    _folder, workspace = _workspace(alice)
    store = get_artifact_store()
    store.put_json(workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": "v1"}}, writer_type="user", writer_id=alice)
    checkpoint = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == "slides.page_analysis" and record.version_after == 1
    )
    store.put_json(
        workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": "v2"}},
        writer_type="user", writer_id=alice,
    )
    rewind = client.post(
        f"/api/checkpoints/{checkpoint.id}/rewind", headers={"x-test-user": alice}, json={"workspace": workspace}
    )
    assert rewind.status_code == 200, rewind.text
    rewind_group = rewind.json()["rewind_group_id"]
    records = store.list_workspace_checkpoints(workspace)
    rewind_record = next(record for record in records if record.group_id == rewind_group)
    assert rewind_record.writer_type == "user"
    assert rewind_record.writer_id == alice

    undo = client.post(
        f"/api/checkpoints/groups/{rewind_group}/undo",
        headers={"x-test-user": alice},
        json={"workspace": workspace},
    )
    assert undo.status_code == 200, undo.text
    undo_group_id = undo.json()["undo_group_id"]
    undo_record = next(
        record for record in store.list_workspace_checkpoints(workspace) if record.group_id == undo_group_id
    )
    assert undo_record.writer_type == "user"
    assert undo_record.writer_id == alice


def test_rewind_operation_records_run_and_can_be_undone(api):
    from app.kernel.operations import OperationCaller, execute_operation

    client, alice, _bob = api
    _folder, workspace = _workspace(alice)
    store = get_artifact_store()
    kind, key = "slides.page_analysis", "all_pages"
    v1 = {"page_001": {"summary": "v1"}}
    v2 = {"page_001": {"summary": "v2"}}
    store.put_json(workspace, kind, key, v1, writer_type="user", writer_id=alice)
    checkpoint = store.list_workspace_checkpoints(workspace)[0]
    store.put_json(workspace, kind, key, v2, writer_type="user", writer_id=alice)
    caller = OperationCaller(
        user=CurrentUser(clerk_user_id=alice, username=alice, role="user"),
        scopes=frozenset({"checkpoints:write"}),
        writer_type="run",
        writer_id="agent-1",
        run_id="run-1",
    )

    result = execute_operation("checkpoint.rewind", {"checkpoint_id": checkpoint.id}, caller)
    assert store.read_json(store.head(workspace, kind, key)) == v1
    record = store.list_workspace_checkpoints(workspace)[-1]
    assert (record.writer_type, record.writer_id, record.run_id) == ("run", "agent-1", "run-1")
    assert record.group_id == result.rewind_group_id

    undo = client.post(f"/api/checkpoints/groups/{result.rewind_group_id}/undo", headers={"x-test-user": alice})
    assert undo.status_code == 200, undo.text
    assert store.read_json(store.head(workspace, kind, key)) == v2


def test_rewind_operation_requires_write_scope_and_owned_checkpoint(api):
    from app.kernel.operations import OperationCaller, OperationError, execute_operation

    _client, alice, bob = api
    _folder, workspace = _workspace(alice)
    store = get_artifact_store()
    store.put_text(workspace, "note.chapter", "a", "v1", writer_type="user", writer_id=alice)
    owner = CurrentUser(clerk_user_id=alice, username=alice, role="user")
    reader = OperationCaller(owner, frozenset({"checkpoints:read"}))
    listed = execute_operation("checkpoint.list", {"workspace": workspace}, reader)
    payload = {"checkpoint_id": listed.checkpoints[0].id}

    with pytest.raises(OperationError) as forbidden:
        execute_operation("checkpoint.rewind", payload, reader)
    assert forbidden.value.status_code == 403

    other = CurrentUser(clerk_user_id=bob, username=bob, role="user")
    with pytest.raises(OperationError) as foreign:
        execute_operation("checkpoint.rewind", payload, OperationCaller.session(other))
    assert (foreign.value.status_code, foreign.value.detail) == (404, "Workspace not found")

    with pytest.raises(OperationError) as mismatch:
        execute_operation(
            "checkpoint.rewind", {**payload, "workspace": f"{workspace}-other"}, OperationCaller.session(owner)
        )
    assert (mismatch.value.status_code, mismatch.value.detail) == (404, "Checkpoint not found")


_AGENT_WRITES = "/api/checkpoints/agent-note-writes"


def test_agent_note_writes_auto_edit_and_undo(api, monkeypatch):
    from app.auth.access_tokens import create_personal_token, verify
    from app.kernel.operations import execute_operation
    from app.notes import note_store
    from app.persistence.access_tokens import revoke
    from app.shared.path_helper import UniversalFileHandler
    from tests.conftest import create_user, delete_user

    client, alice, _bob = api
    user = CurrentUser(clerk_user_id=create_user(alice), username=alice, role="user")
    monkeypatch.setitem(app.dependency_overrides, get_current_user, lambda: user)
    folder, _workspace_id = _workspace(alice)
    task_id = Path(folder).name
    try:
        note_store.save_note(alice, task_id, "before\n", source="import", file_name="Gradient descent.md")
        issued = create_personal_token(user, name="Assistant", write_tier="auto")
        caller = verify(issued.token)
        assert caller is not None
        edited = execute_operation(
            "note.apply_edit", {"task_id": task_id, "base_version": 1, "content": "after\n"}, caller
        )

        initial = client.get(_AGENT_WRITES)
        assert initial.status_code == 200, initial.text
        assert initial.json()["writes"] == []
        since = datetime.fromisoformat(initial.json()["checked_at"])
        assert since.utcoffset() is not None
        params = {"since": since.astimezone(timezone(timedelta(hours=8))).isoformat()}
        response = client.get(_AGENT_WRITES, params=params)
        assert response.status_code == 200, response.text
        (write,) = response.json()["writes"]
        created = datetime.fromisoformat(write.pop("created_at"))
        assert since - timedelta(minutes=2) < created <= since <= datetime.fromisoformat(response.json()["checked_at"])
        assert write == {
            "task_id": task_id,
            "title": "Gradient descent",
            "writer_label": "Assistant",
            "group_id": edited.checkpoint_group_id,
            "undoable": True,
        }
        assert revoke(user.clerk_user_id, issued.record.id)
        assert client.get(_AGENT_WRITES, params=params).json()["writes"][0]["writer_label"] is None
        undo = client.post(f"/api/checkpoints/groups/{write['group_id']}/undo")
        assert undo.status_code == 200, undo.text
        assert UniversalFileHandler.read_stored(str(Path(folder) / "Gradient descent.md")) == "before\n"
    finally:
        delete_user(alice)


def test_agent_note_writes_group_and_later_save(api):
    client, alice, bob = api
    _folder, workspace = _workspace(alice)
    store = get_artifact_store()
    now = datetime.now(UTC)
    params = {"since": (now - timedelta(days=2)).isoformat()}
    headers = {"x-test-user": alice}

    def writes():
        response = client.get(_AGENT_WRITES, params=params, headers=headers)
        assert response.status_code == 200, response.text
        return response.json()["writes"]

    note = (workspace, "note.final", "note")
    store.put_text(*note, "old", writer_id="token:old", created_at=now - timedelta(hours=25))
    original = store.put_text(*note, "original", writer_id=alice)
    for body in ("first", "second"):
        store.put_text(*note, body, writer_id="token:removed", group_id="one-edit")
    (write,) = writes()
    assert write["group_id"] == "one-edit" and write["undoable"] is True
    assert write["title"] is None and write["writer_label"] is None
    assert client.get(_AGENT_WRITES, params=params, headers={"x-test-user": bob}).json()["writes"] == []
    store.delete_artifacts(workspace, [original.id])
    assert writes()[0]["undoable"] is False
    store.put_text(*note, "another edit", writer_id="token:removed", group_id="another-edit")
    assert writes()[0]["undoable"] is True
    store.put_text(*note, "user save", writer_id=alice)
    assert [item["undoable"] for item in writes()] == [False, False]


def test_agent_note_writes_empty_poll_and_timezone(api):
    client, alice, _bob = api
    headers = {"x-test-user": alice}
    for invalid in ("2026-01-01T12:00:00", "1700000000"):
        assert client.get(_AGENT_WRITES, params={"since": invalid}, headers=headers).status_code == 422
    queries = []

    def capture(conn, cursor, statement, parameters, context, executemany):
        queries.append(statement)

    event.listen(engine, "before_cursor_execute", capture)
    try:
        response = client.get(_AGENT_WRITES, params={"since": "2026-01-01T12:00:00Z"}, headers=headers)
        assert response.status_code == 200 and response.json()["writes"] == []
        assert len(queries) == 1
    finally:
        event.remove(engine, "before_cursor_execute", capture)


def test_agent_note_writes_requires_restorable_group(api):
    client, alice, _bob = api
    _folder, workspace = _workspace(alice)
    store = get_artifact_store()
    headers = {"x-test-user": alice}
    params = {"since": datetime.now(UTC).isoformat()}

    def latest():
        writes = client.get(_AGENT_WRITES, params=params, headers=headers).json()["writes"]
        return writes[0]["undoable"]

    store.put_text(workspace, "note.final", "note", "initial", writer_id="token:one")
    assert latest() is False
    store.put_text(workspace, "note.final", "note", "updated", writer_id="token:one", group_id="mixed")
    assert latest() is True
    store.put_text(workspace, "note.chapter", "chapter", "new", writer_id="token:one", group_id="mixed")
    assert latest() is False
    assert client.post("/api/checkpoints/groups/mixed/undo", headers=headers).status_code == 409
