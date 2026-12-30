"""Tests for GET /api/tokens/transactions and GET /api/tokens/usage-summary."""

from datetime import datetime, timedelta, timezone
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.auth.dependencies import get_current_user_id
from app.auth.service import create_access_token
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, TokenTransaction, UsageEvent
from app.main import app
from tests.conftest import create_user, delete_user

client = TestClient(app)


def _create_account(suffix: str, balance: float = 1000) -> dict[str, str]:
    """Create an account with a Clerk id and a signed access token."""
    username = f"token_history_{suffix}_{uuid4().hex[:12]}"
    create_user(username, "testpassword123")
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.username == username)).first()
        user.token_balance = balance
        session.add(user)
        session.commit()
        clerk_id = user.clerk_user_id
    token = create_access_token(clerk_user_id=clerk_id, username=username)
    return {
        "username": username,
        "clerk_id": clerk_id,
        "headers": {"Authorization": f"Bearer {token}"},
    }


def _delete_account(account: dict[str, str]) -> None:
    """Drop the account's ledger and usage rows before the account itself."""
    with Session(engine) as session:
        for model in (TokenTransaction, UsageEvent):
            for row in session.exec(select(model).where(model.clerk_user_id == account["clerk_id"])).all():
                session.delete(row)
        session.commit()
    delete_user(account["username"])


def _add_transactions(
    clerk_id: str,
    rows: list[tuple[str, float, str | None, int | None, int | None, timedelta]],
) -> None:
    """Append ledger rows described as (type, amount, model, prompt, completion, age)."""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with Session(engine) as session:
        for transaction_type, amount, model, prompt, completion, age in rows:
            session.add(
                TokenTransaction(
                    clerk_user_id=clerk_id,
                    amount=amount,
                    transaction_type=transaction_type,
                    description=f"{transaction_type} row",
                    model=model,
                    prompt_tokens=prompt,
                    completion_tokens=completion,
                    created_at=now - age,
                )
            )
        session.commit()


def _add_usage(
    clerk_id: str,
    rows: list[tuple[str, str, str, str, float, int, timedelta]],
) -> None:
    """Append usage events as (purpose, plugin, provider, model, cost, tokens, age)."""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with Session(engine) as session:
        for purpose, plugin, provider, model, cost, tokens, age in rows:
            session.add(
                UsageEvent(
                    call_id=f"call_{uuid4().hex}",
                    clerk_user_id=clerk_id,
                    purpose=purpose,
                    plugin=plugin,
                    provider=provider,
                    capability="stt" if purpose == "transcription" else "chat",
                    model=model,
                    unit="tokens",
                    quantity=tokens,
                    input_tokens=tokens,
                    amount=cost,
                    status="success",
                    created_at=now - age,
                )
            )
        session.commit()


def _add_token_event(
    clerk_id: str,
    *,
    purpose: str,
    model: str = "agent-model",
    input_tokens: int | None,
    output_tokens: int | None,
    cache_read_tokens: int | None = None,
    cache_write_tokens: int | None = None,
    age: timedelta = timedelta(minutes=1),
) -> None:
    """Append one agent-style event with explicit, possibly unknown, token counts."""
    known = [v for v in (input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) if v is not None]
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with Session(engine) as session:
        session.add(
            UsageEvent(
                call_id=f"call_{uuid4().hex}",
                clerk_user_id=clerk_id,
                purpose=purpose,
                plugin="",
                provider="codex",
                endpoint="agent:codex",
                capability="chat",
                model=model,
                unit="tokens",
                quantity=sum(known),
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cache_read_tokens=cache_read_tokens,
                cache_write_tokens=cache_write_tokens,
                amount=0,
                status="success",
                estimated=False,
                created_at=now - age,
            )
        )
        session.commit()


@pytest.fixture
def mine():
    account = _create_account("mine")
    _add_transactions(
        account["clerk_id"],
        [
            ("stripe_payment", 1200.0, None, None, None, timedelta(seconds=10)),
            ("note_generation", -30.0, "gpt-6-luna", 50000, 10000, timedelta(minutes=1)),
            ("note_generation", -20.0, "gpt-6.1-sol", 20000, 5000, timedelta(minutes=2)),
            ("chat", -0.1, "gpt-4o-mini", None, None, timedelta(minutes=3)),
            ("cheatsheet_generation", -12.5, "gpt-6.1-sol", 9000, 3000, timedelta(minutes=4)),
        ],
    )
    _add_usage(
        account["clerk_id"],
        [
            ("note_generation", "", "pi", "gpt-6-luna", 30.0, 60000, timedelta(minutes=1)),
            ("note_generation", "", "pi", "gpt-6.1-sol", 20.0, 25000, timedelta(minutes=2)),
            ("chat", "", "", "gpt-4o-mini", 0.1, 0, timedelta(minutes=3)),
            ("cheatsheet_generation", "cheatsheet", "pi", "gpt-6.1-sol", 12.5, 12000, timedelta(minutes=4)),
            ("transcription", "", "pi", "whisper-large-v3", 0.0, 0, timedelta(minutes=5)),
        ],
    )
    yield account
    try:
        _delete_account(account)
    except Exception:
        pass


@pytest.fixture
def other():
    account = _create_account("other")
    _add_transactions(
        account["clerk_id"],
        [("note_generation", -99.0, "other-model", 90000, 1000, timedelta(minutes=5))],
    )
    _add_usage(
        account["clerk_id"],
        [("vibe_study", "vibe-study", "pi", "other-model", 99.0, 91000, timedelta(minutes=5))],
    )
    yield account
    try:
        _delete_account(account)
    except Exception:
        pass


class TestTransactionListing:
    def test_requires_authentication(self):
        assert client.get("/api/tokens/transactions").status_code == 401
        assert client.get("/api/tokens/usage-summary").status_code == 401

    def test_returns_only_the_callers_rows(self, mine, other):
        response = client.get("/api/tokens/transactions?limit=100", headers=mine["headers"])

        assert response.status_code == 200
        body = response.json()
        assert body["total"] == 5
        assert body["page"] == 1
        assert body["limit"] == 100
        assert body["has_more"] is False
        assert {item["transaction_type"] for item in body["items"]} == {
            "stripe_payment",
            "note_generation",
            "chat",
            "cheatsheet_generation",
        }
        assert all(item["model"] != "other-model" for item in body["items"])

    def test_carries_time_kind_model_and_token_counts(self, mine):
        response = client.get(
            "/api/tokens/transactions?transaction_type=note_generation",
            headers=mine["headers"],
        )

        items = response.json()["items"]
        assert [item["kind"] for item in items] == ["charge", "charge"]
        assert items[0]["model"] == "gpt-6-luna"
        assert items[0]["total_tokens"] == 60000
        assert items[0]["amount"] == -30.0
        assert items[0]["created_at"].endswith("+00:00")

    def test_pages_without_repeating_rows(self, mine):
        first = client.get("/api/tokens/transactions?page=1&limit=2", headers=mine["headers"]).json()
        second = client.get("/api/tokens/transactions?page=2&limit=2", headers=mine["headers"]).json()
        third = client.get("/api/tokens/transactions?page=3&limit=2", headers=mine["headers"]).json()

        assert first["total"] == second["total"] == third["total"] == 5
        assert [len(page["items"]) for page in (first, second, third)] == [2, 2, 1]
        assert [page["has_more"] for page in (first, second, third)] == [True, True, False]
        seen = [item["id"] for page in (first, second) for item in page["items"]]
        assert len(set(seen)) == 4

    def test_page_past_the_end_is_empty(self, mine):
        body = client.get("/api/tokens/transactions?page=99&limit=2", headers=mine["headers"]).json()

        assert body["items"] == []
        assert body["total"] == 5
        assert body["has_more"] is False

    def test_filters_kind_type_and_model(self, mine):
        credits = client.get("/api/tokens/transactions?kind=credit", headers=mine["headers"]).json()
        charges = client.get("/api/tokens/transactions?kind=charge", headers=mine["headers"]).json()
        by_model = client.get("/api/tokens/transactions?model=gpt-6.1-sol", headers=mine["headers"]).json()

        assert [item["transaction_type"] for item in credits["items"]] == ["stripe_payment"]
        assert all(item["kind"] == "charge" for item in charges["items"])
        assert [item["transaction_type"] for item in by_model["items"]] == [
            "note_generation",
            "cheatsheet_generation",
        ]

    def test_purchase_history_filter_is_a_purchase_row(self, mine):
        response = client.get(
            "/api/tokens/transactions?transaction_type=stripe_payment&kind=credit&limit=5",
            headers=mine["headers"],
        )

        items = response.json()["items"]
        assert len(items) == 1
        assert items[0]["amount"] == 1200.0
        assert items[0]["kind"] == "credit"

    def test_descriptions_are_exposed_only_for_top_ups(self):
        account = _create_account("descriptions")
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        with Session(engine) as session:
            session.add(
                TokenTransaction(
                    clerk_user_id=account["clerk_id"],
                    amount=-5.0,
                    transaction_type="admin_adjustment",
                    description="[ops] manual deduction",
                    created_at=now - timedelta(minutes=1),
                )
            )
            session.add(
                TokenTransaction(
                    clerk_user_id=account["clerk_id"],
                    amount=-30.0,
                    transaction_type="note_generation",
                    description="gpt-6-luna 60,000 tokens",
                    created_at=now - timedelta(minutes=2),
                )
            )
            session.add(
                TokenTransaction(
                    clerk_user_id=account["clerk_id"],
                    amount=1200.0,
                    transaction_type="stripe_payment",
                    description="Standard Pack (1,200 tokens)",
                    created_at=now - timedelta(minutes=3),
                )
            )
            session.commit()
        try:
            items = client.get("/api/tokens/transactions", headers=account["headers"]).json()["items"]
        finally:
            _delete_account(account)

        by_type = {item["transaction_type"]: item for item in items}
        assert by_type["admin_adjustment"]["description"] is None
        assert by_type["note_generation"]["description"] is None
        assert by_type["stripe_payment"]["description"] == "Standard Pack (1,200 tokens)"

    def test_empty_ledger_returns_an_empty_page(self):
        account = _create_account("empty")
        try:
            body = client.get("/api/tokens/transactions", headers=account["headers"]).json()
        finally:
            _delete_account(account)

        assert body == {"items": [], "page": 1, "limit": 20, "total": 0, "has_more": False}

    def test_empty_model_filter_selects_rows_without_a_model(self):
        account = _create_account("unattributed")
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        with Session(engine) as session:
            session.add(
                TokenTransaction(
                    clerk_user_id=account["clerk_id"],
                    amount=5.0,
                    transaction_type="signup",
                    model=None,
                    created_at=now,
                )
            )
            session.add(
                TokenTransaction(
                    clerk_user_id=account["clerk_id"],
                    amount=-20.0,
                    transaction_type="note_generation",
                    model="gpt-6-luna",
                    created_at=now - timedelta(minutes=1),
                )
            )
            session.add(
                TokenTransaction(
                    clerk_user_id=account["clerk_id"],
                    amount=-0.1,
                    transaction_type="chat",
                    model=None,
                    created_at=now - timedelta(minutes=2),
                )
            )
            session.commit()
        try:
            body = client.get(
                "/api/tokens/transactions?kind=charge&model=", headers=account["headers"]
            ).json()
        finally:
            _delete_account(account)

        assert [item["transaction_type"] for item in body["items"]] == ["chat"]
        assert body["items"][0]["model"] is None

    @pytest.mark.parametrize(
        "query",
        [
            "page=0",
            "page=100001",
            "limit=0",
            "limit=101",
            "kind=refund",
            "transaction_type=",
            "days=0",
        ],
    )
    def test_rejects_invalid_parameters(self, mine, query):
        path = "/api/tokens/usage-summary" if query.startswith("days") else "/api/tokens/transactions"

        assert client.get(f"{path}?{query}", headers=mine["headers"]).status_code == 422


class TestUsageSummary:
    def test_groups_usage_by_day_model_purpose_plugin_provider_and_capability(self, mine):
        response = client.get("/api/tokens/usage-summary?days=30", headers=mine["headers"])

        assert response.status_code == 200
        body = response.json()
        assert body["days"] == 30
        assert body["total_cost"] == 62.6
        assert body["total_tokens"] == 97000
        assert body["total_count"] == 5
        assert len(body["by_day"]) == 30
        assert round(sum(bucket["cost"] for bucket in body["by_day"]), 2) == 62.6
        assert sum(bucket["count"] for bucket in body["by_day"]) == 5
        assert body["by_day"][-1]["key"] == datetime.now(timezone.utc).date().isoformat()

        def costs(dimension):
            return {bucket["key"]: round(bucket["cost"], 6) for bucket in body[dimension]}

        assert costs("by_model") == {
            "gpt-6.1-sol": 32.5,
            "gpt-6-luna": 30.0,
            "gpt-4o-mini": 0.1,
            "whisper-large-v3": 0.0,
        }
        assert costs("by_purpose") == {
            "note_generation": 50.0,
            "cheatsheet_generation": 12.5,
            "chat": 0.1,
            "transcription": 0.0,
        }
        assert costs("by_plugin") == {"": 50.1, "cheatsheet": 12.5}
        assert costs("by_provider") == {"pi": 62.5, "": 0.1}
        assert costs("by_capability") == {"chat": 62.6, "stt": 0.0}
        assert [bucket["key"] for bucket in body["by_purpose"]][0] == "note_generation"

    def test_summary_excludes_other_users(self, mine, other):
        body = client.get("/api/tokens/usage-summary?days=30", headers=mine["headers"]).json()

        assert "other-model" not in {bucket["key"] for bucket in body["by_model"]}
        assert "vibe_study" not in {bucket["key"] for bucket in body["by_purpose"]}
        assert "vibe-study" not in {bucket["key"] for bucket in body["by_plugin"]}
        assert body["total_cost"] == 62.6

    def test_ledger_rows_without_a_metered_call_are_outside_usage(self):
        account = _create_account("adjustment")
        _add_transactions(
            account["clerk_id"],
            [
                ("stripe_payment", 100.0, None, None, None, timedelta(minutes=1)),
                ("admin_adjustment", -50.0, None, None, None, timedelta(minutes=2)),
            ],
        )
        try:
            summary = client.get("/api/tokens/usage-summary?days=30", headers=account["headers"]).json()
        finally:
            _delete_account(account)

        assert summary["total_cost"] == 0
        assert summary["total_count"] == 0
        assert summary["by_purpose"] == []

    def test_window_excludes_usage_older_than_requested(self):
        account = _create_account("window")
        _add_usage(
            account["clerk_id"],
            [
                ("note_generation", "", "pi", "gpt-6-luna", 10.0, 1500, timedelta(minutes=1)),
                ("note_generation", "", "pi", "gpt-6-luna", 40.0, 4500, timedelta(days=10)),
            ],
        )
        try:
            today = client.get("/api/tokens/usage-summary?days=1", headers=account["headers"]).json()
            month = client.get("/api/tokens/usage-summary?days=30", headers=account["headers"]).json()
        finally:
            _delete_account(account)

        assert today["total_cost"] == 10.0
        assert today["total_count"] == 1
        assert month["total_cost"] == 50.0
        assert month["total_count"] == 2

    def test_empty_usage_returns_zeroed_buckets(self):
        account = _create_account("summary_empty")
        try:
            body = client.get("/api/tokens/usage-summary?days=3", headers=account["headers"]).json()
        finally:
            _delete_account(account)

        assert body["total_cost"] == 0
        assert body["total_count"] == 0
        for dimension in ("by_model", "by_purpose", "by_plugin", "by_provider", "by_capability"):
            assert body[dimension] == []
        assert len(body["by_day"]) == 3
        assert all(bucket["cost"] == 0 for bucket in body["by_day"])

    def test_unreported_tokens_keep_buckets_and_total_null(self):
        account = _create_account("unknown_tokens")
        _add_token_event(account["clerk_id"], purpose="chat", input_tokens=None, output_tokens=None)
        try:
            body = client.get("/api/tokens/usage-summary?days=3", headers=account["headers"]).json()
        finally:
            _delete_account(account)

        assert body["total_cost"] == 0
        assert body["total_count"] == 1
        assert body["total_tokens"] is None
        assert body["by_model"] == [{"key": "agent-model", "cost": 0.0, "tokens": None, "count": 1}]
        assert body["by_day"][-1]["tokens"] is None
        assert all(bucket["tokens"] == 0 for bucket in body["by_day"][:-1])

    def test_summary_sums_reported_counts_and_keeps_zero_buckets(self):
        account = _create_account("mixed_tokens")
        _add_token_event(account["clerk_id"], purpose="chat", input_tokens=None, output_tokens=None)
        _add_token_event(
            account["clerk_id"],
            purpose="transcription",
            input_tokens=0,
            output_tokens=0,
            cache_read_tokens=0,
            cache_write_tokens=0,
        )
        _add_token_event(
            account["clerk_id"],
            purpose="vibe_study",
            input_tokens=10,
            output_tokens=None,
            cache_read_tokens=2,
        )
        try:
            body = client.get("/api/tokens/usage-summary?days=3", headers=account["headers"]).json()
        finally:
            _delete_account(account)

        assert body["total_tokens"] == 12
        assert body["total_count"] == 3
        assert body["by_day"][-1]["tokens"] == 12
        assert body["by_model"] == [{"key": "agent-model", "cost": 0.0, "tokens": 12, "count": 3}]
        by_purpose = {bucket["key"]: bucket["tokens"] for bucket in body["by_purpose"]}
        assert by_purpose == {"chat": None, "transcription": 0, "vibe_study": 12}


class TestDataApiBackend:
    """The same endpoints read Aurora through the Data API ledger in that runtime."""

    @pytest.fixture
    def data_api_client(self, mine):
        app.dependency_overrides[get_current_user_id] = lambda: mine["clerk_id"]
        with patch.object(settings, "PERSISTENCE_BACKEND", "data_api"):
            yield client
        app.dependency_overrides.clear()

    def test_lists_transactions_from_the_data_api_ledger(self, data_api_client, mine):
        from app.persistence.token_ledger import TokenTransactionRecord

        record = TokenTransactionRecord(
            id="tx-data-api",
            amount=-4.0,
            transaction_type="chat",
            description="chat round",
            created_at=datetime(2026, 12, 1, 9, 0),
            model="gpt-4o-mini",
            prompt_tokens=100,
            completion_tokens=50,
        )
        with patch("app.persistence.token_ledger.list_transactions", return_value=([record], 1)) as listing:
            response = data_api_client.get(
                "/api/tokens/transactions?page=2&limit=5&kind=charge&model=gpt-4o-mini",
                headers=mine["headers"],
            )

        assert response.status_code == 200
        assert response.json() == {
            "items": [
                {
                    "id": "tx-data-api",
                    "created_at": "2026-12-01T09:00:00+00:00",
                    "amount": -4.0,
                    "kind": "charge",
                    "transaction_type": "chat",
                    "model": "gpt-4o-mini",
                    "total_tokens": 150,
                    "description": None,
                }
            ],
            "page": 2,
            "limit": 5,
            "total": 1,
            "has_more": False,
        }
        listing.assert_called_once_with(
            issuer=settings.CLERK_ISSUER,
            subject=mine["clerk_id"],
            limit=5,
            offset=5,
            kind="charge",
            transaction_type=None,
            model="gpt-4o-mini",
        )

    def test_summarizes_usage_from_the_data_api_usage_table(self, data_api_client, mine):
        from app.persistence.token_ledger import UsageAggregateRecord

        keys = {
            "day": datetime.now(timezone.utc).date().isoformat(),
            "model": "gpt-6-luna",
            "purpose": "chat",
            "plugin": "",
            "provider": "pi",
            "capability": "chat",
        }

        def aggregate(*, dimension, **kwargs):
            assert kwargs["subject"] == mine["clerk_id"]
            return [UsageAggregateRecord(key=keys[dimension], cost=2.5, tokens=250, count=2)]

        with patch("app.persistence.token_ledger.aggregate_usage", side_effect=aggregate):
            response = data_api_client.get("/api/tokens/usage-summary?days=2", headers=mine["headers"])

        assert response.status_code == 200
        body = response.json()
        assert body["total_cost"] == 2.5
        assert body["total_tokens"] == 250
        assert body["by_model"] == [{"key": "gpt-6-luna", "cost": 2.5, "tokens": 250, "count": 2}]
        assert body["by_day"][-1]["cost"] == 2.5
        for dimension in ("purpose", "plugin", "provider", "capability"):
            assert body[f"by_{dimension}"] == [{"key": keys[dimension], "cost": 2.5, "tokens": 250, "count": 2}]

    def test_summarizes_unknown_usage_as_null_from_the_data_api_usage_table(self, data_api_client, mine):
        from app.persistence.token_ledger import UsageAggregateRecord

        keys = {
            "day": datetime.now(timezone.utc).date().isoformat(),
            "model": "agent-model",
            "purpose": "chat",
            "plugin": "",
            "provider": "codex",
            "capability": "chat",
        }

        def aggregate(*, dimension, **kwargs):
            return [UsageAggregateRecord(key=keys[dimension], cost=0.0, tokens=None, count=1)]

        with patch("app.persistence.token_ledger.aggregate_usage", side_effect=aggregate):
            response = data_api_client.get("/api/tokens/usage-summary?days=2", headers=mine["headers"])

        assert response.status_code == 200
        body = response.json()
        assert body["total_cost"] == 0
        assert body["total_tokens"] is None
        assert body["by_model"] == [{"key": "agent-model", "cost": 0.0, "tokens": None, "count": 1}]
        assert body["by_day"][-1]["tokens"] is None
        assert body["by_day"][0]["tokens"] == 0
        for dimension in ("purpose", "plugin", "provider", "capability"):
            assert body[f"by_{dimension}"] == [
                {"key": keys[dimension], "cost": 0.0, "tokens": None, "count": 1}
            ]

    def test_reports_unavailable_ledger_as_503(self, data_api_client, mine):
        from app.persistence.token_ledger import TokenLedgerError

        with patch(
            "app.persistence.token_ledger.list_transactions",
            side_effect=TokenLedgerError("boom"),
        ):
            response = data_api_client.get("/api/tokens/transactions", headers=mine["headers"])

        assert response.status_code == 503
