"""The translation-attempts Alembic revision and the Data API SQL define the same table."""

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
PREVIOUS_REVISION = "a7d3c9e1f482"
COLUMNS = {"attempt_key", "attempt_id", "failure", "outcome", "started_at"}
DATA_API_SQL = BACKEND / "app" / "persistence" / "sql" / "0050_translation_attempts.sql"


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


def test_revision_creates_and_drops_the_attempt_table(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, "head")
    scratch = create_engine(fresh_database_url)
    try:
        inspector = inspect(scratch)
        assert "translation_attempts" in inspector.get_table_names()
        assert COLUMNS == {column["name"] for column in inspector.get_columns("translation_attempts")}
        assert inspector.get_pk_constraint("translation_attempts")["constrained_columns"] == ["attempt_key"]
    finally:
        scratch.dispose()

    command.downgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        assert "translation_attempts" not in inspect(scratch).get_table_names()
    finally:
        scratch.dispose()
    command.upgrade(config, "head")


def test_revision_matches_the_orm_models(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()
    attempt_differences = [diff for diff in differences if "translation_attempts" in str(diff)]
    assert attempt_differences == []


def test_data_api_sql_defines_the_same_table():
    sql = DATA_API_SQL.read_text(encoding="utf-8")
    table_sql = sql.split("CREATE TABLE IF NOT EXISTS translation_attempts", 1)[1].split(";", 1)[0]
    for column in COLUMNS:
        assert column in table_sql
    assert "outcome TEXT," in table_sql
    assert "attempt_key VARCHAR(64) PRIMARY KEY" in table_sql
    assert "CREATE INDEX IF NOT EXISTS ix_translation_attempts_started_at" in sql
