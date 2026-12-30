"""Artifacts migration: the unique-version constraint, status check and head cascade."""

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
REVISION = "f1a2b3c4d5e6"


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

    assert [d for d in differences if "artifacts" in str(d) or "artifact_heads" in str(d)] == []


def test_unique_version_constraint_and_status_check(fresh_database_url):
    command.upgrade(_alembic_config(), REVISION)
    scratch = create_engine(fresh_database_url)
    insert = text(
        "INSERT INTO artifacts (id, workspace, kind, key, version, schema_version, status, created_at, updated_at) "
        "VALUES (:id, 'users/u/tasks/t', 'note.outline', 'outline', 1, 1, :status, now(), now())"
    )
    try:
        with scratch.begin() as connection:
            connection.execute(insert, {"id": "a1", "status": "accepted"})
        with pytest.raises(Exception, match="uq_artifacts_workspace_kind_key_version"), scratch.begin() as connection:
            connection.execute(insert, {"id": "a2", "status": "accepted"})
        with pytest.raises(Exception, match="artifacts_status_check"), scratch.begin() as connection:
            connection.execute(insert, {"id": "a3", "status": "bogus"})
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO artifact_heads (workspace, kind, key, artifact_id, version, updated_at) "
                    "VALUES ('users/u/tasks/t', 'note.outline', 'outline', 'a1', 1, now())"
                )
            )
        with scratch.begin() as connection:
            connection.execute(text("DELETE FROM artifacts WHERE id = 'a1'"))
            remaining = connection.execute(text("SELECT count(*) FROM artifact_heads")).scalar_one()
        assert remaining == 0
    finally:
        scratch.dispose()
