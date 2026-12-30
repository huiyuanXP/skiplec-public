"""The repair migration restores the missing token transaction column and index."""

from __future__ import annotations

import json
import uuid
from datetime import datetime
from decimal import Decimal
from pathlib import Path

import pytest
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, inspect, text

from alembic import command
from app.auth import dependencies, local_mode
from app.auth import runtime as auth_runtime
from app.auth.service import create_access_token
from app.billing import token_routes, token_service
from app.core import db
from app.core.config import settings
from app.core.db import engine
from app.main import app

BACKEND = Path(__file__).parents[2]
PREVIOUS_REVISION = "f3b8d1a6c270"
REVISION = "b4e7c2d9f1a6"
DOWNGRADE_TARGET = "e1c2d3e4f5a6"
PARTIAL_INDEX = "ix_token_transactions_gateway_compat_reserve_created_at"


@pytest.fixture
def fresh_database_url(monkeypatch):
    if engine.dialect.name != "postgresql":
        pytest.skip("Alembic history is exercised on PostgreSQL")
    name = f"test_alembic_{uuid.uuid4().hex[:10]}"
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


def _column_signature(scratch_engine) -> dict[str, tuple[str, bool]]:
    return {
        column["name"]: (str(column["type"]), bool(column["nullable"]))
        for column in inspect(scratch_engine).get_columns("token_transactions")
    }


def _index_definitions(scratch_engine) -> dict[str, str]:
    with scratch_engine.connect() as connection:
        rows = connection.execute(
            text(
                "SELECT indexname, indexdef FROM pg_indexes "
                "WHERE tablename = 'token_transactions' ORDER BY indexname"
            )
        ).all()
    return {row.indexname: row.indexdef for row in rows}


def _insert_account_and_transaction(scratch_engine, *, complete: bool) -> tuple[str, str, int, dict]:
    clerk_user_id = f"clerk_repair_{uuid.uuid4().hex[:10]}"
    username = f"repair_{uuid.uuid4().hex[:10]}"
    created_at = datetime(2026, 12, 1, 9, 0, 0)
    metadata = {"billable": True, "reservation": "seed"}
    with scratch_engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                "VALUES (:clerk_user_id, :username, 'user', 1000, :created_at, :created_at)"
            ),
            {"clerk_user_id": clerk_user_id, "username": username, "created_at": created_at},
        )
        if complete:
            row_id = connection.execute(
                text(
                    "INSERT INTO token_transactions (clerk_user_id, amount, transaction_type, model, "
                    "prompt_tokens, completion_tokens, metadata, created_at) "
                    "VALUES (:clerk_user_id, :amount, 'chat', 'gpt-4o-mini', 100, 25, "
                    "CAST(:metadata AS jsonb), :created_at) RETURNING id"
                ),
                {
                    "clerk_user_id": clerk_user_id,
                    "amount": Decimal("-4.5"),
                    "metadata": json.dumps(metadata),
                    "created_at": created_at,
                },
            ).scalar_one()
        else:
            row_id = connection.execute(
                text(
                    "INSERT INTO token_transactions (clerk_user_id, amount, transaction_type, model, "
                    "prompt_tokens, completion_tokens, created_at) "
                    "VALUES (:clerk_user_id, :amount, 'chat', 'gpt-4o-mini', 100, 25, :created_at) "
                    "RETURNING id"
                ),
                {
                    "clerk_user_id": clerk_user_id,
                    "amount": Decimal("-4.5"),
                    "created_at": created_at,
                },
            ).scalar_one()
    return clerk_user_id, username, int(row_id), metadata


def _row_identity(scratch_engine, row_id: int) -> tuple[int, Decimal, str, datetime]:
    with scratch_engine.connect() as connection:
        row = connection.execute(
            text(
                "SELECT id, amount, transaction_type, created_at "
                "FROM token_transactions WHERE id = :id"
            ),
            {"id": row_id},
        ).one()
    return int(row.id), row.amount, row.transaction_type, row.created_at


def _row_metadata(scratch_engine, row_id: int):
    with scratch_engine.connect() as connection:
        return connection.execute(
            text("SELECT metadata FROM token_transactions WHERE id = :id"),
            {"id": row_id},
        ).scalar_one()


def _point_app_at(monkeypatch, scratch_engine) -> None:
    for module in (db, token_service, token_routes, dependencies, local_mode, auth_runtime):
        monkeypatch.setattr(module, "engine", scratch_engine)


@pytest.mark.parametrize("complete", [False, True], ids=["old", "full"])
def test_revision_repairs_missing_objects_and_keeps_complete_ones(complete, scratch, monkeypatch):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)

    complete_columns = _column_signature(scratch)
    complete_indexes = _index_definitions(scratch)
    assert "metadata" in complete_columns
    assert PARTIAL_INDEX in complete_indexes

    if not complete:
        with scratch.begin() as connection:
            connection.execute(text(f"DROP INDEX IF EXISTS {PARTIAL_INDEX}"))
            connection.execute(text("ALTER TABLE token_transactions DROP COLUMN IF EXISTS metadata"))
        assert "metadata" not in _column_signature(scratch)
        assert PARTIAL_INDEX not in _index_definitions(scratch)

    clerk_user_id, username, row_id, metadata = _insert_account_and_transaction(scratch, complete=complete)
    before_identity = _row_identity(scratch, row_id)
    before_metadata = _row_metadata(scratch, row_id) if complete else None
    before_columns = _column_signature(scratch)
    before_indexes = _index_definitions(scratch)

    _point_app_at(monkeypatch, scratch)
    headers = {"Authorization": f"Bearer {create_access_token(clerk_user_id=clerk_user_id, username=username)}"}
    client = TestClient(app, raise_server_exceptions=False)
    if not complete:
        failed = client.get("/api/tokens/transactions", headers=headers)
        assert failed.status_code == 500

    command.upgrade(config, REVISION)

    after_columns = _column_signature(scratch)
    after_indexes = _index_definitions(scratch)
    if complete:
        assert before_columns == after_columns
        assert before_indexes == after_indexes
    else:
        assert after_columns == complete_columns
        assert after_indexes == complete_indexes
    assert _row_identity(scratch, row_id) == before_identity
    if complete:
        assert _row_metadata(scratch, row_id) == before_metadata == metadata
    else:
        assert _row_metadata(scratch, row_id) is None

    listed = client.get("/api/tokens/transactions", headers=headers)
    assert listed.status_code == 200
    body = listed.json()
    assert body["total"] == 1
    assert [item["id"] for item in body["items"]] == [str(row_id)]
    assert body["items"][0]["transaction_type"] == "chat"
    assert body["items"][0]["amount"] == -4.5
    assert client.get("/api/tokens/usage-summary", headers=headers).status_code == 200

    for _ in range(2):
        command.downgrade(config, DOWNGRADE_TARGET)
        assert "metadata" not in _column_signature(scratch)
        assert PARTIAL_INDEX not in _index_definitions(scratch)

        command.upgrade(config, "head")
        assert "metadata" in _column_signature(scratch)
        assert PARTIAL_INDEX in _index_definitions(scratch)
