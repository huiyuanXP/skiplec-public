"""Tests for token service - TDD approach."""

from datetime import datetime
from decimal import Decimal
from uuid import uuid4

import pytest
from sqlmodel import Session, select

from app.billing.token_service import TokenService
from app.billing.usage_record import LedgerAccountMissing, UsageRecord
from app.core.db import engine
from app.core.db_models import TokenTransaction, UsageEvent
from tests.conftest import create_user, delete_user


def _record(clerk_id: str, purpose: str, amount: str, call_id: str | None = None) -> str:
    """Write one successful metered call the way the gateway does."""
    call_id = call_id or f"call_{uuid4().hex}"
    TokenService().record_usage(
        UsageRecord(
            call_id=call_id,
            clerk_user_id=clerk_id,
            purpose=purpose,
            plugin="",
            provider="pi",
            endpoint="test-provider",
            capability="chat",
            model="gpt-4o-mini",
            task_id=None,
            status="success",
            input_tokens=10,
            output_tokens=5,
            amount=Decimal(amount),
        ),
        ledger_key=f"gateway:{call_id}",
        action_type=purpose,
    )
    return call_id


class TestTokenServiceRecordUsage:
    def test_zero_amount_writes_the_usage_event_only(self):
        call_id = _record("nobody-free-call", "transcription", "0")

        with Session(engine) as session:
            event = session.get(UsageEvent, call_id)
            assert event is not None
            assert Decimal(str(event.amount)) == 0
            assert session.exec(
                select(TokenTransaction).where(TokenTransaction.idempotency_key == f"gateway:{call_id}")
            ).first() is None
            session.delete(event)
            session.commit()

    def test_charge_without_an_account_writes_nothing(self):
        call_id = f"call_{uuid4().hex}"

        with pytest.raises(LedgerAccountMissing):
            _record("nobody-charged-call", "chat", "1", call_id)

        with Session(engine) as session:
            assert session.get(UsageEvent, call_id) is None


class TestTokenServiceAdd:
    """Test suite for token addition functions."""

    @pytest.fixture
    def test_user_zero_balance(self):
        """Create a test user with zero token balance."""
        from app.core.db_models import AuthUser

        test_username = f"token_add_test_{int(datetime.now().timestamp())}"
        test_password = "testpassword123"

        create_user(test_username, test_password)

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.token_balance = 0
            session.add(user)
            session.commit()
            user_id = user.clerk_user_id

        yield {"username": test_username, "clerk_id": user_id}

        try:
            delete_user(test_username)
        except Exception:
            pass

    def test_add_tokens_success(self, test_user_zero_balance):
        """Test adding tokens to user account."""
        from app.billing.token_service import TokenService
        from app.core.db_models import AuthUser

        token_service = TokenService()
        user_id = test_user_zero_balance["clerk_id"]

        result = token_service.add_tokens(clerk_user_id=user_id, amount=1000, action_type="stripe_payment")

        assert result is True

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == user_id)).first()
            assert user.token_balance == 1000

    def test_add_tokens_with_stripe_payment(self, test_user_zero_balance):
        """Test adding tokens with Stripe payment ID."""
        from app.billing.token_service import TokenService
        from app.core.db_models import AuthUser, TokenTransaction

        token_service = TokenService()
        user_id = test_user_zero_balance["clerk_id"]

        result = token_service.add_tokens(clerk_user_id=user_id, amount=1000, stripe_payment_id="pi_test_123456", action_type="stripe_payment")

        assert result is True

        with Session(engine) as session:
            transaction = session.exec(
                select(TokenTransaction)
                .where(TokenTransaction.clerk_user_id == user_id)
                .where(TokenTransaction.transaction_type == "stripe_payment")
                .where(TokenTransaction.stripe_payment_id == "pi_test_123456")
            ).first()

            assert transaction is not None
            assert transaction.amount == 1000  # Positive for addition
            assert transaction.stripe_payment_id == "pi_test_123456"
            assert session.get(AuthUser, user_id).token_balance == 1000

    def test_add_tokens_creates_transaction(self, test_user_zero_balance):
        """Test that adding tokens creates a transaction record."""
        from app.billing.token_service import TokenService
        from app.core.db_models import TokenTransaction

        token_service = TokenService()
        user_id = test_user_zero_balance["clerk_id"]

        token_service.add_tokens(clerk_user_id=user_id, amount=500, action_type="stripe_payment")

        with Session(engine) as session:
            transaction = session.exec(
                select(TokenTransaction)
                .where(TokenTransaction.clerk_user_id == user_id)
                .where(TokenTransaction.amount == 500)
            ).first()

            assert transaction is not None
            assert transaction.transaction_type == "stripe_payment"


class TestTokenServiceBalance:

    @pytest.fixture
    def test_user_with_balance(self):
        """Create a test user with specific token balance."""
        from app.core.db_models import AuthUser

        test_username = f"balance_test_{int(datetime.now().timestamp())}"
        test_password = "testpassword123"

        create_user(test_username, test_password)

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.token_balance = 750
            session.add(user)
            session.commit()
            user_id = user.clerk_user_id

        yield {"username": test_username, "clerk_id": user_id}

        try:
            delete_user(test_username)
        except Exception:
            pass

    def test_get_balance(self, test_user_with_balance):
        """Test getting user token balance."""
        from app.billing.token_service import TokenService

        token_service = TokenService()
        user_id = test_user_with_balance["clerk_id"]

        balance = token_service.get_balance(user_id)

        assert balance == 750

    def test_get_balance_nonexistent_user(self):
        """Test getting balance for non-existent user."""
        from app.billing.token_service import TokenService

        token_service = TokenService()

        balance = token_service.get_balance("nonexistent-user-id")

        assert balance == 0


class TestTokenServiceHistory:

    @pytest.fixture
    def test_user_with_transactions(self):
        """Create a test user with multiple transaction records."""
        from app.billing.token_service import TokenService
        from app.core.db_models import AuthUser

        test_username = f"history_test_{uuid4().hex[:12]}"
        test_password = "testpassword123"

        create_user(test_username, test_password)

        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == test_username)).first()
            user.token_balance = 1000
            session.add(user)
            session.commit()
            user_id = user.clerk_user_id

        # Create multiple transactions
        token_service = TokenService()
        token_service.add_tokens(user_id, 1000)
        for purpose, amount in (("document", "50"), ("chat", "0.1"), ("translation", "1")):
            _record(user_id, purpose, amount)

        yield {"username": test_username, "clerk_id": user_id}

        try:
            with Session(engine) as session:
                for row in session.exec(
                    select(TokenTransaction).where(TokenTransaction.clerk_user_id == user_id)
                ).all():
                    session.delete(row)
                session.commit()
            delete_user(test_username)
        except Exception:
            pass

    def test_list_transactions_pages_newest_first(self, test_user_with_transactions):
        """A page reports the entries of that page and the total row count."""
        from app.billing.token_service import TokenService

        token_service = TokenService()
        user_id = test_user_with_transactions["clerk_id"]

        first = token_service.list_transactions(user_id, page=1, limit=2)
        rest = token_service.list_transactions(user_id, page=2, limit=2)

        assert first.total == 4
        assert len(first.entries) == 2
        assert first.has_more is True
        assert len(rest.entries) == 2
        assert rest.has_more is False
        assert {entry.id for entry in first.entries}.isdisjoint({entry.id for entry in rest.entries})
        assert all(entry.created_at.tzinfo is not None for entry in first.entries)

    def test_list_transactions_filters_credits_and_types(self, test_user_with_transactions):
        """Credits and transaction types narrow the same user's ledger."""
        from app.billing.token_service import TokenService, TransactionFilter

        token_service = TokenService()
        user_id = test_user_with_transactions["clerk_id"]

        credits = token_service.list_transactions(user_id, filters=TransactionFilter(kind="credit"))
        charges = token_service.list_transactions(user_id, filters=TransactionFilter(kind="charge"))
        documents = token_service.list_transactions(
            user_id,
            filters=TransactionFilter(kind="charge", transaction_type="document"),
        )

        assert [entry.transaction_type for entry in credits.entries] == ["stripe_payment"]
        assert all(entry.amount < 0 for entry in charges.entries)
        assert [entry.transaction_type for entry in documents.entries] == ["document"]
        assert charges.total + credits.total == 4


class TestUnknownUsageRecords:
    """Agent Providers report only the counts they know; missing stays distinct from zero."""

    @pytest.fixture
    def account(self, created_test_user):
        from app.core.db_models import AuthUser

        clerk_id = f"clerk_{created_test_user}"

        def clear() -> None:
            with Session(engine) as session:
                for model in (TokenTransaction, UsageEvent):
                    for row in session.exec(select(model).where(model.clerk_user_id == clerk_id)).all():
                        session.delete(row)
                session.commit()

        clear()
        with Session(engine) as session:
            user = session.get(AuthUser, clerk_id)
            user.token_balance = 100.0
            session.add(user)
            session.commit()
        yield clerk_id
        clear()

    def _write(
        self,
        clerk_id: str,
        *,
        input_tokens: int | None,
        output_tokens: int | None,
        cache_read_tokens: int | None = None,
        cache_write_tokens: int | None = None,
    ) -> str:
        call_id = f"call_{uuid4().hex}"
        known = [v for v in (input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) if v is not None]
        TokenService().record_usage(
            UsageRecord(
                call_id=call_id,
                clerk_user_id=clerk_id,
                purpose="chat",
                plugin="",
                provider="codex",
                endpoint="agent:codex",
                capability="chat",
                model="gpt-6",
                task_id=None,
                status="success",
                quantity=Decimal(sum(known)),
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cache_read_tokens=cache_read_tokens,
                cache_write_tokens=cache_write_tokens,
                amount=Decimal(0),
                estimated=False,
            ),
            ledger_key=f"gateway:{call_id}",
            action_type="chat",
        )
        return call_id

    def _balance(self, clerk_id: str) -> float:
        from app.core.db_models import AuthUser

        with Session(engine) as session:
            return float(session.get(AuthUser, clerk_id).token_balance)

    def test_unreported_counts_stay_null_without_a_ledger_row(self, account):
        call_id = self._write(account, input_tokens=None, output_tokens=None)

        with Session(engine) as session:
            event = session.get(UsageEvent, call_id)
            assert event.input_tokens is None
            assert event.output_tokens is None
            assert event.cache_read_tokens is None
            assert event.cache_write_tokens is None
            assert Decimal(str(event.amount)) == 0
            assert event.quantity == 0
            assert event.estimated is False
            assert session.exec(
                select(TokenTransaction).where(TokenTransaction.idempotency_key == f"gateway:{call_id}")
            ).first() is None
        assert self._balance(account) == 100.0

    def test_reported_zero_stays_zero(self, account):
        call_id = self._write(
            account,
            input_tokens=0,
            output_tokens=0,
            cache_read_tokens=0,
            cache_write_tokens=0,
        )

        with Session(engine) as session:
            event = session.get(UsageEvent, call_id)
            assert (
                event.input_tokens,
                event.output_tokens,
                event.cache_read_tokens,
                event.cache_write_tokens,
            ) == (0, 0, 0, 0)
            assert Decimal(str(event.amount)) == 0
        assert self._balance(account) == 100.0

    def test_partial_report_keeps_known_fields(self, account):
        call_id = self._write(account, input_tokens=10, output_tokens=None, cache_read_tokens=2)

        with Session(engine) as session:
            event = session.get(UsageEvent, call_id)
            assert (event.input_tokens, event.output_tokens) == (10, None)
            assert (event.cache_read_tokens, event.cache_write_tokens) == (2, None)
            assert event.quantity == 12
            assert Decimal(str(event.amount)) == 0
        assert self._balance(account) == 100.0

    def test_usage_record_prompt_total_counts_only_known_fields(self):
        partial = UsageRecord(
            call_id="call_partial",
            clerk_user_id="clerk_partial",
            purpose="chat",
            plugin="",
            provider="codex",
            endpoint="agent:codex",
            capability="chat",
            model="gpt-6",
            task_id=None,
            status="success",
            input_tokens=10,
            cache_read_tokens=2,
        )
        unknown = UsageRecord(
            call_id="call_unknown",
            clerk_user_id="clerk_unknown",
            purpose="chat",
            plugin="",
            provider="codex",
            endpoint="agent:codex",
            capability="chat",
            model="gpt-6",
            task_id=None,
            status="success",
        )

        assert partial.prompt_tokens == 12
        assert unknown.prompt_tokens is None
