"""The widened chat conversation `note_id` column matches the ORM, drops its btree index and keeps existing rows."""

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
from app.core.db_models import MAX_CONVERSATION_NOTE_ID_LENGTH

BACKEND = Path(__file__).parents[2]
PREVIOUS_REVISION = "b9c0d1e2f3a4"
NOTE_ID_INDEX = "ix_chat_conversations_note_id"
MAX_MULTIBYTE_NOTE_ID = "".join(chr(0x20000 + index) for index in range(MAX_CONVERSATION_NOTE_ID_LENGTH))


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


def _note_id_schema(url: str) -> tuple[dict, set[str]]:
    scratch = create_engine(url)
    try:
        inspector = inspect(scratch)
        column = {column["name"]: column for column in inspector.get_columns("chat_conversations")}["note_id"]
        indexes = {index["name"] for index in inspector.get_indexes("chat_conversations")}
        return column, indexes
    finally:
        scratch.dispose()


def test_migration_widens_note_id_and_drops_its_index_then_reverts(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                    "VALUES ('note-user', 'note-user-name', 'user', 0, NOW(), NOW())"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO chat_conversations "
                    "(id, clerk_user_id, title, note_id, created_at, updated_at) "
                    "VALUES ('short-conv', 'note-user', 'Short', 'note-1', NOW(), NOW())"
                )
            )
    finally:
        scratch.dispose()
    previous_column, previous_indexes = _note_id_schema(fresh_database_url)
    assert previous_column["type"].length == 64
    assert NOTE_ID_INDEX in previous_indexes

    command.upgrade(config, "head")
    column, indexes = _note_id_schema(fresh_database_url)
    assert column["type"].length == MAX_CONVERSATION_NOTE_ID_LENGTH
    assert column["nullable"] is True
    assert NOTE_ID_INDEX not in indexes

    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            transaction = connection.begin()
            connection.execute(
                text(
                    "INSERT INTO chat_conversations "
                    "(id, clerk_user_id, title, note_id, created_at, updated_at) "
                    "VALUES ('long-conv', 'note-user', 'Long', :note_id, NOW(), NOW())"
                ),
                {"note_id": MAX_MULTIBYTE_NOTE_ID},
            )
            stored = connection.execute(
                text("SELECT note_id FROM chat_conversations WHERE id = 'long-conv'")
            ).scalar_one()
            transaction.rollback()
        with scratch.connect() as connection:
            short = connection.execute(
                text("SELECT note_id FROM chat_conversations WHERE id = 'short-conv'")
            ).scalar_one()
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()
    assert stored == MAX_MULTIBYTE_NOTE_ID
    assert short == "note-1"
    assert [d for d in differences if "chat_conversations" in str(d)] == []

    command.downgrade(config, PREVIOUS_REVISION)
    restored_column, restored_indexes = _note_id_schema(fresh_database_url)
    assert restored_column["type"].length == 64
    assert NOTE_ID_INDEX in restored_indexes
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            short = connection.execute(
                text("SELECT note_id FROM chat_conversations WHERE id = 'short-conv'")
            ).scalar_one()
    finally:
        scratch.dispose()
    assert short == "note-1"
