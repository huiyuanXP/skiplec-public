"""MCP authentication, task lifetime and separation from session credentials."""

import hashlib
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import delete
from sqlmodel import Session

from app.agent_sessions import store as turns
from app.auth.access_tokens import (
    RUN_SCOPES,
    create_personal_token,
    end_session_token,
    issue_run_token,
    issue_session_token,
    purge_session_tokens,
    verify,
)
from app.auth.dependencies import CurrentUser, current_user_for_id
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AccessTokenRow, AuthUser
from app.document_parsing import execution
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.persistence import access_tokens as store
from tests.persistence.test_access_tokens import DataApiAdapter

URL = "/api/access-tokens"


@pytest.fixture
def user(self_hosted_edition):
    current = current_user_for_id(settings.LOCAL_USER_CLERK_ID)
    yield current
    with Session(engine) as session:
        session.execute(delete(AccessTokenRow))
        session.get(AuthUser, current.clerk_user_id).deletion_purge_after = None
        session.commit()


def test_personal_token_digest_and_caller(user, caplog):
    created = create_personal_token(user, name="  Reader  ", write_tier="propose", scopes=["notes:read"])
    digest = hashlib.sha256(created.token.encode()).hexdigest()
    assert created.token.startswith("skp_")
    with Session(engine) as session:
        row = session.get(AccessTokenRow, created.record.id)
        assert row.token_hash == digest
        assert created.token not in str(row.model_dump())
        assert digest not in repr(row)
    caller = verify(created.token)
    assert caller.user == user
    assert caller.scopes == {"notes:read"}
    assert (caller.writer_type, caller.writer_id) == ("user", f"token:{created.record.id}")
    assert (caller.writer_label, caller.write_tier) == ("Reader", "propose")
    assert store.get_by_hash(digest).last_used_at
    assert store.revoke(user.clerk_user_id, created.record.id)
    assert verify(created.token) is None
    for secret in (created.token, digest):
        assert secret not in repr(created) + repr(caller) + caplog.text


def test_rejects_invalid_credentials_and_expired_accounts(user):
    assert verify("unrelated") is None
    assert verify("skp_random") is None
    created = create_personal_token(user, name="Expired", write_tier="auto")
    assert created.record.scopes == ["*"]
    with Session(engine) as session:
        session.get(AccessTokenRow, created.record.id).expires_at = datetime.now(UTC).replace(tzinfo=None)
        session.commit()
    assert verify(created.token) is None
    assert store.list_personal(user.clerk_user_id)[0].last_used_at is None
    valid = create_personal_token(user, name="Active", write_tier="auto")
    with Session(engine) as session:
        session.get(AuthUser, user.clerk_user_id).deletion_purge_after = datetime.now(UTC).replace(tzinfo=None)
        session.commit()
    assert verify(valid.token) is None


@pytest.mark.parametrize("scope", ["*", "nonexistent:read"])
def test_unknown_scope(user, scope):
    with pytest.raises(ValueError, match="scope"):
        create_personal_token(user, name="Test", write_tier="read", scopes=[scope])


@pytest.mark.parametrize("terminal", [TaskStatus.COMPLETED, TaskStatus.CANCELLED])
def test_run_lifetime_and_scope_ceiling(user, terminal):
    task = task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id)
    execution.start_run("lambda", task.id)
    workspace = f"users/{user.username}/tasks/{task.id}"
    created = issue_run_token(user, workspace=workspace, run_id=task.id, ttl=timedelta(days=1))
    caller = verify(created.token)
    assert caller.scopes == RUN_SCOPES
    assert caller.writer_type == "run" and caller.writer_id == caller.run_id == task.id
    assert caller.workspaces == {workspace} and caller.write_tier == "auto" and caller.staged_only
    assert caller.token_id == created.record.id
    assert not store.revoke(user.clerk_user_id, created.record.id)
    assert not store.list_personal(user.clerk_user_id)
    with Session(engine) as session:
        session.get(AccessTokenRow, created.record.id).scopes = ["*", "notes:read", "foo:write"]
        session.commit()
    assert verify(created.token).scopes == {"notes:read"}
    task_manager.update_task_status(task.id, terminal)
    assert verify(created.token) is None
    with pytest.raises(ValueError):
        issue_run_token(user, workspace=workspace, run_id=task.id, ttl=timedelta(hours=1))


def test_run_requires_execution(user):
    task = task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id)
    with pytest.raises(ValueError, match="active run"):
        issue_run_token(user, workspace=f"users/{user.username}", run_id=task.id, ttl=timedelta(hours=1))


@pytest.mark.parametrize("backend", ["sqlalchemy", "data_api"])
def test_run_tokens_expire_on_retry(user, monkeypatch, backend):
    if backend == "data_api":
        if engine.dialect.name != "postgresql":
            pytest.skip("Data API SQL runs on PostgreSQL")
        monkeypatch.setattr(store, "_data_api", lambda: True)
        monkeypatch.setattr(store, "_database", DataApiAdapter)
    task = task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id)
    workspace = f"users/{user.username}/tasks/{task.id}"

    def issue():
        return issue_run_token(user, workspace=workspace, run_id=task.id, ttl=timedelta(hours=1))

    first = execution.start_run("lambda", task.id)
    observed, unused = issue(), issue()
    assert task_manager.update_task_status(task.id, TaskStatus.FAILED)
    assert verify(observed.token) is None
    retry = execution.new_execution("lambda")
    assert retry["run_id"] != first
    assert task_manager.transition_task(
        task.id, TaskStatus.FAILED, TaskStatus.PROCESSING, result={"execution": retry}
    )
    for previous in (unused, observed):
        caller = verify(previous.token)
        assert caller is None
    current = issue()
    digest = hashlib.sha256(current.token.encode()).hexdigest()
    assert store.get_by_hash(digest).execution_id == retry["run_id"]
    assert verify(current.token).run_id == task.id


def test_run_requires_owned_task_and_workspace_and_bounded_ttl(user, unified_test_user):
    workspace = f"users/{user.username}/tasks/a"
    own = task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id)
    other = task_manager.create_task(TaskType.NOTE, "model", "test", f"clerk_{unified_test_user[0]}")
    execution.start_run("lambda", own.id, other.id)
    for path, task_id, ttl in [
        ("users/other/tasks/a", own.id, timedelta(minutes=5)),
        (f"users/{user.username}/../other/tasks/a", own.id, timedelta(minutes=5)),
        (workspace, other.id, timedelta(minutes=5)),
        (workspace, own.id, timedelta(0)),
        (workspace, own.id, timedelta(hours=25)),
    ]:
        with pytest.raises(ValueError):
            issue_run_token(user, workspace=path, run_id=task_id, ttl=ttl)


@pytest.fixture
def turn_id(user):
    key = uuid4().hex
    turns.start(
        turn_id=key, session_id=key, conversation_id=None, clerk_user_id=user.clerk_user_id,
        kind="chat", provider="pi", request={}, owner="worker",
    )
    yield key
    with turns.transaction() as tx:
        tx.execute("DELETE FROM agent_turns WHERE id = :id", {"id": key})


@pytest.mark.parametrize("status", ["completed", "stopped", "failed"])
def test_session_token_lifetime(user, turn_id, status, client):
    ws = f"users/{user.username}/tasks/a"
    created = issue_session_token(user, turn_id=turn_id, workspaces=[ws, ws], ttl=timedelta(minutes=5))
    assert created.record.workspaces == [ws]
    assert created.record.run_id == turn_id
    assert verify(created.token).token_id == created.record.id
    assert client.get(URL).json()["tokens"] == []
    assert client.delete(f"{URL}/{created.record.id}").status_code == 404
    assert turns.claim(turn_id, "worker")
    caller = verify(created.token)
    assert caller.workspaces == {ws} and not caller.staged_only
    assert caller.scopes == {"sources:read"} and caller.write_tier == "read"
    assert (caller.writer_type, caller.writer_id) == ("user", f"session:{turn_id}")
    assert turns.settle(turn_id, status, {}, by="owner", owner="worker")
    assert verify(created.token) is None


def test_lost_turn_token_can_recover(user, turn_id):
    created = issue_session_token(
        user, turn_id=turn_id, workspaces=[f"users/{user.username}/tasks/a"], ttl=timedelta(minutes=5)
    )
    with turns.transaction() as tx:
        tx.execute(
            "UPDATE agent_turns SET created_at = created_at - INTERVAL '1 minute' WHERE id = :id", {"id": turn_id}
        )
    assert turns.settle(turn_id, "failed", {}, by="expiry")
    assert verify(created.token)
    assert turns.heartbeat([turn_id], "worker") == {turn_id}
    assert verify(created.token)
    end_session_token(created.record.id)
    end_session_token(created.record.id)
    assert verify(created.token) is None


def test_session_requires_live_owned_turn_and_unexpired_token(user, turn_id, monkeypatch, unified_test_user):
    def issue(key):
        return issue_session_token(
            user, turn_id=key, workspaces=[f"users/{user.username}/tasks/a"], ttl=timedelta(minutes=5)
        )

    assert verify(issue(uuid4().hex).token) is None
    created = issue(turn_id)
    with monkeypatch.context() as patch:
        def unavailable(*args):
            raise RuntimeError("Storage down")

        patch.setattr(turns, "get", unavailable)
        with pytest.raises(store.AccessTokenStoreError):
            verify(created.token)
    with Session(engine) as session:
        session.get(AccessTokenRow, created.record.id).expires_at = datetime.now(UTC).replace(tzinfo=None)
        session.commit()
    assert verify(created.token) is None
    purge_session_tokens()
    with Session(engine) as session:
        assert session.get(AccessTokenRow, created.record.id) is None
    other = issue(turn_id)
    with turns.transaction() as tx:
        tx.execute(
            "UPDATE agent_turns SET clerk_user_id = :other WHERE id = :id",
            {"id": turn_id, "other": f"clerk_{unified_test_user[0]}"},
        )
    assert verify(other.token) is None


def test_session_token_validates_permissions_and_workspace_limit(user):
    ws = f"users/{user.username}/tasks/"
    args = dict(turn_id="turn", workspaces=[ws + "a"], ttl=timedelta(minutes=5))
    for invalid in (
        {"workspaces": []},
        {"workspaces": [ws + "a", "users/other/tasks/a"]},
        {"workspaces": [ws + "../other"]},
        {"workspaces": [ws + str(i) for i in range(201)]},
        {"ttl": timedelta(0)},
        {"scopes": ["*"]},
        {"scopes": ["unknown:read"]},
        {"write_tier": "unknown"},
        {"turn_id": ""},
    ):
        with pytest.raises(ValueError):
            issue_session_token(user, **(args | invalid))
    selected = [ws + str(i) for i in range(200)]
    assert issue_session_token(user, **(args | {"workspaces": selected + selected})).record.workspaces == selected


def test_personal_routes(user, client, unified_test_user):
    for body in [{"name": " "}, {"name": "x" * 121}, {"expires_in_days": 0}, {"expires_in_days": 3651}]:
        assert client.post(URL, json={"name": "Test", "write_tier": "read", **body}).status_code == 422
    response = client.post(URL, json={"name": "Test", "write_tier": "read", "expires_in_days": 1})
    assert response.status_code == 201
    assert response.headers["Cache-Control"] == "no-store"
    metadata = response.json()
    token = metadata.pop("token")
    assert set(metadata) == {"id", "name", "write_tier", "scopes", "created_at", "expires_at", "last_used_at"}
    assert metadata["created_at"].endswith("Z") and metadata["expires_at"].endswith("Z")
    assert client.get(URL).json() == {"creatable": True, "tokens": [metadata]}
    assert verify(token)
    listing = client.get(URL)
    assert listing.json()["tokens"][0]["last_used_at"].endswith("Z")
    assert token not in listing.text and hashlib.sha256(token.encode()).hexdigest() not in listing.text
    other = CurrentUser(f"clerk_{unified_test_user[0]}", unified_test_user[0], "user")
    foreign = create_personal_token(other, name="Other", write_tier="read")
    assert verify(foreign.token) is None
    assert client.delete(f"{URL}/{foreign.record.id}").status_code == 404
    assert client.delete(f"{URL}/{metadata['id']}").status_code == 204
    assert client.delete(f"{URL}/{metadata['id']}").status_code == 404
    assert client.get(URL).json()["tokens"] == []
    assert verify(token) is None


def test_missing_account_and_task_outage(user, monkeypatch):
    personal = create_personal_token(user, name="Test", write_tier="read")
    with monkeypatch.context() as patch:
        patch.setattr("app.auth.access_tokens.current_user_for_id", lambda subject: None)
        assert verify(personal.token) is None

    task = task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id)
    execution.start_run("lambda", task.id)
    issued = issue_run_token(user, workspace=f"users/{user.username}", run_id=task.id, ttl=timedelta(hours=1))

    def unavailable(task_id, *, strict):
        assert strict
        raise RuntimeError("Storage down")

    monkeypatch.setattr(task_manager, "get_task", unavailable)
    with pytest.raises(store.AccessTokenStoreError):
        verify(issued.token)


def test_hosted_routes(unified_authenticated_client):
    response = unified_authenticated_client.post(URL, json={"name": "Test", "write_tier": "read"})
    assert response.status_code == 403 and "OAuth" in response.text
    assert unified_authenticated_client.get(URL).json()["creatable"] is False


@pytest.mark.parametrize("mode", ["local", "clerk"])
def test_rest_rejects_mcp_even_with_session_cookie(unified_authenticated_client, monkeypatch, mode):
    monkeypatch.setattr(settings, "APP_MODE", mode)
    response = unified_authenticated_client.get("/api/auth/me", headers={"Authorization": "Bearer skp_test"})
    assert response.status_code == 401


def test_storage_failure_is_distinct_from_invalid_token(monkeypatch, user, client):
    def unavailable(*args, **kwargs):
        raise RuntimeError("Storage down")

    with monkeypatch.context() as patch:
        patch.setattr(store.engine, "connect", unavailable)
        with pytest.raises(store.AccessTokenStoreError):
            verify("skp_unknown")
    monkeypatch.setattr(store, "_data_api", unavailable)
    assert client.get(URL).status_code == 503
