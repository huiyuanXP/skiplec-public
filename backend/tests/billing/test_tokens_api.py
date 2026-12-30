"""Tests for tokens API endpoints - TDD approach."""

import secrets
from datetime import datetime
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.auth.service import create_access_token
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser
from app.main import app
from tests.conftest import create_user, delete_user

client = TestClient(app)
ADMIN_KEY_ONE = "R9xM2vK7pQ4sD8nL5wB1hF6jT3cY0uA7eG9i"
ADMIN_KEY_TWO = "Z4kN8qP2vT7mC1xR6dW9sF3hJ5yL0bA8uE2g"


class TestTokenAdminAuthentication:
    """Security contract shared by every legacy token-admin endpoint."""

    def test_admin_routes_fail_closed_when_key_is_not_configured(self, monkeypatch):
        monkeypatch.delenv("ADMIN_API_KEY", raising=False)
        monkeypatch.setattr(settings, "ADMIN_API_KEY", None)

        response = client.post(
            "/api/tokens/admin/fail-stuck-tasks",
            headers={"X-Admin-Key": "unconfigured-request-key"},
            json={"task_ids": []},
        )

        assert response.status_code == 503
        assert response.json() == {"detail": "Admin API is not configured"}

    def test_explicit_admin_env_is_read_and_rotated_after_module_import(
        self,
        monkeypatch,
    ):
        monkeypatch.delenv("ADMIN_API_KEY", raising=False)
        monkeypatch.setattr(settings, "ADMIN_API_KEY", None)
        monkeypatch.setenv("ADMIN_API_KEY", ADMIN_KEY_ONE)

        first = client.post(
            "/api/tokens/admin/fail-stuck-tasks",
            headers={"X-Admin-Key": ADMIN_KEY_ONE},
            json={"task_ids": []},
        )

        monkeypatch.setenv("ADMIN_API_KEY", ADMIN_KEY_TWO)
        stale = client.post(
            "/api/tokens/admin/fail-stuck-tasks",
            headers={"X-Admin-Key": ADMIN_KEY_ONE},
            json={"task_ids": []},
        )
        rotated = client.post(
            "/api/tokens/admin/fail-stuck-tasks",
            headers={"X-Admin-Key": ADMIN_KEY_TWO},
            json={"task_ids": []},
        )

        assert first.status_code == 200
        assert stale.status_code == 403
        assert rotated.status_code == 200

    def test_admin_key_rejects_missing_and_wrong_values_without_disclosure(
        self,
        monkeypatch,
    ):
        monkeypatch.setenv("ADMIN_API_KEY", ADMIN_KEY_ONE)

        missing = client.post(
            "/api/tokens/admin/fail-stuck-tasks",
            json={"task_ids": []},
        )
        with patch(
            "app.billing.token_routes.secrets.compare_digest",
            wraps=secrets.compare_digest,
        ) as secure_compare:
            wrong = client.post(
                "/api/tokens/admin/fail-stuck-tasks",
                headers={"X-Admin-Key": ADMIN_KEY_TWO},
                json={"task_ids": []},
            )

        assert missing.status_code == 403
        assert wrong.status_code == 403
        secure_compare.assert_called_once_with(ADMIN_KEY_TWO, ADMIN_KEY_ONE)
        assert ADMIN_KEY_ONE not in missing.text
        assert ADMIN_KEY_ONE not in wrong.text
        assert ADMIN_KEY_TWO not in wrong.text

    @pytest.mark.parametrize(
        "weak_admin_key",
        [
            "short-admin-key",
            "placeholder-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
            "A" * 64,
        ],
    )
    def test_admin_route_fails_closed_for_weak_explicit_key(
        self,
        monkeypatch,
        weak_admin_key,
    ):
        monkeypatch.setenv("ADMIN_API_KEY", weak_admin_key)

        response = client.post(
            "/api/tokens/admin/fail-stuck-tasks",
            headers={"X-Admin-Key": weak_admin_key},
            json={"task_ids": []},
        )

        assert response.status_code == 503
        assert response.json() == {"detail": "Admin API is not configured"}
        assert weak_admin_key not in response.text

    @pytest.mark.parametrize(
        ("method", "path", "payload"),
        [
            ("POST", "/api/tokens/admin/set-balance", {"username": "missing", "balance": 0}),
            ("POST", "/api/tokens/admin/delete-user", {"username": "missing"}),
            ("GET", "/api/tokens/admin/celery-status", None),
            ("POST", "/api/tokens/admin/set-role", {"username": "missing", "role": "user"}),
        ],
    )
    def test_every_admin_route_fails_closed_when_key_is_not_configured(
        self,
        monkeypatch,
        method,
        path,
        payload,
    ):
        monkeypatch.delenv("ADMIN_API_KEY", raising=False)
        monkeypatch.setattr(settings, "ADMIN_API_KEY", None)

        response = client.request(
            method,
            path,
            headers={"X-Admin-Key": "unconfigured-request-key"},
            json=payload,
        )

        assert response.status_code == 503
        assert response.json() == {"detail": "Admin API is not configured"}


class TestTokenBalanceEndpoint:
    """Test suite for GET /api/tokens/balance endpoint."""

    @pytest.fixture
    def test_user_with_tokens(self):
        """Create a test user with token balance."""
        test_username = f"token_api_test_{int(datetime.now().timestamp())}"
        test_password = "testpassword123"

        # Create user
        create_user(test_username, test_password)

        # Set token balance
        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.token_balance = 500
            session.add(user)
            session.commit()
            user_id = user.clerk_user_id

        # Create access token
        token = create_access_token(clerk_user_id=f"clerk_{test_username}", username=test_username)

        yield {
            "username": test_username,
            "user_id": user_id,
            "token": token,
            "balance": 500,
        }

        # Cleanup
        try:
            delete_user(test_username)
        except Exception:
            pass

    def test_get_balance_success(self, test_user_with_tokens):
        """Test getting token balance with valid authentication."""
        response = client.get(
            "/api/tokens/balance",
            headers={"Authorization": f"Bearer {test_user_with_tokens['token']}"},
        )

        assert response.status_code == 200
        data = response.json()
        assert "balance" in data
        assert data["balance"] == test_user_with_tokens["balance"]

    def test_get_balance_with_cookie(self, test_user_with_tokens):
        """Test getting token balance with cookie authentication."""
        from app.core.config import settings
        response = client.get(
            "/api/tokens/balance",
            cookies={settings.AUTH_COOKIE_NAME: test_user_with_tokens["token"]},
        )

        assert response.status_code == 200
        data = response.json()
        assert data["balance"] == test_user_with_tokens["balance"]

    def test_get_balance_unauthorized(self):
        """Test getting token balance without authentication."""
        response = client.get("/api/tokens/balance")

        assert response.status_code == 401

    def test_get_balance_invalid_token(self):
        """Test getting token balance with invalid token."""
        response = client.get(
            "/api/tokens/balance",
            headers={"Authorization": "Bearer invalid_token_here"},
        )

        assert response.status_code == 401

    def test_get_balance_returns_float(self, test_user_with_tokens):
        """Test that balance is returned as a float."""
        response = client.get(
            "/api/tokens/balance",
            headers={"Authorization": f"Bearer {test_user_with_tokens['token']}"},
        )

        assert response.status_code == 200
        data = response.json()
        assert isinstance(data["balance"], (int, float))


class TestTokenBalanceResponseFormat:

    @pytest.fixture
    def test_user_zero_balance(self):
        """Create a test user with zero token balance."""
        test_username = f"token_zero_test_{int(datetime.now().timestamp())}"
        test_password = "testpassword123"

        create_user(test_username, test_password)

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.token_balance = 0
            session.add(user)
            session.commit()

        token = create_access_token(clerk_user_id=f"clerk_{test_username}", username=test_username)

        yield {
            "username": test_username,
            "token": token,
        }

        try:
            delete_user(test_username)
        except Exception:
            pass

    def test_zero_balance_response(self, test_user_zero_balance):
        """Test that zero balance is returned correctly."""
        response = client.get(
            "/api/tokens/balance",
            headers={"Authorization": f"Bearer {test_user_zero_balance['token']}"},
        )

        assert response.status_code == 200
        data = response.json()
        assert data["balance"] == 0

    def test_response_content_type(self, test_user_zero_balance):
        """Test that response has correct content type."""
        response = client.get(
            "/api/tokens/balance",
            headers={"Authorization": f"Bearer {test_user_zero_balance['token']}"},
        )

        assert response.headers["content-type"] == "application/json"
