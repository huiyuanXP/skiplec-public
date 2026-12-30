"""The folder-kind Alembic revision upgrades existing rows and removes paper folders on downgrade."""

from __future__ import annotations

from pathlib import Path
from uuid import uuid4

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

BACKEND = Path(__file__).parents[2]
PREVIOUS_REVISION = "d5f1a8c3e7b2"


SQL_FILE = BACKEND / "app/persistence/sql/0065_folder_kind.sql"


@pytest.fixture
def fresh_database_url(monkeypatch):
    if engine.dialect.name != "postgresql":
        pytest.skip("Alembic history is exercised on PostgreSQL")
    name = f"test_folder_kind_{uuid4().hex[:10]}"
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


def _columns(url: str, table: str) -> set[str]:
    scratch = create_engine(url)
    try:
        return {c["name"] for c in inspect(scratch).get_columns(table)}
    finally:
        scratch.dispose()


def _seed_existing_folder(url: str) -> None:
    scratch = create_engine(url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                    "VALUES ('u', 'u', 'user', 0, now(), now())"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO note_folders (id, clerk_user_id, name, sort_order, is_collapsed, created_at, updated_at) "
                    "VALUES ('existing-folder', 'u', 'Existing', 0, false, now(), now())"
                )
            )
    finally:
        scratch.dispose()


def test_upgrade_keeps_existing_rows_as_note_folders_and_downgrade_drops_paper_folders(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    _seed_existing_folder(fresh_database_url)

    command.upgrade(config, "head")
    assert {"kind", "version"} <= _columns(fresh_database_url, "note_folders")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            existing = connection.execute(
                text("SELECT kind, version FROM note_folders WHERE id = 'existing-folder'")
            ).one()
            assert tuple(existing) == ("note", 1)
            checks = {c["name"] for c in inspect(connection).get_check_constraints("note_folders")}
            assert "ck_note_folders_kind" in checks
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO note_folders (id, clerk_user_id, name, kind, version, created_at, updated_at) "
                    "VALUES ('paper-folder', 'u', 'Thesis', 'paper', 1, now(), now())"
                )
            )
        with pytest.raises(IntegrityError), scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO note_folders (id, clerk_user_id, name, kind, created_at, updated_at) "
                    "VALUES ('bad-folder', 'u', 'Bad', 'other', now(), now())"
                )
            )
    finally:
        scratch.dispose()

    command.downgrade(config, PREVIOUS_REVISION)
    assert not {"kind", "version"} & _columns(fresh_database_url, "note_folders")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            rows = connection.execute(text("SELECT id FROM note_folders ORDER BY id")).scalars().all()
            assert rows == ["existing-folder"]
    finally:
        scratch.dispose()

    command.upgrade(config, "head")
    assert {"kind", "version"} <= _columns(fresh_database_url, "note_folders")


def test_revision_matches_the_orm_models(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()

    folder_differences = [
        d for d in differences if "note_folders" in str(d) and ("kind" in str(d) or "version" in str(d))
    ]
    assert folder_differences == []


def test_data_api_sql_and_alembic_define_the_same_folder_kind_columns():
    sql = " ".join(SQL_FILE.read_text().split())

    assert "ALTER TABLE note_folders ADD COLUMN IF NOT EXISTS kind VARCHAR(16) NOT NULL DEFAULT 'note'" in sql
    assert "ALTER TABLE note_folders ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1" in sql
    assert "ADD CONSTRAINT ck_note_folders_kind CHECK (kind IN ('note', 'paper'))" in sql
