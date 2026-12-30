"""The unknown-usage Alembic revision and its Data API SQL twin keep existing token counts."""

from __future__ import annotations

import uuid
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
REVISION = "c7e9a1b3d5f8"
PREVIOUS_REVISION = "e9f1c3a5b7d2"
SQL_FILE = BACKEND / "app" / "persistence" / "sql" / "0060_unknown_usage_tokens.sql"
TOKEN_COLUMNS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")


@pytest.fixture
def fresh_database_url(monkeypatch):
    if engine.dialect.name != "postgresql":
        pytest.skip("Alembic history is exercised on PostgreSQL")
    name = f"test_unknown_usage_{uuid.uuid4().hex[:10]}"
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


def _columns(url: str) -> dict[str, dict]:
    scratch = create_engine(url)
    try:
        return {column["name"]: column for column in inspect(scratch).get_columns("usage_events")}
    finally:
        scratch.dispose()


def _statements() -> list[str]:
    return [part for part in SQL_FILE.read_text().split("-- skiplec:statement") if part.strip()]


def _insert_event(connection, call_id: str, *, tokens: int | None) -> None:
    connection.execute(
        text(
            "INSERT INTO usage_events "
            "(call_id, clerk_user_id, purpose, input_tokens, output_tokens, cache_read_tokens, "
            "cache_write_tokens, status, created_at) "
            "VALUES (:call_id, 'u', 'chat', :tokens, :tokens, :tokens, :tokens, 'success', CURRENT_TIMESTAMP)"
        ),
        {"call_id": call_id, "tokens": tokens},
    )


def _token_values(url: str, call_id: str) -> tuple[object, ...]:
    scratch = create_engine(url)
    try:
        with scratch.connect() as connection:
            row = connection.execute(
                text(
                    "SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens "
                    "FROM usage_events WHERE call_id = :call_id"
                ),
                {"call_id": call_id},
            ).one()
            return tuple(row)
    finally:
        scratch.dispose()


def test_upgrade_allows_nulls_and_downgrade_fills_zero(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            _insert_event(connection, "legacy", tokens=7)
    finally:
        scratch.dispose()

    command.upgrade(config, REVISION)
    columns = _columns(fresh_database_url)
    for name in TOKEN_COLUMNS:
        assert columns[name]["nullable"] is True
        assert columns[name]["default"] is None
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            _insert_event(connection, "unknown", tokens=None)
    finally:
        scratch.dispose()
    assert _token_values(fresh_database_url, "unknown") == (None, None, None, None)
    assert _token_values(fresh_database_url, "legacy") == (7, 7, 7, 7)

    command.downgrade(config, PREVIOUS_REVISION)
    columns = _columns(fresh_database_url)
    for name in TOKEN_COLUMNS:
        assert columns[name]["nullable"] is False
        assert columns[name]["default"] is not None
    assert _token_values(fresh_database_url, "unknown") == (0, 0, 0, 0)
    assert _token_values(fresh_database_url, "legacy") == (7, 7, 7, 7)
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO usage_events (call_id, clerk_user_id, purpose, status, created_at) "
                    "VALUES ('defaulted', 'u', 'chat', 'success', CURRENT_TIMESTAMP)"
                )
            )
    finally:
        scratch.dispose()
    assert _token_values(fresh_database_url, "defaulted") == (0, 0, 0, 0)


def test_revision_matches_the_orm_models(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()

    assert [d for d in differences if "usage_events" in str(d)] == []


def test_sql_migration_matches_the_revision_and_is_idempotent(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, REVISION)
    expected = {
        name: (str(column["type"]), column["nullable"], column["default"])
        for name, column in _columns(fresh_database_url).items()
    }
    command.downgrade(config, PREVIOUS_REVISION)

    statements = _statements()
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            _insert_event(connection, "legacy", tokens=7)
        for _ in range(2):
            with scratch.begin() as connection:
                for statement in statements:
                    connection.execute(text(statement))
        with scratch.begin() as connection:
            _insert_event(connection, "unknown", tokens=None)
    finally:
        scratch.dispose()

    actual = {
        name: (str(column["type"]), column["nullable"], column["default"])
        for name, column in _columns(fresh_database_url).items()
    }
    assert actual == expected
    assert _token_values(fresh_database_url, "unknown") == (None, None, None, None)
    assert _token_values(fresh_database_url, "legacy") == (7, 7, 7, 7)
