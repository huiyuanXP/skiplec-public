"""The card-import receipt table: Alembic revision and Data API SQL agree with the ORM model."""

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
from app.persistence.migrations import _statements
from tests.learning.conftest import scratch_data_api_database

BACKEND = Path(__file__).parents[2]
PREVIOUS_REVISION = "c8e4d7b2a5f9"
COLUMNS = {"clerk_user_id", "import_id", "request_digest", "result", "created_at"}
DATA_API_SQL = BACKEND / "app" / "persistence" / "sql" / "0064_knowledge_imports.sql"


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


def test_revision_creates_and_drops_the_import_table(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, "head")
    scratch = create_engine(fresh_database_url)
    try:
        inspector = inspect(scratch)
        assert "knowledge_imports" in inspector.get_table_names()
        assert COLUMNS == {column["name"] for column in inspector.get_columns("knowledge_imports")}
        assert inspector.get_pk_constraint("knowledge_imports")["constrained_columns"] == [
            "clerk_user_id",
            "import_id",
        ]
        foreign_keys = inspector.get_foreign_keys("knowledge_imports")
        assert [
            (
                tuple(fk["constrained_columns"]),
                fk["referred_table"],
                tuple(fk["referred_columns"]),
                fk["options"].get("ondelete"),
            )
            for fk in foreign_keys
        ] == [(("clerk_user_id",), "auth_users", ("clerk_user_id",), "CASCADE")]
    finally:
        scratch.dispose()

    command.downgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        assert "knowledge_imports" not in inspect(scratch).get_table_names()
    finally:
        scratch.dispose()
    command.upgrade(config, "head")


def test_revision_matches_the_orm_model(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()
    assert [difference for difference in differences if "knowledge_imports" in str(difference)] == []


def test_data_api_sql_defines_the_same_table():
    sql = DATA_API_SQL.read_text(encoding="utf-8")
    statements = _statements(sql)
    assert len(statements) == 1
    table_sql = statements[0].split("CREATE TABLE IF NOT EXISTS knowledge_imports", 1)[1].split(";", 1)[0]
    for column in COLUMNS:
        assert column in table_sql
    assert "request_digest TEXT NOT NULL" in table_sql
    assert "result TEXT NOT NULL" in table_sql
    assert "created_at TIMESTAMPTZ NOT NULL" in table_sql
    assert "PRIMARY KEY (clerk_user_id, import_id)" in table_sql


def test_data_api_sql_creates_the_orm_columns():
    table = SQLModel.metadata.tables["knowledge_imports"]
    with scratch_data_api_database(DATA_API_SQL) as database:
        columns = {
            column["name"]: column["nullable"]
            for column in inspect(database._engine).get_columns("knowledge_imports")
        }
    assert columns == {column.name: column.nullable for column in table.columns}
