"""Tests for the request-entry balance gate: check_negative_balance."""

from datetime import datetime

import pytest
from fastapi import HTTPException
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser
from app.document_parsing.helpers import check_negative_balance
from tests.conftest import create_user, delete_user


class TestCheckNegativeBalance:
    """Test suite for check_negative_balance gating function."""

    @pytest.fixture(autouse=True)
    def hosted_edition(self, monkeypatch):
        monkeypatch.setattr(settings, "APP_MODE", "clerk", raising=False)

    @pytest.fixture
    def test_user(self):
        """Create a test user with 0 token balance."""
        username = f"gate_test_{int(datetime.now().timestamp())}"
        clerk_id = create_user(username, "TestPassword123!")

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_id)).first()
            user.token_balance = 0
            session.add(user)
            session.commit()

        yield clerk_id

        try:
            delete_user(clerk_id)
        except Exception:
            pass

    def test_allows_zero_balance(self, test_user):
        """Zero balance should be allowed (no exception)."""
        check_negative_balance(test_user)  # should not raise

    def test_allows_positive_balance(self, test_user):
        """Positive balance should be allowed."""
        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == test_user)).first()
            user.token_balance = 50
            session.add(user)
            session.commit()

        check_negative_balance(test_user)  # should not raise

    def test_blocks_negative_balance(self, test_user):
        """Negative balance should raise HTTPException 402."""
        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == test_user)).first()
            user.token_balance = -10
            session.add(user)
            session.commit()

        with pytest.raises(HTTPException) as exc_info:
            check_negative_balance(test_user)

        assert exc_info.value.status_code == 402
        assert exc_info.value.detail["code"] == "NEGATIVE_BALANCE"
        assert exc_info.value.detail["details"]["current"] == -10

        settings.APP_MODE = "local"
        check_negative_balance(test_user)  # the self-hosted edition is never billed

    def test_unknown_user_raises_401(self):
        """Non-existent user should raise HTTPException 401."""
        with pytest.raises(HTTPException) as exc_info:
            check_negative_balance("clerk_nonexistent_user_xyz")

        assert exc_info.value.status_code == 401
