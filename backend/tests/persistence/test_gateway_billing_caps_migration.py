"""Gateway billing caps migration adds its columns, unique key and partial index, and reverts them."""

from __future__ import annotations

import uuid
from pathlib import Path

import pytest
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text

from alembic import command
from app.core.config import settings
from app.core.db import engine

BACKEND = Path(__file__).parents[2]
PREVIOUS_REVISION = "e1c2d3e4f5a6"
REVISION = "e0a1b2c3d4e5"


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


def _alembic_config() -> Config:
    config = Config()
    config.set_main_option("script_location", str(BACKEND / "alembic"))
    return config


def _column_names(url: str, table: str) -> set[str]:
    scratch = create_engine(url)
    try:
        return {column["name"] for column in inspect(scratch).get_columns(table)}
    finally:
        scratch.dispose()


def test_revision_adds_billing_columns_and_unique_key_and_reverts(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    assert "max_output_tokens" not in _column_names(fresh_database_url, "platform_provider_config")
    assert "idempotency_key" not in _column_names(fresh_database_url, "token_transactions")
    assert "metadata" not in _column_names(fresh_database_url, "token_transactions")

    command.upgrade(config, "head")
    scratch = create_engine(fresh_database_url)
    try:
        platform_columns = {
            column["name"]: column for column in inspect(scratch).get_columns("platform_provider_config")
        }
        assert platform_columns["max_output_tokens"]["nullable"] is False
        assert "idempotency_key" in _column_names(fresh_database_url, "token_transactions")
        assert "metadata" in _column_names(fresh_database_url, "token_transactions")
        uniques = inspect(scratch).get_unique_constraints("token_transactions")
        indexes = {index["name"]: index for index in inspect(scratch).get_indexes("token_transactions")}
    finally:
        scratch.dispose()
    assert any(unique["column_names"] == ["idempotency_key"] for unique in uniques)
    reserve_index = indexes["ix_token_transactions_gateway_compat_reserve_created_at"]
    assert reserve_index["column_names"] == ["created_at"]
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            indexdef = connection.execute(
                text(
                    "SELECT indexdef FROM pg_indexes WHERE tablename = 'token_transactions' "
                    "AND indexname = 'ix_token_transactions_gateway_compat_reserve_created_at'"
                )
            ).scalar_one()
    finally:
        scratch.dispose()
    assert "WHERE" in indexdef
    assert "gateway_compat_reserve" in indexdef

    command.downgrade(config, PREVIOUS_REVISION)
    assert "max_output_tokens" not in _column_names(fresh_database_url, "platform_provider_config")
    assert "idempotency_key" not in _column_names(fresh_database_url, "token_transactions")
    assert "metadata" not in _column_names(fresh_database_url, "token_transactions")
    scratch = create_engine(fresh_database_url)
    try:
        names = {index["name"] for index in inspect(scratch).get_indexes("token_transactions")}
    finally:
        scratch.dispose()
    assert "ix_token_transactions_gateway_compat_reserve_created_at" not in names
