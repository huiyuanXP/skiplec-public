"""The trash Alembic revision stores one trash entry per note and existing user."""

from __future__ import annotations

import uuid
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError
from sqlmodel import SQLModel

from alembic import command
from app.core.config import settings
from app.core.db import engine

BACKEND = Path(__file__).parents[2]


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

    trash_differences = [
        d for d in differences if "note_trash" in str(d) or "study_branch_trash" in str(d) or "artifact_trash" in str(d) or "deleted_at" in str(d)
    ]
    assert trash_differences == []


def test_a_note_can_be_trashed_once_per_user_and_only_for_an_existing_user(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    insert = text("INSERT INTO note_trash (clerk_user_id, task_id, deleted_at) VALUES (:user, :task, now())")
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                    "VALUES ('u', 'u', 'user', 0, now(), now())"
                )
            )
            connection.execute(insert, {"user": "u", "task": "welcome"})
        with pytest.raises(IntegrityError), scratch.begin() as connection:
            connection.execute(insert, {"user": "u", "task": "welcome"})
        with pytest.raises(IntegrityError), scratch.begin() as connection:
            connection.execute(insert, {"user": "nobody", "task": "welcome"})
    finally:
        scratch.dispose()


def test_data_api_sql_and_alembic_define_the_same_trash_columns():
    sql = (BACKEND / "app" / "persistence" / "sql" / "0020_trash.sql").read_text()

    assert "ALTER TABLE note_folders ADD COLUMN IF NOT EXISTS deleted_at" in sql
    assert "ALTER TABLE courses ADD COLUMN IF NOT EXISTS deleted_at" in sql
    for column in ("clerk_user_id", "task_id", "deleted_at"):
        assert column in sql.split("CREATE TABLE IF NOT EXISTS note_trash", 1)[1]
