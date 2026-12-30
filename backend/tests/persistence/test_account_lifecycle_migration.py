"""The account lifecycle Alembic revision upgrades, downgrades and matches the ORM and Data API SQL."""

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
REVISION = "f0a1b2c3d4e5"
PREVIOUS_REVISION = "e2f3a4b5c6d7"
SQL_FILE = BACKEND / "app" / "persistence" / "sql" / "0035_account_lifecycle.sql"
AFFECTED_TABLES = {"auth_users", "account_exports"}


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


def _tables(url: str) -> set[str]:
    scratch = create_engine(url)
    try:
        return set(inspect(scratch).get_table_names())
    finally:
        scratch.dispose()


def _columns(url: str, table: str) -> set[str]:
    scratch = create_engine(url)
    try:
        return {column["name"] for column in inspect(scratch).get_columns(table)}
    finally:
        scratch.dispose()


def test_revision_creates_and_drops_the_account_lifecycle_schema(fresh_database_url):
    config = _alembic_config()

    command.upgrade(config, REVISION)
    assert "account_exports" in _tables(fresh_database_url)
    assert {"deletion_requested_at", "deletion_purge_after", "session_version"} <= _columns(
        fresh_database_url, "auth_users"
    )

    command.downgrade(config, PREVIOUS_REVISION)
    assert "account_exports" not in _tables(fresh_database_url)
    assert not {"deletion_requested_at", "deletion_purge_after", "session_version"} & _columns(
        fresh_database_url, "auth_users"
    )

    command.upgrade(config, "head")
    assert "account_exports" in _tables(fresh_database_url)


def test_revision_matches_the_orm_models(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()

    affected = [d for d in differences if any(table in str(d) for table in AFFECTED_TABLES)]
    assert affected == []


def test_data_api_sql_twin_covers_the_same_lifecycle_schema():
    source = SQL_FILE.read_text(encoding="utf-8")
    assert "-- skiplec:statement" in source
    for contract in (
        "ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ",
        "ADD COLUMN IF NOT EXISTS deletion_purge_after TIMESTAMPTZ",
        "ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0",
        "CREATE TABLE IF NOT EXISTS account_exports",
        "ix_account_exports_user_created",
        "ix_users_deletion_purge_after",
    ):
        assert contract in source
    assert "DROP " not in source.upper()


def test_session_version_defaults_to_zero_and_purge_after_is_indexed(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO auth_users "
                    "(clerk_user_id, username, role, token_balance, created_at, updated_at) "
                    "VALUES ('user_default', 'acct_default', 'user', 0, now(), now())"
                )
            )
            version = connection.execute(
                text("SELECT session_version FROM auth_users WHERE clerk_user_id = 'user_default'")
            ).scalar_one()
        indexes = {index["name"] for index in inspect(scratch).get_indexes("auth_users")}
        export_indexes = {index["name"] for index in inspect(scratch).get_indexes("account_exports")}
    finally:
        scratch.dispose()

    assert version == 0
    assert "ix_auth_users_deletion_purge_after" in indexes
    assert {
        "ix_account_exports_task_id",
        "ix_account_exports_clerk_user_id",
        "ix_account_exports_created_at",
        "ix_account_exports_expires_at",
        "ix_account_exports_user_created",
    } <= export_indexes
