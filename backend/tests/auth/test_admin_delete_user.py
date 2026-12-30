"""Admin account deletion through `/api/tokens/admin/delete-user`."""

import secrets
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlmodel import Session

from app.auth import runtime as auth_runtime
from app.core.db import engine
from app.core.db_models import AuthUser, TokenTransaction, UsageEvent
from app.main import app
from app.notes import search_index
from tests.auth.test_account_store_contract import _data_api_harness, _verified

ADMIN_KEY = secrets.token_urlsafe(48)


@pytest.fixture
def admin_client(monkeypatch):
    monkeypatch.setenv("ADMIN_API_KEY", ADMIN_KEY)
    with TestClient(app) as client:
        yield client


def _delete(client: TestClient, username: str):
    return client.post(
        "/api/tokens/admin/delete-user",
        headers={"X-Admin-Key": ADMIN_KEY},
        json={"username": username},
    )


def _projection_rows(username: str) -> int:
    with engine.begin() as connection:
        return sum(
            connection.execute(
                text(f"SELECT COUNT(*) FROM {table} WHERE username=:username"), {"username": username}
            ).scalar_one()
            for table in ("note_search_documents", "note_search_states")
        )


def test_route_deletes_the_sql_account_ledger_and_search_projection(
    admin_client, fake_clerk_identity_deleter
):
    username = f"deleted_{uuid4().hex[:8]}"
    subject = f"user_{username}"
    with Session(engine) as session:
        session.add(AuthUser(clerk_user_id=subject, username=username, role="user"))
        session.commit()
        session.add(TokenTransaction(clerk_user_id=subject, amount=1000, transaction_type="signup"))
        session.add(UsageEvent(call_id=f"own_{username}", clerk_user_id=subject, purpose="chat", status="success"))
        session.add(
            UsageEvent(call_id=f"kept_{username}", clerk_user_id="kept-subject", purpose="chat", status="success")
        )
        session.commit()
    search_index.upsert_note(username, "private-task", "note.md", "retained private text")
    search_index.mark_ready(username)
    search_index.upsert_note("kept-owner", "kept-task", "note.md", "kept text")

    response = _delete(admin_client, username)

    assert response.status_code == 200
    assert response.json() == {"username": username, "deleted": True}
    with Session(engine) as session:
        assert session.get(AuthUser, subject) is None
        assert session.get(UsageEvent, f"own_{username}") is None
        assert session.get(UsageEvent, f"kept_{username}") is not None
    assert _projection_rows(username) == 0
    assert _projection_rows("kept-owner") == 1
    assert fake_clerk_identity_deleter.deleted == [subject]
    assert _delete(admin_client, username).status_code == 404


def test_route_deletes_through_the_data_api_account_store(
    admin_client, monkeypatch, tmp_path: Path, fake_clerk_identity_deleter
):
    harness = _data_api_harness(tmp_path / "admin-delete.sqlite3")
    monkeypatch.setattr(auth_runtime, "get_account_store", lambda: harness.store)
    account = harness.store.sync_verified(_verified(subject="user_aurora"))
    search_index.upsert_note(account.storage_owner_key, "aurora-task", "note.md", "aurora private text")

    response = _delete(admin_client, account.storage_owner_key)

    assert response.status_code == 200
    assert harness.store.get("https://clerk.test", "user_aurora") is None
    assert harness.ledger_count() == 0
    assert _projection_rows(account.storage_owner_key) == 0
    assert fake_clerk_identity_deleter.deleted == ["user_aurora"]


def test_route_refuses_an_account_that_claimed_a_legacy_namespace(
    admin_client, monkeypatch, tmp_path: Path, fake_clerk_identity_deleter
):
    harness = _data_api_harness(tmp_path / "admin-delete-claimed.sqlite3")
    monkeypatch.setattr(auth_runtime, "get_account_store", lambda: harness.store)
    account = harness.store.sync_verified(_verified(subject="user_claimed"))
    assert harness.claim_legacy_namespace is not None
    harness.claim_legacy_namespace(account.subject)

    response = _delete(admin_client, account.storage_owner_key)

    assert response.status_code == 409
    assert harness.store.get("https://clerk.test", "user_claimed") == account
    assert fake_clerk_identity_deleter.deleted == []
