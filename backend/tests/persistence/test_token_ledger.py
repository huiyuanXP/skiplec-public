"""Behavioral tests for the Data API usage, reservation, credit and listing paths."""

import json
from contextlib import contextmanager
from datetime import datetime
from decimal import Decimal

import pytest

from app.billing.usage_record import LedgerAccountMissing, Reservation, UsageRecord
from app.persistence import token_ledger


class _FakeTransaction:
    def __init__(self, database):
        self.database = database

    def query(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        if "SELECT balance" in sql:
            return [] if self.database.account_missing else [{"balance": self.database.balance}]
        if "SELECT tt.grant_key" in sql:
            return self.database.expired_reservations
        if "SELECT status, amount" in sql:
            return [self.database.event] if self.database.event else []
        if "SELECT tt.id, tt.amount" in sql and "FOR UPDATE" in sql:
            return [{"id": "grant-row-id", "amount": self.database.grant_amount}] if self.database.grant_exists else []
        if "UPDATE users" in sql:
            sign = 1 if "balance + :amount" in sql else -1
            self.database.balance += sign * parameters["amount"]
            return [{"balance": self.database.balance}]
        if "SELECT id" in sql and "FROM token_transactions" in sql:
            return [{"id": "existing-tx-id"}] if self.database.transaction_exists else []
        if "AS bucket" in sql:
            return [
                {
                    "bucket": "2026-08-20",
                    "cost": Decimal("5"),
                    "tokens": self.database.aggregate_tokens,
                    "total": 2,
                }
            ]
        if "COUNT(*)" in sql:
            return [{"total": 3}]
        if "SELECT" in sql and "FROM token_transactions tt" in sql:
            return [
                {
                    "id": "tx-1",
                    "amount": -5.0,
                    "transaction_type": "chat",
                    "grant_key": None,
                    "provider_reference": None,
                    "metadata": '{"description": "chat round"}',
                    "created_at": "2026-08-20T00:00:00+00:00",
                }
            ]
        return []

    def execute(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        return 1


class _FakeDatabase:
    def __init__(
        self,
        balance,
        account_missing=False,
        transaction_exists=False,
        grant_exists=False,
        grant_amount=Decimal("0"),
        event=None,
        aggregate_tokens: int | None = 120,
    ):
        self.balance = Decimal(str(balance))
        self.account_missing = account_missing
        self.transaction_exists = transaction_exists
        self.grant_exists = grant_exists
        self.grant_amount = Decimal(str(grant_amount))
        self.event = event
        self.aggregate_tokens = aggregate_tokens
        self.expired_reservations: list[dict[str, object]] = []
        self.calls = []

    @contextmanager
    def transaction(self):
        yield _FakeTransaction(self)

    def statements(self, prefix):
        return [call for call in self.calls if call[0].startswith(prefix)]


def _record(amount, *, status="success", task_id=None):
    return UsageRecord(
        call_id="call_1",
        clerk_user_id="user_smoke",
        purpose="chat",
        plugin="",
        provider="pi",
        endpoint="builtin",
        capability="chat",
        model="gpt-4o-mini",
        task_id=task_id,
        status=status,
        input_tokens=10,
        output_tokens=5,
        amount=Decimal(amount),
    )


def _write(database, monkeypatch, record):
    monkeypatch.setattr(token_ledger, "_database", lambda: database)
    return token_ledger.record_usage(
        issuer="issuer",
        record=record,
        ledger_key="gateway:call_1",
        transaction_type="chat",
        metadata={"call_id": "call_1"},
    )


def test_record_usage_writes_balance_ledger_and_event(monkeypatch):
    database = _FakeDatabase("1")

    assert _write(database, monkeypatch, _record("5")) == Decimal("5")

    assert database.balance == Decimal("-4")
    inserted = database.statements("INSERT INTO token_transactions")
    assert [(call[1]["grant_key"], call[1]["amount"]) for call in inserted] == [("gateway:call_1", Decimal("-5"))]
    assert database.statements("INSERT INTO usage_events")[0][1]["call_id"] == "call_1"


def test_record_usage_repeated_call_returns_the_recorded_amount(monkeypatch):
    database = _FakeDatabase("10", event={"status": "success", "amount": Decimal("2")})

    assert _write(database, monkeypatch, _record("5")) == Decimal("2")

    assert not database.statements("UPDATE users")
    assert not database.statements("INSERT INTO")


def test_record_usage_without_an_account_writes_nothing(monkeypatch):
    database = _FakeDatabase("0", account_missing=True)

    with pytest.raises(LedgerAccountMissing):
        _write(database, monkeypatch, _record("5"))

    assert not database.statements("INSERT INTO")


def test_record_usage_at_price_zero_releases_the_hold(monkeypatch):
    database = _FakeDatabase("8", grant_exists=True, grant_amount="-2")

    assert _write(database, monkeypatch, _record("0", status="failed")) == Decimal("0")

    assert database.balance == Decimal("10")
    assert database.statements("DELETE FROM token_transactions")
    assert database.statements("INSERT INTO usage_events")


def test_record_usage_refuses_a_negative_amount(monkeypatch):
    database = _FakeDatabase("8")

    with pytest.raises(token_ledger.TokenLedgerError):
        _write(database, monkeypatch, _record("-1"))

    assert database.calls == []


def test_record_usage_passes_unknown_token_counts_as_null(monkeypatch):
    database = _FakeDatabase("8")

    record = UsageRecord(
        call_id="call_unknown",
        clerk_user_id="user_smoke",
        purpose="chat",
        plugin="",
        provider="codex",
        endpoint="agent:codex",
        capability="chat",
        model="gpt-6",
        task_id=None,
        status="success",
        amount=Decimal("0"),
    )
    assert _write(database, monkeypatch, record) == 0
    inserted = database.statements("INSERT INTO usage_events")[0][1]
    assert inserted["input_tokens"] is None
    assert inserted["output_tokens"] is None
    assert inserted["cache_read_tokens"] is None
    assert inserted["cache_write_tokens"] is None
    assert database.balance == Decimal("8")
    assert not database.statements("INSERT INTO token_transactions")
    from app.persistence import data_api

    assert data_api._encode_parameter("input_tokens", None) == {"name": "input_tokens", "value": {"isNull": True}}


def test_usage_event_text_values_are_cast_from_the_uuid_type_hint():
    """A task id is UUID-shaped; the Data API types it as uuid and the column is text."""
    from app.persistence import data_api

    task_id = "550e8400-e29b-41d4-a716-446655440000"
    assert data_api._encode_parameter("task_id", task_id)["typeHint"] == "UUID"
    for name in ("call_id", "clerk_user_id", "purpose", "plugin", "provider", "endpoint", "capability", "model", "task_id"):
        assert f"CAST(:{name} AS text)" in token_ledger._UPSERT_USAGE_EVENT_SQL


def test_credit_tokens_updates_balance_and_records_ledger(monkeypatch):
    database = _FakeDatabase("100")
    monkeypatch.setattr(token_ledger, "_database", lambda: database)

    balance = token_ledger.credit_tokens(
        issuer="https://clerk.app.example.test",
        subject="user_smoke",
        amount=Decimal("50"),
        provider_reference="pi_12345",
        metadata={"description": "Stripe pack"},
    )

    assert balance == Decimal("150")
    assert any("UPDATE users" in call[0] and "balance + :amount" in call[0] for call in database.calls)
    assert any("INSERT INTO token_transactions" in call[0] for call in database.calls)


def test_credit_tokens_is_idempotent_for_existing_provider_reference(monkeypatch):
    database = _FakeDatabase("100", transaction_exists=True)
    monkeypatch.setattr(token_ledger, "_database", lambda: database)

    balance = token_ledger.credit_tokens(
        issuer="https://clerk.app.example.test",
        subject="user_smoke",
        amount=Decimal("50"),
        provider_reference="pi_already_credited",
    )

    assert balance == Decimal("100")
    assert not any("UPDATE users" in call[0] for call in database.calls)


def test_list_transactions_returns_mapped_records_and_total(monkeypatch):
    database = _FakeDatabase("100")
    monkeypatch.setattr(token_ledger, "_database", lambda: database)

    records, total = token_ledger.list_transactions(
        issuer="https://clerk.app.example.test",
        subject="user_smoke",
        limit=10,
        offset=0,
    )

    assert total == 3
    assert len(records) == 1
    assert records[0].id == "tx-1"
    assert records[0].amount == -5.0
    assert records[0].transaction_type == "chat"
    assert records[0].description == "chat round"


def test_list_transactions_applies_kind_type_and_model_filters(monkeypatch):
    """Every narrowing filter reaches both the count and the page query."""
    database = _FakeDatabase("100")
    monkeypatch.setattr(token_ledger, "_database", lambda: database)

    token_ledger.list_transactions(
        issuer="issuer",
        subject="user_smoke",
        limit=10,
        offset=20,
        kind="charge",
        transaction_type="note_generation",
        model="gpt-6-luna",
    )

    page_sql, page_parameters = database.calls[1]
    count_sql, count_parameters = database.calls[0]
    assert "COUNT(*)" in count_sql
    for sql in (page_sql, count_sql):
        assert "tt.amount < 0" in sql
        assert "tt.transaction_type = CAST(:transaction_type AS text)" in sql
        assert "COALESCE(tt.metadata->>'model', '') = CAST(:model AS text)" in sql
    assert page_parameters["model"] == "gpt-6-luna"
    assert page_parameters["offset"] == 20
    assert count_parameters["transaction_type"] == "note_generation"


def test_uuid_shaped_filters_are_cast_to_text(monkeypatch):
    """A UUID-shaped filter gets a UUID type hint from the Data API; the SQL casts it."""
    from app.persistence import data_api

    database = _FakeDatabase("100")
    monkeypatch.setattr(token_ledger, "_database", lambda: database)
    uuid_value = "550e8400-e29b-41d4-a716-446655440000"

    token_ledger.list_transactions(
        issuer="issuer",
        subject="user_smoke",
        transaction_type=uuid_value,
        model=uuid_value,
    )

    sql, parameters = database.calls[0]
    assert "tt.transaction_type = CAST(:transaction_type AS text)" in sql
    assert "COALESCE(tt.metadata->>'model', '') = CAST(:model AS text)" in sql
    assert parameters["transaction_type"] == uuid_value
    assert parameters["model"] == uuid_value
    assert data_api._encode_parameter("model", uuid_value)["typeHint"] == "UUID"


def test_aggregate_usage_scopes_to_the_account(monkeypatch):
    database = _FakeDatabase("100")
    monkeypatch.setattr(token_ledger, "_database", lambda: database)

    buckets = token_ledger.aggregate_usage(
        subject="user_smoke",
        since=datetime(2026, 7, 21, 0, 0),
        dimension="purpose",
    )

    sql, parameters = database.calls[0]
    assert "FROM usage_events" in sql
    assert "clerk_user_id = CAST(:subject AS text)" in sql
    assert "created_at >= (CAST(:since AS timestamp) AT TIME ZONE 'UTC')" in sql
    assert parameters == {"subject": "user_smoke", "since": "2026-07-21T00:00:00"}
    assert buckets == [token_ledger.UsageAggregateRecord(key="2026-08-20", cost=5.0, tokens=120, count=2)]


def test_aggregate_usage_maps_all_unknown_bucket_to_null(monkeypatch):
    database = _FakeDatabase("100", aggregate_tokens=None)
    monkeypatch.setattr(token_ledger, "_database", lambda: database)

    buckets = token_ledger.aggregate_usage(
        subject="user_smoke",
        since=datetime(2026, 7, 21, 0, 0),
        dimension="purpose",
    )

    assert buckets == [token_ledger.UsageAggregateRecord(key="2026-08-20", cost=5.0, tokens=None, count=2)]


def test_aggregate_usage_sql_skips_rows_without_reported_tokens():
    sql = token_ledger._AGGREGATE_USAGE_SQL
    assert "WHEN input_tokens IS NOT NULL" in sql
    assert "OR output_tokens IS NOT NULL" in sql
    assert "OR cache_read_tokens IS NOT NULL" in sql
    assert "OR cache_write_tokens IS NOT NULL" in sql
    assert "COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)" in sql


def test_aggregate_usage_day_buckets_follow_utc(monkeypatch):
    """A day bucket is a UTC calendar date regardless of the database session."""
    database = _FakeDatabase("100")
    monkeypatch.setattr(token_ledger, "_database", lambda: database)

    token_ledger.aggregate_usage(subject="user_smoke", since=datetime(2026, 7, 21), dimension="day")

    assert "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')" in database.calls[0][0]


def test_usage_charge_preserves_negative_balances():
    """Post-work usage billing must be able to carry a balance below zero."""
    assert "SET balance = balance - :amount" in token_ledger._UPDATE_BALANCE_SQL
    assert "GREATEST" not in token_ledger._UPDATE_BALANCE_SQL


def test_list_expired_reservations_returns_the_stored_metadata(monkeypatch):
    database = _FakeDatabase("100")
    metadata = {"model": "gpt-4o-mini", "estimated_prompt_tokens": 12, "call_id": "call_old"}
    database.expired_reservations = [
        {"grant_key": "gateway_compat:call_old", "clerk_subject": "user_smoke", "metadata": json.dumps(metadata)},
        {"grant_key": "", "clerk_subject": "user_smoke", "metadata": {}},
    ]
    monkeypatch.setattr(token_ledger, "_database", lambda: database)

    records = token_ledger.list_expired_reservations(
        issuer="issuer",
        cutoff=datetime(2026, 12, 19, 0, 0),
        reserve_transaction_type="gateway_compat_reserve",
        limit=10,
    )

    sql, parameters = database.calls[0]
    assert "tt.transaction_type = :reserve_transaction_type" in sql
    assert "tt.created_at < (CAST(:cutoff AS timestamp) AT TIME ZONE 'UTC')" in sql
    assert parameters == {
        "issuer": "issuer",
        "reserve_transaction_type": "gateway_compat_reserve",
        "cutoff": "2026-12-19T00:00:00",
        "limit": 10,
    }
    assert records == [
        Reservation(
            clerk_user_id="user_smoke",
            ledger_key="gateway_compat:call_old",
            model="gpt-4o-mini",
            metadata=metadata,
        )
    ]


def test_reserve_usage_requires_sufficient_balance(monkeypatch):
    database = _FakeDatabase("0.5")
    monkeypatch.setattr(token_ledger, "_database", lambda: database)

    held = token_ledger.reserve_usage(
        issuer="issuer",
        subject="user_smoke",
        amount=Decimal("1"),
        transaction_type="gateway_compat_reserve",
        metadata={"model": "gpt-4o-mini"},
        idempotency_key="gateway_compat:call_reserve",
    )

    assert held is False
    assert database.balance == Decimal("0.5")
    assert not database.statements("INSERT INTO token_transactions")


def test_reserve_usage_deducts_and_records_reservation(monkeypatch):
    database = _FakeDatabase("10")
    monkeypatch.setattr(token_ledger, "_database", lambda: database)

    held = token_ledger.reserve_usage(
        issuer="issuer",
        subject="user_smoke",
        amount=Decimal("2"),
        transaction_type="gateway_compat_reserve",
        metadata={"model": "gpt-4o-mini"},
        idempotency_key="gateway_compat:call_reserve",
    )

    assert held is True
    assert database.balance == Decimal("8")
    inserts = database.statements("INSERT INTO token_transactions")
    assert len(inserts) == 1
    assert inserts[0][1]["transaction_type"] == "gateway_compat_reserve"
    assert inserts[0][1]["amount"] == Decimal("-2")
