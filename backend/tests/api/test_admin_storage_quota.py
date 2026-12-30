"""Admin user listing reads storage quotas through the persistence backend."""

from __future__ import annotations

from contextlib import contextmanager

from fastapi.testclient import TestClient
from sqlmodel import Session

from app.auth.dependencies import CurrentUser, require_admin
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser
from app.main import app
from app.persistence import task_jobs


def test_admin_user_list_uses_data_api_storage_quota(monkeypatch):
    username = "quotaadmin_target"
    clerk_user_id = "clerk_quotaadmin_target"
    with Session(engine) as session:
        row = session.get(AuthUser, clerk_user_id)
        if row is None:
            session.add(
                AuthUser(
                    clerk_user_id=clerk_user_id,
                    username=username,
                    role="user",
                    token_balance=0.0,
                    storage_quota_bytes=111,
                )
            )
            session.commit()

    class FakeTransaction:
        def query(self, sql, parameters=None):
            return [{"storage_quota_bytes": 777}]

    class FakeDatabase:
        @contextmanager
        def transaction(self):
            yield FakeTransaction()

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(task_jobs, "_database", lambda: FakeDatabase())
    monkeypatch.setitem(
        app.dependency_overrides,
        require_admin,
        lambda: CurrentUser(clerk_user_id="clerk_admin", username="admin", role="admin"),
    )
    try:
        with TestClient(app) as client:
            response = client.get("/api/admin/users", params={"page_size": 200})
        assert response.status_code == 200, response.text
        user = next(item for item in response.json()["users"] if item["username"] == username)
        assert user["storage_quota_bytes"] == 777
    finally:
        app.dependency_overrides.pop(require_admin, None)
        with Session(engine) as session:
            row = session.get(AuthUser, clerk_user_id)
            if row is not None:
                session.delete(row)
                session.commit()


def test_admin_set_storage_quota_validates_username_and_updates_row(monkeypatch):
    username = "quotaadmin_update"
    clerk_user_id = "clerk_quotaadmin_update"
    with Session(engine) as session:
        row = session.get(AuthUser, clerk_user_id)
        if row is None:
            session.add(
                AuthUser(
                    clerk_user_id=clerk_user_id,
                    username=username,
                    role="user",
                    token_balance=0.0,
                )
            )
            session.commit()

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    monkeypatch.setitem(
        app.dependency_overrides,
        require_admin,
        lambda: CurrentUser(clerk_user_id="clerk_admin", username="admin", role="admin"),
    )
    try:
        with TestClient(app) as client:
            invalid = client.put(
                "/api/admin/users/bad%20name/storage-quota",
                json={"quota_bytes": 4096},
            )
            updated = client.put(
                f"/api/admin/users/{username}/storage-quota",
                json={"quota_bytes": 4096},
            )
        assert invalid.status_code == 400
        assert updated.status_code == 200, updated.text
        assert updated.json() == {"username": username, "storage_quota_bytes": 4096}
    finally:
        app.dependency_overrides.pop(require_admin, None)
        with Session(engine) as session:
            row = session.get(AuthUser, clerk_user_id)
            if row is not None:
                session.delete(row)
                session.commit()
