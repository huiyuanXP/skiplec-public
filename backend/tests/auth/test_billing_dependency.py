"""Regression tests for the persisted-account billing boundary."""

import pytest
from fastapi import HTTPException

from app.auth import dependencies
from app.auth.dependencies import CurrentUser


class _EmptyResult:
    def first(self):
        return None


class _EmptySession:
    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def exec(self, _statement):
        return _EmptyResult()


def test_billing_dependency_rejects_claims_without_persisted_account(monkeypatch):
    """Email/display-name claims cannot authorize billing without an account row."""
    store = type("MissingAccountStore", (), {"get": lambda *_args: None})()
    monkeypatch.setattr(dependencies.auth_runtime, "get_account_store", lambda: store)
    monkeypatch.setattr(dependencies, "Session", lambda _engine: _EmptySession())

    current_user = CurrentUser(
        clerk_user_id="user_missing",
        username="missing",
        role="user",
        issuer="issuer",
        email="claimed@example.com",
        display_name="Claimed User",
    )

    with pytest.raises(HTTPException) as exc_info:
        dependencies.get_current_clerk_user(current_user)

    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == "Clerk account required for purchases"


def test_billing_dependency_fails_closed_on_data_api_error(monkeypatch):
    """An Aurora lookup error must not fall back to a matching SQLite account."""
    monkeypatch.setattr(dependencies.settings, "PERSISTENCE_BACKEND", "data_api")

    class FailingAccountStore:
        def get(self, *_args):
            raise RuntimeError("Aurora unavailable")

    class MatchingSqliteResult:
        def first(self):
            return type(
                "SqliteUser",
                (),
                {
                    "clerk_user_id": "user_data_api",
                    "email": "stale@example.com",
                    "display_name": "Stale User",
                },
            )()

    class MatchingSqliteSession(_EmptySession):
        def exec(self, _statement):
            return MatchingSqliteResult()

    session_calls = []
    monkeypatch.setattr(dependencies.auth_runtime, "get_account_store", lambda: FailingAccountStore())
    monkeypatch.setattr(
        dependencies,
        "Session",
        lambda _engine: session_calls.append(True) or MatchingSqliteSession(),
    )

    current_user = CurrentUser(
        clerk_user_id="user_data_api",
        username="data-api-user",
        role="user",
        issuer="issuer",
        email="claimed@example.com",
        display_name="Claimed User",
    )

    with pytest.raises(HTTPException) as exc_info:
        dependencies.get_current_clerk_user(current_user)

    assert exc_info.value.status_code == 503
    assert session_calls == []
