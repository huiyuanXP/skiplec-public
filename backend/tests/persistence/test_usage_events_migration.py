"""The usage_events revision and its Data API twin copy existing charges exactly once."""

from __future__ import annotations

import importlib.util
import uuid
from decimal import Decimal
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from sqlalchemy import create_engine, inspect, text
from sqlmodel import SQLModel

from alembic import command
from app.core.config import settings
from app.core.db import engine

BACKEND = Path(__file__).parents[2]
REVISION = "f7c2a9d4b1e8"
PREVIOUS_REVISION = "a3d5e7f9b1c2"
SQL_DIRECTORY = BACKEND / "app" / "persistence" / "sql"
SQL_FILE = SQL_DIRECTORY / "0047_usage_events.sql"

# (ledger key, transaction type, amount): only the charges become usage events.
LEDGER = [
    ("gateway:call_native", "chat", "-1.5"),
    ("gateway_compat:call_compat", "gateway_compat", "-2"),
    (None, "note_generation", "-30"),
    (None, "stripe_payment", "100"),
    (None, "admin_adjustment", "-5"),
    ("gateway_compat:call_held", "gateway_compat_reserve", "-4"),
]


@pytest.fixture
def fresh_database_url(monkeypatch):
    if engine.dialect.name != "postgresql":
        pytest.skip("Migrations are exercised on PostgreSQL")
    name = f"test_usage_{uuid.uuid4().hex[:10]}"
    admin = engine.execution_options(isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f'CREATE DATABASE "{name}"'))
    url = engine.url.set(database=name).render_as_string(hide_password=False)
    monkeypatch.setattr(settings, "DATABASE_URL", url)
    try:
        yield url
    finally:
        with admin.connect() as connection:
            connection.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))


@pytest.fixture
def scratch(fresh_database_url):
    scratch_engine = create_engine(fresh_database_url)
    try:
        yield scratch_engine
    finally:
        scratch_engine.dispose()


def _alembic_config() -> Config:
    config = Config()
    config.set_main_option("script_location", str(BACKEND / "alembic"))
    return config


def _events(connection) -> list[tuple[str, str, str, Decimal, int, int]]:
    rows = connection.execute(
        text(
            "SELECT call_id, clerk_user_id, purpose, amount, input_tokens, output_tokens "
            "FROM usage_events ORDER BY purpose"
        )
    ).all()
    return [tuple(row) for row in rows]


def _assert_backfilled(events: list[tuple], subject: str) -> None:
    by_purpose = {row[2]: row for row in events}
    assert set(by_purpose) == {"chat", "gateway_compat", "note_generation"}
    assert {row[1] for row in events} == {subject}
    assert by_purpose["chat"][0] == "call_native"
    assert by_purpose["gateway_compat"][0] == "call_compat"
    assert by_purpose["note_generation"][0].startswith("ledger:")
    assert [by_purpose[key][3] for key in ("chat", "gateway_compat", "note_generation")] == [
        Decimal("1.5"),
        Decimal("2"),
        Decimal("30"),
    ]
    assert by_purpose["chat"][4:] == (100, 20)


def test_revision_backfills_existing_charges_once(fresh_database_url, scratch):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    with scratch.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                "VALUES ('subject', 'subject', 'user', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
            )
        )
        for key, transaction_type, amount in LEDGER:
            connection.execute(
                text(
                    "INSERT INTO token_transactions (clerk_user_id, amount, transaction_type, model, "
                    "prompt_tokens, completion_tokens, idempotency_key, created_at) "
                    "VALUES ('subject', :amount, :type, 'gpt-4o-mini', 100, 20, :key, CURRENT_TIMESTAMP)"
                ),
                {"amount": Decimal(amount), "type": transaction_type, "key": key},
            )

    command.upgrade(config, REVISION)
    spec = importlib.util.spec_from_file_location(
        "usage_events_revision", BACKEND / "alembic" / "versions" / f"{REVISION}_usage_events.py"
    )
    assert spec is not None and spec.loader is not None
    revision = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(revision)

    with scratch.begin() as connection:
        first = _events(connection)
        connection.execute(text(revision._BACKFILL))
        assert _events(connection) == first
    _assert_backfilled(first, "subject")

    command.downgrade(config, PREVIOUS_REVISION)
    assert "usage_events" not in inspect(scratch).get_table_names()


def test_revision_matches_the_orm_models(fresh_database_url, scratch):
    command.upgrade(_alembic_config(), "head")
    with scratch.connect() as connection:
        differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)

    assert [d for d in differences if "usage_events" in str(d)] == []


def _statements(path: Path) -> list[str]:
    return [part for part in path.read_text().split("-- skiplec:statement") if part.strip()]


def test_sql_migration_backfills_the_data_api_ledger_once(scratch):
    with scratch.begin() as connection:
        for path in sorted(SQL_DIRECTORY.glob("*.sql")):
            if path.name >= SQL_FILE.name:
                break
            for statement in _statements(path):
                connection.execute(text(statement))
        user_id = str(uuid.uuid4())
        connection.execute(
            text(
                "INSERT INTO users (id, clerk_issuer, clerk_subject, verified_email_normalized, storage_owner_key) "
                "VALUES (CAST(:id AS uuid), 'issuer', 'subject', 'subject@example.com', 'subject')"
            ),
            {"id": user_id},
        )
        for key, transaction_type, amount in LEDGER:
            connection.execute(
                text(
                    "INSERT INTO token_transactions (id, user_id, amount, transaction_type, grant_key, metadata) "
                    "VALUES (CAST(:id AS uuid), CAST(:user_id AS uuid), :amount, :type, :key, CAST(:metadata AS jsonb))"
                ),
                {
                    "id": str(uuid.uuid4()),
                    "user_id": user_id,
                    "amount": Decimal(amount),
                    "type": transaction_type,
                    "key": key,
                    "metadata": '{"model":"gpt-4o-mini","prompt_tokens":100,"completion_tokens":20}',
                },
            )

    with scratch.begin() as connection:
        for statement in _statements(SQL_FILE):
            connection.execute(text(statement))
        first = _events(connection)
    with scratch.begin() as connection:
        for statement in _statements(SQL_FILE):
            connection.execute(text(statement))
        assert _events(connection) == first

    _assert_backfilled(first, "subject")
