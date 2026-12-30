"""The knowledge-change undo table: Alembic revision, Data API SQL and ORM model agree."""

from __future__ import annotations

import uuid
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlmodel import SQLModel

from alembic import command
from app.core.config import settings
from app.core.db import engine
from app.persistence.migrations import _statements
from tests.learning.conftest import scratch_data_api_database

BACKEND = Path(__file__).parents[2]
PREVIOUS_REVISION = "c5e1a7d3f9b2"
COLUMNS = {
    "id",
    "clerk_user_id",
    "kind",
    "name",
    "payload",
    "writer_type",
    "writer_id",
    "run_id",
    "group_id",
    "deleted_at",
}
INDEX = "ix_knowledge_changes_user_kind_deleted"
DATA_API_SQL = BACKEND / "app" / "persistence" / "sql" / "0066_knowledge_changes.sql"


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


def _describe(target_engine) -> dict[str, object]:
    inspector = inspect(target_engine)
    return {
        "columns": [
            (
                column["name"],
                str(column["type"]).upper(),
                column["nullable"],
                column["default"],
            )
            for column in inspector.get_columns("knowledge_changes")
        ],
        "primary_key": inspector.get_pk_constraint("knowledge_changes")["constrained_columns"],
        "checks": sorted(
            (constraint["name"], " ".join(constraint["sqltext"].split()))
            for constraint in inspector.get_check_constraints("knowledge_changes")
        ),
        "indexes": sorted(
            (index["name"], tuple(index["column_names"]))
            for index in inspector.get_indexes("knowledge_changes")
            if index["name"] == INDEX
        ),
    }


def test_revision_creates_and_drops_the_change_table(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, "head")
    scratch = create_engine(fresh_database_url)
    try:
        inspector = inspect(scratch)
        assert "knowledge_changes" in inspector.get_table_names()
        assert COLUMNS == {column["name"] for column in inspector.get_columns("knowledge_changes")}
        assert inspector.get_pk_constraint("knowledge_changes")["constrained_columns"] == ["id"]
        foreign_keys = inspector.get_foreign_keys("knowledge_changes")
        assert [
            (
                tuple(fk["constrained_columns"]),
                fk["referred_table"],
                tuple(fk["referred_columns"]),
                fk["options"].get("ondelete"),
            )
            for fk in foreign_keys
        ] == [(("clerk_user_id",), "auth_users", ("clerk_user_id",), "CASCADE")]
        indexes = {index["name"]: index["column_names"] for index in inspector.get_indexes("knowledge_changes")}
        assert indexes.get(INDEX) == ["clerk_user_id", "kind", "deleted_at"]
    finally:
        scratch.dispose()

    command.downgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        assert "knowledge_changes" not in inspect(scratch).get_table_names()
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
    assert [difference for difference in differences if "knowledge_changes" in str(difference)] == []


def test_revision_and_data_api_sql_describe_the_same_table(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    schema = f"changes_{uuid.uuid4().hex[:8]}"
    try:
        alembic_table = _describe(scratch)
        with scratch.begin() as connection:
            connection.execute(text(f"CREATE SCHEMA {schema}"))
            connection.execute(text(f"SET LOCAL search_path TO {schema}"))
            for statement in _statements(DATA_API_SQL.read_text(encoding="utf-8")):
                connection.execute(text(statement))
        data_api_engine = create_engine(fresh_database_url, connect_args={"options": f"-csearch_path={schema}"})
        try:
            data_api_table = _describe(data_api_engine)
        finally:
            data_api_engine.dispose()
    finally:
        scratch.dispose()
    assert data_api_table == alembic_table


def test_data_api_sql_creates_the_orm_columns():
    table = SQLModel.metadata.tables["knowledge_changes"]
    with scratch_data_api_database(DATA_API_SQL) as database:
        columns = {
            column["name"]: column["nullable"]
            for column in inspect(database._engine).get_columns("knowledge_changes")
        }
    assert columns == {column.name: column.nullable for column in table.columns}


def test_revision_rejects_invalid_values_and_cascades_user_deletion(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at)"
                    " VALUES ('user-1', 'user-1', 'user', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO knowledge_changes (id, clerk_user_id, kind, name, payload)"
                    " VALUES ('change-1', 'user-1', 'edit', 'Entropy', '{}')"
                )
            )
            invalid_rows = (
                "('change-2', 'user-1', 'rename', 'Entropy', '{}', NULL)",
                "('change-3', 'user-1', 'edit', 'Entropy', '{}', 'agent')",
            )
            for values in invalid_rows:
                with pytest.raises(IntegrityError):
                    with connection.begin_nested():
                        connection.execute(
                            text(
                                "INSERT INTO knowledge_changes"
                                " (id, clerk_user_id, kind, name, payload, writer_type) VALUES " + values
                            )
                        )
            connection.execute(text("DELETE FROM auth_users WHERE clerk_user_id = 'user-1'"))
            assert connection.execute(text("SELECT count(*) FROM knowledge_changes")).scalar_one() == 0
    finally:
        scratch.dispose()


def test_data_api_sql_rejects_invalid_kind_and_writer_type():
    with scratch_data_api_database(DATA_API_SQL) as database:
        with database.transaction() as transaction:
            transaction.execute(
                "INSERT INTO knowledge_changes (id, clerk_user_id, kind, name, payload)"
                " VALUES ('change-1', 'user-1', 'merge', 'a → b', '{}')",
                {},
            )
        invalid_rows = (
            ("bad-kind", "rename", None),
            ("bad-writer", "edit", "agent"),
        )
        for change_id, kind, writer_type in invalid_rows:
            with pytest.raises(IntegrityError):
                with database.transaction() as transaction:
                    transaction.execute(
                        "INSERT INTO knowledge_changes"
                        " (id, clerk_user_id, kind, name, payload, writer_type)"
                        " VALUES (:change_id, 'user-1', :kind, 'a → b', '{}', :writer_type)",
                        {"change_id": change_id, "kind": kind, "writer_type": writer_type},
                    )
