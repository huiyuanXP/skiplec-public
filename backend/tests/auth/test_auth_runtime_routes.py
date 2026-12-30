"""HTTP contract for the migration-safe Clerk account path."""

from __future__ import annotations

from dataclasses import replace
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient

from app.auth import runtime as auth_runtime
from app.auth.account_store import (
    Account,
    AccountNotFoundError,
    AccountSetupConflictError,
    VerifiedClerkIdentity,
)
from app.auth.clerk_identity import ClerkIdentityVerificationError
from app.auth.database_errors import DATABASE_RESUMING_DETAIL
from app.auth.service import create_access_token
from app.core.config import settings
from app.main import app
from app.persistence.data_api import DataApiStatementTimeoutError, DataApiUnavailableError

ISSUER = "https://clerk.test"
SUBJECT = "user_ada"
EMAIL = "ada@example.test"


@pytest.fixture(autouse=True)
def _isolate_auth_runtime_cache():
    auth_runtime.reset_auth_runtime_factories()
    yield
    auth_runtime.reset_auth_runtime_factories()


class _Verifier:
    def verify(self, token: str) -> VerifiedClerkIdentity:
        assert token == "verified-clerk-token"
        return VerifiedClerkIdentity._from_authoritative_verifier(
            issuer=ISSUER,
            subject=SUBJECT,
            verified_primary_email=EMAIL,
        )


class _DurableAccountState:
    def __init__(self) -> None:
        self.accounts: dict[tuple[str, str], Account] = {}
        self.get_calls = 0


class _StoreView:
    """A new view per simulated cold start over one durable database state."""

    def __init__(self, state: _DurableAccountState) -> None:
        self._state = state

    def sync_verified(self, identity: VerifiedClerkIdentity) -> Account:
        key = (identity.issuer, identity.subject)
        account = self._state.accounts.get(key)
        if account is None:
            account = Account(
                id="account-ada",
                issuer=identity.issuer,
                subject=identity.subject,
                verified_email_normalized=identity.verified_primary_email,
                storage_owner_key="acct_ada",
                token_balance=Decimal("1000"),
                role="user",
                display_name=None,
                setup_complete=False,
            )
        else:
            account = replace(
                account,
                verified_email_normalized=identity.verified_primary_email,
            )
        self._state.accounts[key] = account
        return account

    def get(self, issuer: str, subject: str) -> Account | None:
        self._state.get_calls += 1
        return self._state.accounts.get((issuer, subject))

    def complete_setup(self, issuer: str, subject: str, display_name: str) -> Account:
        key = (issuer, subject)
        account = self._state.accounts.get(key)
        if account is None:
            raise AccountNotFoundError
        normalized = display_name.strip()
        if account.setup_complete and account.display_name != normalized:
            raise AccountSetupConflictError
        account = replace(account, display_name=normalized, setup_complete=True)
        self._state.accounts[key] = account
        return account

    def update_display_name(self, issuer: str, subject: str, display_name: str) -> Account:
        key = (issuer, subject)
        account = self._state.accounts[key]
        account = replace(account, display_name=display_name.strip())
        self._state.accounts[key] = account
        return account


def test_clerk_setup_replay_survives_cold_factory_reset_and_me_reads_once(monkeypatch) -> None:
    state = _DurableAccountState()
    stores: list[_StoreView] = []
    welcome_repairs: list[str] = []

    def build_store() -> _StoreView:
        store = _StoreView(state)
        stores.append(store)
        return store

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "CLERK_ISSUER", ISSUER)
    monkeypatch.setattr(settings, "SECRET_KEY", "stable-secret-across-cold-starts")
    monkeypatch.setattr(settings, "AUTH_COOKIE_SECURE", True)
    monkeypatch.setattr(auth_runtime, "_build_account_store", build_store)
    monkeypatch.setattr(auth_runtime, "_build_clerk_verifier", _Verifier)

    from app.auth import routes

    monkeypatch.setattr(
        routes,
        "repair_welcome_note",
        welcome_repairs.append,
        raising=False,
    )
    client = TestClient(app, base_url="https://app.example.test")

    synced = client.post(
        "/api/auth/clerk-sync",
        json={"clerk_token": "verified-clerk-token"},
    )
    assert synced.status_code == 200
    assert synced.json() == {"access_token": "", "needs_setup": True}

    first_setup = client.post(
        "/api/auth/clerk-setup",
        json={"clerk_token": "verified-clerk-token", "display_name": " Ada "},
    )
    replayed_setup = client.post(
        "/api/auth/clerk-setup",
        json={"clerk_token": "verified-clerk-token", "display_name": "Ada"},
    )
    assert first_setup.status_code == 200
    assert replayed_setup.status_code == 200
    assert "Secure" in first_setup.headers["set-cookie"]
    assert "HttpOnly" in first_setup.headers["set-cookie"]
    assert welcome_repairs == ["acct_ada", "acct_ada"]

    auth_runtime.reset_auth_runtime_factories()
    me = client.get("/api/auth/me")

    assert me.status_code == 200
    assert me.json() == {
        "username": "acct_ada",
        "role": "user",
        "email": EMAIL,
        "display_name": "Ada",
        "deletion_purge_after": None,
    }
    assert len(stores) == 2
    assert state.get_calls == 1


def test_clerk_setup_rejects_a_different_display_name(monkeypatch) -> None:
    state = _DurableAccountState()
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "CLERK_ISSUER", ISSUER)
    monkeypatch.setattr(settings, "SECRET_KEY", "stable-secret-across-cold-starts")
    monkeypatch.setattr(auth_runtime, "_build_account_store", lambda: _StoreView(state))
    monkeypatch.setattr(auth_runtime, "_build_clerk_verifier", _Verifier)

    from app.auth import routes

    monkeypatch.setattr(routes, "repair_welcome_note", lambda _owner: None)
    client = TestClient(app, base_url="https://app.example.test")
    client.post("/api/auth/clerk-sync", json={"clerk_token": "verified-clerk-token"})
    client.post(
        "/api/auth/clerk-setup",
        json={"clerk_token": "verified-clerk-token", "display_name": "Ada"},
    )

    conflict = client.post(
        "/api/auth/clerk-setup",
        json={"clerk_token": "verified-clerk-token", "display_name": "Grace"},
    )

    assert conflict.status_code == 409
    assert state.accounts[(ISSUER, SUBJECT)].display_name == "Ada"

def test_clerk_sync_database_unavailable_is_retryable_503(monkeypatch) -> None:
    class UnavailableStore(_StoreView):
        def sync_verified(self, identity: VerifiedClerkIdentity) -> Account:
            raise DataApiUnavailableError("database unavailable")

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "CLERK_ISSUER", ISSUER)
    monkeypatch.setattr(
        auth_runtime,
        "_build_account_store",
        lambda: UnavailableStore(_DurableAccountState()),
    )
    monkeypatch.setattr(auth_runtime, "_build_clerk_verifier", _Verifier)
    response = TestClient(app).post(
        "/api/auth/clerk-sync",
        json={"clerk_token": "verified-clerk-token"},
    )

    assert response.status_code == 503
    assert response.json() == {"detail": DATABASE_RESUMING_DETAIL}
    assert response.headers["retry-after"] == "2"


@pytest.mark.parametrize("rejection", ["wrong issuer", "unverified primary email"])
def test_clerk_sync_rejects_an_identity_before_account_storage(monkeypatch, rejection) -> None:
    class RejectingVerifier:
        def verify(self, _token: str) -> VerifiedClerkIdentity:
            raise ClerkIdentityVerificationError(rejection)

    store_builds = 0

    def unexpected_store():
        nonlocal store_builds
        store_builds += 1
        raise AssertionError("the account store must not observe rejected identities")

    monkeypatch.setattr(auth_runtime, "_build_clerk_verifier", RejectingVerifier)
    monkeypatch.setattr(auth_runtime, "_build_account_store", unexpected_store)

    response = TestClient(app).post(
        "/api/auth/clerk-sync",
        json={"clerk_token": "rejected-clerk-token"},
    )

    assert response.status_code == 401
    assert response.json() == {"detail": "Authentication failed"}
    assert "retry-after" not in response.headers
    assert store_builds == 0


def test_me_database_timeout_is_503_without_retry_after(monkeypatch) -> None:
    class TimeoutStore(_StoreView):
        def get(self, issuer: str, subject: str) -> Account | None:
            raise DataApiStatementTimeoutError("statement timed out")

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "CLERK_ISSUER", ISSUER)
    monkeypatch.setattr(settings, "SECRET_KEY", "stable-secret-across-cold-starts")
    monkeypatch.setattr(
        auth_runtime,
        "_build_account_store",
        lambda: TimeoutStore(_DurableAccountState()),
    )
    token = create_access_token(SUBJECT, "acct_ada")

    response = TestClient(app).get(
        "/api/auth/me",
        headers={"Authorization": f"Bearer {token}"},
    )

    assert response.status_code == 503
    assert response.json() == {"detail": "Account database temporarily unavailable"}
    assert "retry-after" not in response.headers


def test_me_database_resuming_is_retryable_503(monkeypatch) -> None:
    class ResumingStore(_StoreView):
        def get(self, issuer: str, subject: str) -> Account | None:
            raise DataApiUnavailableError("database resuming")

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "CLERK_ISSUER", ISSUER)
    monkeypatch.setattr(settings, "SECRET_KEY", "stable-secret-across-cold-starts")
    monkeypatch.setattr(
        auth_runtime,
        "_build_account_store",
        lambda: ResumingStore(_DurableAccountState()),
    )
    token = create_access_token(SUBJECT, "acct_ada")

    response = TestClient(app).get(
        "/api/auth/me",
        headers={"Authorization": f"Bearer {token}"},
    )

    assert response.status_code == 503
    assert response.json() == {"detail": DATABASE_RESUMING_DETAIL}
    assert response.headers["retry-after"] == "2"


def test_pi_stream_database_resuming_is_reported_to_the_proxy_client(monkeypatch) -> None:
    class ResumingStore(_StoreView):
        def get(self, issuer: str, subject: str) -> Account | None:
            raise DataApiUnavailableError("database resuming")

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "CLERK_ISSUER", ISSUER)
    monkeypatch.setattr(settings, "SECRET_KEY", "stable-secret-across-cold-starts")
    monkeypatch.setattr(
        auth_runtime,
        "_build_account_store",
        lambda: ResumingStore(_DurableAccountState()),
    )
    token = create_access_token(SUBJECT, "acct_ada")

    response = TestClient(app).post(
        "/api/chat/pi/api/stream",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "model": {"id": "test-model", "provider": "builtin"},
            "context": {"messages": []},
            "options": {"maxTokens": 1000},
        },
    )

    assert response.status_code == 503
    assert response.json()["error"] == f"503 {DATABASE_RESUMING_DETAIL}"
    assert response.headers["retry-after"] == "2"


@pytest.mark.parametrize("path", ["/api/auth/me", "/api/stripe/packages"])
@pytest.mark.parametrize(("role", "admin_ids", "expected"), [
    ("user", SUBJECT, True),
    ("admin", "other_subject", False),
    ("admin", "", True),
    ("user", "", False),
])
def test_me_and_stripe_match_require_admin(monkeypatch, path, role, admin_ids, expected):
    from fastapi import HTTPException

    from app.auth.dependencies import CurrentUser, require_admin

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "CLERK_ISSUER", ISSUER)
    monkeypatch.setattr(settings, "ADMIN_CLERK_USER_IDS", admin_ids)
    monkeypatch.setattr(settings, "SECRET_KEY", "stable-secret-across-cold-starts")
    state = _DurableAccountState()
    store = _StoreView(state)
    account = store.sync_verified(_Verifier().verify("verified-clerk-token"))
    state.accounts[ISSUER, SUBJECT] = replace(account, role=role)
    monkeypatch.setattr(auth_runtime, "_build_account_store", lambda: store)
    user = CurrentUser(clerk_user_id=SUBJECT, username=account.storage_owner_key, role=role)
    if expected:
        assert require_admin(user) is user
    else:
        with pytest.raises(HTTPException) as denied:
            require_admin(user)
        assert denied.value.status_code == 403

    token = create_access_token(SUBJECT, user.username, role=role)
    response = TestClient(app).get(path, headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200, response.text
    if path == "/api/auth/me":
        assert response.json()["role"] == ("admin" if expected else "user")
    else:
        assert ("test" in {package["id"] for package in response.json()}) is expected


@pytest.mark.parametrize("identity", ["anonymous", "invalid", "missing", "timeout"])
def test_stripe_packages_stay_public_without_a_verified_account(monkeypatch, identity):
    class Store(_StoreView):
        def get(self, issuer: str, subject: str) -> Account | None:
            if identity == "timeout":
                raise DataApiStatementTimeoutError("statement timed out")
            return None

    monkeypatch.setattr(settings, "CLERK_ISSUER", ISSUER)
    monkeypatch.setattr(settings, "ADMIN_CLERK_USER_IDS", SUBJECT)
    monkeypatch.setattr(settings, "SECRET_KEY", "stable-secret-across-cold-starts")
    monkeypatch.setattr(auth_runtime, "_build_account_store", lambda: Store(_DurableAccountState()))
    client = TestClient(app)
    if identity != "anonymous":
        token = "not-a-token" if identity == "invalid" else create_access_token(SUBJECT, "acct_ada", role="admin")
        client.cookies.set(settings.AUTH_COOKIE_NAME, token)
    response = client.get("/api/stripe/packages")
    assert response.status_code == 200
    ids = {package["id"] for package in response.json()}
    assert "basic" in ids and "test" not in ids
