"""Execute the Data API ledger SQL on the test Postgres and compare paths.

``app.persistence.token_ledger`` holds the SQL that runs against Aurora through
the RDS Data API. The unit tests only assert the SQL text; this module runs the
same templates on the test database's Postgres against temp tables shaped like
the Aurora schema (JSONB metadata, TIMESTAMPTZ timestamps) and checks every
result against ``TokenService``'s SQLAlchemy path.
"""

import json
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlmodel import Session, select

from app.billing.token_service import USAGE_DIMENSIONS, LedgerEntry, TokenService, TransactionFilter
from app.billing.usage_record import STATUS_RECLAIMED, UsageRecord
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TokenTransaction, UsageEvent
from app.persistence import token_ledger
from tests.conftest import create_user, delete_user

pytestmark = pytest.mark.skipif(
    engine.dialect.name != "postgresql",
    reason="the Data API statements target Postgres JSONB and TIMESTAMPTZ",
)

CREATE_USERS_SQL = """
CREATE TEMP TABLE users (
    id UUID PRIMARY KEY,
    clerk_issuer TEXT NOT NULL,
    clerk_subject TEXT NOT NULL,
    balance NUMERIC(18, 6) NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
) ON COMMIT DROP
"""

CREATE_TRANSACTIONS_SQL = """
CREATE TEMP TABLE token_transactions (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL,
    amount NUMERIC(18, 6) NOT NULL,
    transaction_type TEXT NOT NULL,
    grant_key TEXT,
    provider_reference TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
) ON COMMIT DROP
"""


def _aurora_rows(clerk_id: str) -> list[dict[str, object]]:
    """Ledger rows shared by the SQLAlchemy and Aurora-shaped fixtures."""
    now = datetime.now(timezone.utc)
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    since = today - timedelta(days=29)
    near_midnight = (now - timedelta(days=2)).replace(hour=23, minute=30, second=0, microsecond=0)
    return [
        {
            "amount": 1200.0,
            "transaction_type": "stripe_payment",
            "metadata": {"description": "Standard Pack (1,200 tokens)"},
            "created_at": now - timedelta(seconds=10),
        },
        {
            "amount": -30.0,
            "transaction_type": "note_generation",
            "metadata": {"model": "gpt-6-luna", "prompt_tokens": 50000, "completion_tokens": 10000},
            "created_at": now - timedelta(minutes=1),
        },
        {
            "amount": -20.0,
            "transaction_type": "note_generation",
            "metadata": {"model": "gpt-6.1-sol", "prompt_tokens": 20000, "completion_tokens": 5000},
            "created_at": now - timedelta(minutes=2),
        },
        {
            "amount": -0.1,
            "transaction_type": "chat",
            "metadata": {"model": "gpt-4o-mini"},
            "created_at": now - timedelta(minutes=3),
        },
        {
            "amount": -0.1,
            "transaction_type": "chat",
            "metadata": {},
            "created_at": now - timedelta(minutes=4),
        },
        {
            "amount": -12.5,
            "transaction_type": "cheatsheet_generation",
            "metadata": {"model": "gpt-6.1-sol", "prompt_tokens": 9000, "completion_tokens": 3000},
            "created_at": now - timedelta(minutes=5),
        },
        {
            "amount": -2.0,
            "transaction_type": "gateway_compat_reserve",
            "metadata": {"model": "gpt-4o-mini", "prompt_tokens": 20, "completion_tokens": 0},
            "created_at": now - timedelta(minutes=4, seconds=30),
        },
        {
            "amount": -5.0,
            "transaction_type": "admin_adjustment",
            "metadata": {},
            "created_at": now - timedelta(minutes=6),
        },
        {
            "amount": -1.0,
            "transaction_type": "note_generation",
            "metadata": {"model": "gpt-6-luna", "prompt_tokens": 1000, "completion_tokens": 100},
            "created_at": near_midnight,
        },
        {
            "amount": -40.0,
            "transaction_type": "note_generation",
            "metadata": {"model": "gpt-6-luna", "prompt_tokens": 4000, "completion_tokens": 500},
            "created_at": now - timedelta(days=40),
        },
        {
            "amount": -7.0,
            "transaction_type": "note_generation",
            "metadata": {"model": "gpt-6-luna", "prompt_tokens": 100, "completion_tokens": 0},
            "created_at": since - timedelta(hours=1),
        },
    ]


def _seed(clerk_id: str, rows: list[dict[str, object]]) -> None:
    """Write the rows through the SQLAlchemy model."""
    with Session(engine) as session:
        for row in rows:
            metadata = row["metadata"]
            assert isinstance(metadata, dict)
            session.add(
                TokenTransaction(
                    clerk_user_id=clerk_id,
                    amount=float(row["amount"]),
                    transaction_type=str(row["transaction_type"]),
                    description=metadata.get("description"),
                    model=metadata.get("model"),
                    prompt_tokens=metadata.get("prompt_tokens"),
                    completion_tokens=metadata.get("completion_tokens"),
                    created_at=row["created_at"].astimezone(timezone.utc).replace(tzinfo=None),
                )
            )
        session.commit()


def _cleanup(clerk_id: str, username: str) -> None:
    with Session(engine) as session:
        for row in session.exec(
            select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_id)
        ).all():
            session.delete(row)
        session.commit()
    delete_user(username)


def _other_user_rows() -> list[dict[str, object]]:
    """Rows belonging to a second account; none of them may reach the caller."""
    now = datetime.now(timezone.utc)
    return [
        {
            "amount": 800.0,
            "transaction_type": "stripe_payment",
            "metadata": {"description": "Other Pack (800 tokens)"},
            "created_at": now - timedelta(seconds=20),
        },
        {
            "amount": 5.0,
            "transaction_type": "signup",
            "metadata": {},
            "created_at": now - timedelta(minutes=7),
        },
        {
            "amount": -0.1,
            "transaction_type": "chat",
            "metadata": {},
            "created_at": now - timedelta(minutes=8),
        },
        {
            "amount": -0.05,
            "transaction_type": "chat",
            "metadata": {"model": "gpt-other-user"},
            "created_at": now - timedelta(minutes=9),
        },
        {
            "amount": -3.0,
            "transaction_type": "note_generation",
            "metadata": {"model": "gpt-other-user", "prompt_tokens": 500, "completion_tokens": 100},
            "created_at": now - timedelta(hours=2),
        },
        {
            "amount": -4.0,
            "transaction_type": "admin_adjustment",
            "metadata": {},
            "created_at": now - timedelta(minutes=10),
        },
    ]


def _insert_aurora_account(conn, clerk_id: str, rows: list[dict[str, object]]) -> str:
    """Insert an Aurora user row plus the given ledger rows; returns the user id."""
    user_id = str(uuid4())
    conn.execute(
        text("INSERT INTO users (id, clerk_issuer, clerk_subject) VALUES (CAST(:id AS uuid), :issuer, :subject)"),
        {"id": user_id, "issuer": settings.CLERK_ISSUER, "subject": clerk_id},
    )
    for row in rows:
        conn.execute(
            text(
                "INSERT INTO token_transactions "
                "(id, user_id, amount, transaction_type, metadata, created_at) "
                "VALUES (CAST(:id AS uuid), CAST(:user_id AS uuid), :amount, :transaction_type, "
                "CAST(:metadata AS jsonb), :created_at)"
            ),
            {
                "id": str(uuid4()),
                "user_id": user_id,
                "amount": row["amount"],
                "transaction_type": row["transaction_type"],
                "metadata": json.dumps(row["metadata"]),
                "created_at": row["created_at"],
            },
        )
    return user_id


def _data_api_list(
    conn,
    clerk_id: str,
    filters: TransactionFilter,
    *,
    limit: int = 100,
    offset: int = 0,
) -> tuple[list[dict[str, object]], int]:
    """Run the ledger's own list/count templates the way the Data API does."""
    filter_sql, filter_parameters = token_ledger._history_filters(
        filters.kind, filters.transaction_type, filters.model
    )
    parameters: dict[str, object] = {
        "issuer": settings.CLERK_ISSUER,
        "subject": clerk_id,
        **filter_parameters,
    }
    total = conn.execute(
        text(token_ledger._COUNT_TRANSACTIONS_SQL.format(filters=filter_sql)),
        parameters,
    ).scalar_one()
    rows = (
        conn.execute(
            text(token_ledger._LIST_TRANSACTIONS_SQL.format(filters=filter_sql)),
            {**parameters, "limit": limit, "offset": offset},
        )
        .mappings()
        .all()
    )
    return [dict(row) for row in rows], int(total)


def _data_api_aggregate(conn, clerk_id: str, since: datetime, dimension: str) -> list[dict[str, object]]:
    sql = token_ledger._AGGREGATE_USAGE_SQL.format(bucket=token_ledger._USAGE_BUCKETS[dimension])
    rows = (
        conn.execute(
            text(sql),
            {
                "issuer": settings.CLERK_ISSUER,
                "subject": clerk_id,
                "since": since.strftime("%Y-%m-%dT%H:%M:%S"),
            },
        )
        .mappings()
        .all()
    )
    return [dict(row) for row in rows]


def _entry_tuple(entry: LedgerEntry) -> tuple[object, ...]:
    return (
        entry.created_at.astimezone(timezone.utc).replace(tzinfo=None),
        entry.amount,
        entry.transaction_type,
        entry.model,
        entry.total_tokens,
        entry.description,
    )


def _row_tuple(row: dict[str, object]) -> tuple[object, ...]:
    metadata = row["metadata"] or {}
    assert isinstance(metadata, dict)
    description = metadata.get("description")
    transaction_type = str(row["transaction_type"])
    prompt = metadata.get("prompt_tokens")
    completion = metadata.get("completion_tokens")
    tokens = None if prompt is None and completion is None else int(prompt or 0) + int(completion or 0)
    created_at = row["created_at"]
    assert isinstance(created_at, datetime)
    return (
        created_at.astimezone(timezone.utc).replace(tzinfo=None),
        float(row["amount"]),
        transaction_type,
        metadata.get("model"),
        tokens,
        description if transaction_type == "stripe_payment" else None,
    )


def test_data_api_ledger_sql_matches_sqlalchemy_path():
    username = f"ledger_pg_{uuid4().hex[:12]}"
    clerk_id = create_user(username, "testpassword123")
    rows = _aurora_rows(clerk_id)
    _seed(clerk_id, rows)
    other_clerk_id = f"other-{uuid4().hex}"
    other_rows = _other_user_rows()
    service = TokenService()
    filter_cases = [
        TransactionFilter(),
        TransactionFilter(kind="charge"),
        TransactionFilter(kind="credit"),
        TransactionFilter(kind="charge", model="gpt-6.1-sol"),
        TransactionFilter(kind="charge", model=""),
        TransactionFilter(kind="charge", transaction_type="note_generation"),
        TransactionFilter(kind="charge", transaction_type="chat", model=""),
    ]
    try:
        for filters in filter_cases:
            expected = service.list_transactions(clerk_id, page=1, limit=100, filters=filters)
            with engine.begin() as conn:
                conn.execute(text(CREATE_USERS_SQL))
                conn.execute(text(CREATE_TRANSACTIONS_SQL))
                _insert_aurora_account(conn, clerk_id, rows)
                _insert_aurora_account(conn, other_clerk_id, other_rows)
                sql_rows, sql_total = _data_api_list(conn, clerk_id, filters)
            assert sql_total == expected.total, filters
            assert [_row_tuple(row) for row in sql_rows] == [_entry_tuple(entry) for entry in expected.entries], filters

        expected_charge = service.list_transactions(
            clerk_id, page=2, limit=2, filters=TransactionFilter(kind="charge")
        )
        with engine.begin() as conn:
            conn.execute(text(CREATE_USERS_SQL))
            conn.execute(text(CREATE_TRANSACTIONS_SQL))
            _insert_aurora_account(conn, clerk_id, rows)
            _insert_aurora_account(conn, other_clerk_id, other_rows)
            page_rows, page_total = _data_api_list(
                conn, clerk_id, TransactionFilter(kind="charge"), limit=2, offset=2
            )
        assert page_total == expected_charge.total
        assert [_row_tuple(row) for row in page_rows] == [_entry_tuple(entry) for entry in expected_charge.entries]
    finally:
        _cleanup(clerk_id, username)


USAGE_EVENTS_SQL = (
    (Path(token_ledger.__file__).with_name("sql") / "0047_usage_events.sql")
    .read_text()
    .split("-- skiplec:statement")[1]
    .replace("CREATE TABLE IF NOT EXISTS usage_events", "CREATE TEMP TABLE usage_events")
    .strip()
    .rstrip(";")
    + " ON COMMIT DROP"
)
UNKNOWN_USAGE_SQL = [
    statement
    for statement in (
        (Path(token_ledger.__file__).with_name("sql") / "0060_unknown_usage_tokens.sql")
        .read_text()
        .split("-- skiplec:statement")
    )
    if statement.strip()
]


class _ConnTransaction:
    def __init__(self, conn):
        self.conn = conn

    def query(self, sql, parameters=None):
        result = self.conn.execute(text(sql), parameters or {})
        return [dict(row) for row in result.mappings()]

    def execute(self, sql, parameters=None):
        return self.conn.execute(text(sql), parameters or {}).rowcount


class _ConnDatabase:
    def __init__(self, conn):
        self.conn = conn

    @contextmanager
    def transaction(self):
        yield _ConnTransaction(self.conn)


@pytest.fixture
def aurora(monkeypatch):
    """One transaction holding Aurora-shaped temp tables and an account with 10 credits."""
    username = f"ledger_pg_{uuid4().hex[:12]}"
    clerk_id = create_user(username, "testpassword123")
    try:
        with engine.begin() as conn:
            conn.execute(text(CREATE_USERS_SQL))
            conn.execute(text(CREATE_TRANSACTIONS_SQL))
            conn.execute(text(USAGE_EVENTS_SQL))
            for statement in UNKNOWN_USAGE_SQL:
                conn.execute(text(statement))
            user_id = _insert_aurora_account(conn, clerk_id, [])
            conn.execute(text("UPDATE users SET balance = 10 WHERE id = CAST(:id AS uuid)"), {"id": user_id})
            monkeypatch.setattr(token_ledger, "_database", lambda: _ConnDatabase(conn))
            yield conn, clerk_id
    finally:
        delete_user(username)


def _usage(clerk_id: str, call_id: str, amount: str, **fields) -> UsageRecord:
    values = {
        "purpose": "chat",
        "plugin": "",
        "provider": "pi",
        "endpoint": "builtin",
        "capability": "chat",
        "model": "gpt-4o-mini",
        "task_id": str(uuid4()),
        "status": "success",
        "input_tokens": 10,
        "output_tokens": 5,
        **fields,
    }
    return UsageRecord(call_id=call_id, clerk_user_id=clerk_id, amount=Decimal(amount), **values)


def _record(record: UsageRecord, ledger_key: str | None = None) -> Decimal:
    return token_ledger.record_usage(
        issuer=settings.CLERK_ISSUER,
        record=record,
        ledger_key=ledger_key or f"gateway:{record.call_id}",
        transaction_type=record.purpose,
        metadata={"call_id": record.call_id, "model": record.model},
    )


def _state(conn) -> tuple[Decimal, list[tuple[str, str, Decimal]], list[tuple[str, str, Decimal]]]:
    balance = conn.execute(text("SELECT balance FROM users")).scalar_one()
    ledger = conn.execute(
        text("SELECT grant_key, transaction_type, amount FROM token_transactions ORDER BY grant_key")
    ).all()
    events = conn.execute(text("SELECT call_id, status, amount FROM usage_events ORDER BY call_id")).all()
    return (
        Decimal(str(balance)),
        [(row[0], row[1], Decimal(str(row[2]))) for row in ledger],
        [(row[0], row[1], Decimal(str(row[2]))) for row in events],
    )


def test_data_api_records_each_call_once(aurora):
    conn, clerk_id = aurora
    record = _usage(clerk_id, "call_once", "1.5")

    assert _record(record) == Decimal("1.5")
    assert _record(record) == Decimal("1.5")
    assert _record(_usage(clerk_id, "call_free", "0", purpose="transcription")) == 0

    balance, ledger, events = _state(conn)
    assert balance == Decimal("8.5")
    assert ledger == [("gateway:call_once", "chat", Decimal("-1.5"))]
    assert events == [("call_free", "success", Decimal("0")), ("call_once", "success", Decimal("1.5"))]


def test_data_api_settles_releases_and_reclaims_holds(aurora):
    conn, clerk_id = aurora
    hold = {
        "issuer": settings.CLERK_ISSUER,
        "subject": clerk_id,
        "amount": Decimal("2"),
        "transaction_type": "gateway_compat_reserve",
        "metadata": {"model": "gpt-4o-mini", "call_id": "call_old"},
    }
    assert token_ledger.reserve_usage(**hold, idempotency_key="gateway_compat:call_old") is True
    assert token_ledger.reserve_usage(**hold, idempotency_key="gateway_compat:call_unsent") is True
    token_ledger.release_reservation(issuer=settings.CLERK_ISSUER, idempotency_key="gateway_compat:call_unsent")
    conn.execute(text("UPDATE token_transactions SET created_at = CURRENT_TIMESTAMP - INTERVAL '1 hour'"))

    expired = token_ledger.list_expired_reservations(
        issuer=settings.CLERK_ISSUER,
        cutoff=datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(minutes=30),
        reserve_transaction_type="gateway_compat_reserve",
    )
    assert [(item.ledger_key, item.metadata["call_id"]) for item in expired] == [
        ("gateway_compat:call_old", "call_old")
    ]

    reclaimed = _usage(clerk_id, "call_old", "1", status=STATUS_RECLAIMED)
    assert _record(reclaimed, "gateway_compat:call_old") == Decimal("1")
    assert _state(conn)[0] == Decimal("9")

    late = _usage(clerk_id, "call_old", "3")
    assert _record(late, "gateway_compat:call_old") == Decimal("3")
    assert _record(late, "gateway_compat:call_old") == Decimal("3")

    balance, ledger, events = _state(conn)
    assert balance == Decimal("7")
    assert ledger == [("gateway_compat:call_old", "chat", Decimal("-3"))]
    assert events == [("call_old", "success", Decimal("3"))]


def test_data_api_usage_grouping_matches_the_sqlalchemy_path(aurora):
    conn, clerk_id = aurora
    service = TokenService()
    records = [
        _usage(clerk_id, f"call_a_{uuid4().hex}", "1.25"),
        _usage(clerk_id, f"call_b_{uuid4().hex}", "0.5", purpose="vibe_study", plugin="vibe-study"),
        _usage(clerk_id, f"call_c_{uuid4().hex}", "0", endpoint="mine", capability="stt", model="whisper-large-v3"),
    ]
    other = _usage(f"other-{uuid4().hex}", f"call_other_{uuid4().hex}", "0")
    try:
        for record in [*records, other]:
            _record(record)
            service.record_usage(record, ledger_key=f"gateway:{record.call_id}", action_type=record.purpose)
        conn.execute(text("SET LOCAL TIME ZONE 'Asia/Kolkata'"))
        expected = service.get_usage_summary(clerk_id, days=30)
        since = datetime.now(timezone.utc) - timedelta(days=29)

        for dimension in USAGE_DIMENSIONS:
            actual = {
                row.key: (row.cost, row.tokens, row.count)
                for row in token_ledger.aggregate_usage(subject=clerk_id, since=since, dimension=dimension)
            }
            wanted = {
                bucket.key: (bucket.cost, bucket.tokens, bucket.count)
                for bucket in getattr(expected, f"by_{dimension}")
                if bucket.count
            }
            assert actual == wanted, dimension
        assert expected.total_cost == 1.75
        assert expected.total_count == 3
    finally:
        with Session(engine) as session:
            for record in [*records, other]:
                for row in session.exec(
                    select(TokenTransaction).where(TokenTransaction.idempotency_key == f"gateway:{record.call_id}")
                ).all():
                    session.delete(row)
                event = session.get(UsageEvent, record.call_id)
                if event is not None:
                    session.delete(event)
            session.commit()


def _unknown_fields() -> dict[str, object]:
    return {
        "input_tokens": None,
        "output_tokens": None,
        "cache_read_tokens": None,
        "cache_write_tokens": None,
    }


def _cleanup_events(records: list[UsageRecord]) -> None:
    with Session(engine) as session:
        for record in records:
            for row in session.exec(
                select(TokenTransaction).where(TokenTransaction.idempotency_key == f"gateway:{record.call_id}")
            ).all():
                session.delete(row)
            event = session.get(UsageEvent, record.call_id)
            if event is not None:
                session.delete(event)
        session.commit()


def test_data_api_unknown_usage_grouping_matches_sqlalchemy_path(aurora):
    conn, clerk_id = aurora
    service = TokenService()
    records = [
        _usage(
            clerk_id,
            f"call_unknown_a_{uuid4().hex}",
            "0",
            purpose="chat",
            provider="codex",
            model="agent-model",
            **_unknown_fields(),
        ),
        _usage(
            clerk_id,
            f"call_unknown_b_{uuid4().hex}",
            "0",
            purpose="chat",
            provider="codex",
            model="agent-model",
            **_unknown_fields(),
        ),
        _usage(
            clerk_id,
            f"call_partial_{uuid4().hex}",
            "0",
            purpose="vibe_study",
            provider="codex",
            model="agent-model",
            input_tokens=10,
            output_tokens=None,
            cache_read_tokens=None,
            cache_write_tokens=None,
        ),
        _usage(
            clerk_id,
            f"call_zero_{uuid4().hex}",
            "0",
            purpose="note_generation",
            provider="codex",
            model="agent-model",
            input_tokens=0,
            output_tokens=0,
            cache_read_tokens=0,
            cache_write_tokens=0,
        ),
    ]
    try:
        for record in records:
            _record(record)
            service.record_usage(record, ledger_key=f"gateway:{record.call_id}", action_type=record.purpose)
        conn.execute(text("SET LOCAL TIME ZONE 'Asia/Kolkata'"))
        expected = service.get_usage_summary(clerk_id, days=30)
        since = datetime.now(timezone.utc) - timedelta(days=29)

        for dimension in USAGE_DIMENSIONS:
            actual = {
                row.key: (row.cost, row.tokens, row.count)
                for row in token_ledger.aggregate_usage(subject=clerk_id, since=since, dimension=dimension)
            }
            wanted = {
                bucket.key: (bucket.cost, bucket.tokens, bucket.count)
                for bucket in getattr(expected, f"by_{dimension}")
                if bucket.count
            }
            assert actual == wanted, dimension
        assert expected.total_cost == 0
        assert expected.total_count == 4
        assert expected.total_tokens == 10
        by_purpose = {bucket.key: bucket.tokens for bucket in expected.by_purpose}
        assert by_purpose == {"chat": None, "vibe_study": 10, "note_generation": 0}
    finally:
        _cleanup_events(records)


def test_data_api_all_unknown_usage_keeps_tokens_null(aurora):
    conn, clerk_id = aurora
    service = TokenService()
    record = _usage(
        clerk_id,
        f"call_all_unknown_{uuid4().hex}",
        "0",
        purpose="chat",
        provider="codex",
        model="agent-model",
        **_unknown_fields(),
    )
    try:
        _record(record)
        service.record_usage(record, ledger_key=f"gateway:{record.call_id}", action_type=record.purpose)
        since = datetime.now(timezone.utc) - timedelta(days=29)
        expected = service.get_usage_summary(clerk_id, days=30)

        assert expected.total_tokens is None
        assert expected.total_count == 1
        assert expected.by_model[0].tokens is None
        for dimension in USAGE_DIMENSIONS:
            actual = {
                row.key: (row.cost, row.tokens, row.count)
                for row in token_ledger.aggregate_usage(subject=clerk_id, since=since, dimension=dimension)
            }
            wanted = {
                bucket.key: (bucket.cost, bucket.tokens, bucket.count)
                for bucket in getattr(expected, f"by_{dimension}")
                if bucket.count
            }
            assert actual == wanted, dimension
    finally:
        _cleanup_events([record])
