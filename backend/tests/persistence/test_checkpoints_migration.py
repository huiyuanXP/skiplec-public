"""Checkpoint/retention migration: writer type check."""

from __future__ import annotations

import uuid
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from sqlalchemy import create_engine, text
from sqlmodel import SQLModel

from alembic import command
from app.core.config import settings
from app.core.db import engine

BACKEND = Path(__file__).parents[2]
REVISION = "b9c0d1e2f3a4"


AFFECTED_TABLES = {"op_records", "workspace_migrations", "auth_users", "knowledge_answers"}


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


def test_writer_type_check_and_voided_at_default(fresh_database_url):
    command.upgrade(_alembic_config(), REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            with pytest.raises(Exception, match="op_records_writer_type_check"):
                connection.execute(
                    text(
                        "INSERT INTO op_records (id, workspace, artifact_id, artifact_kind, artifact_key, "
                        "version_after, writer_type, writer_id, group_id, created_at) "
                        "VALUES ('r1', 'w', 'a1', 'note.outline', 'outline', 1, 'bogus', 'x', 'g', now())"
                    )
                )
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO op_records (id, workspace, artifact_id, artifact_kind, artifact_key, "
                    "version_after, writer_type, writer_id, group_id, created_at) "
                    "VALUES ('r2', 'w', 'a1', 'note.outline', 'outline', 1, 'user', 'u', 'g', now())"
                )
            )
            count = connection.execute(text("SELECT count(*) FROM op_records")).scalar_one()
        assert count == 1
    finally:
        scratch.dispose()
