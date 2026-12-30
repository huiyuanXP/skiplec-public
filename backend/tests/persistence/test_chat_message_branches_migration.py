"""The chat-message branch migration turns older conversations into a linear chain, once, on both backends."""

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
from app.core.db_models import ChatMessage
from app.persistence.migrations import _statements
from tests.learning.conftest import scratch_data_api_database

BACKEND = Path(__file__).parents[2]
SQL_DIRECTORY = BACKEND / "app" / "persistence" / "sql"
PREVIOUS_REVISION = "a9b8c7d6e5f4"
BRANCH_MIGRATION = SQL_DIRECTORY / "0028_chat_message_branches.sql"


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


def _seed_conversation(connection, conversation_id: str, user_id: str, *, auth_table: bool = True) -> None:
    if auth_table:
        connection.execute(
            text(
                "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                "VALUES (:user_id, :username, 'user', 0, NOW(), NOW())"
            ),
            {"user_id": user_id, "username": user_id},
        )
    connection.execute(
        text(
            "INSERT INTO chat_conversations (id, clerk_user_id, title, created_at, updated_at) "
            "VALUES (:id, :user_id, 'Legacy', NOW(), NOW())"
        ),
        {"id": conversation_id, "user_id": user_id},
    )


def _insert_message(
    connection, message_id: str, conversation_id: str, user_id: str, offset: int, *, parent_id: str | None = None
) -> None:
    parameters = {
        "id": message_id,
        "conversation_id": conversation_id,
        "user_id": user_id,
        "content": message_id,
        "offset": offset,
    }
    if parent_id is None:
        connection.execute(
            text(
                "INSERT INTO chat_messages (id, conversation_id, clerk_user_id, role, content, created_at) "
                "VALUES (:id, :conversation_id, :user_id, 'user', :content, "
                "NOW() + (:offset * INTERVAL '1 second'))"
            ),
            parameters,
        )
        return
    connection.execute(
        text(
            "INSERT INTO chat_messages (id, conversation_id, clerk_user_id, role, content, parent_id, created_at) "
            "VALUES (:id, :conversation_id, :user_id, 'user', :content, :parent_id, "
            "NOW() + (:offset * INTERVAL '1 second'))"
        ),
        {**parameters, "parent_id": parent_id},
    )


def test_branch_migration_builds_the_parent_index_before_backfilling():
    statements = _statements(BRANCH_MIGRATION.read_text(encoding="utf-8"))
    index_at = next(index for index, statement in enumerate(statements) if "CREATE INDEX" in statement)
    backfill_at = next(index for index, statement in enumerate(statements) if "UPDATE chat_messages" in statement)

    assert index_at < backfill_at


def test_alembic_backfills_old_conversations_and_can_be_reverted(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            _seed_conversation(connection, "legacy-conv", "legacy-user")
            for index, message_id in enumerate(("m1", "m2", "m3")):
                _insert_message(connection, message_id, "legacy-conv", "legacy-user", index)
        command.upgrade(config, "head")

        with scratch.connect() as connection:
            legacy = dict(
                connection.execute(
                    text("SELECT id, parent_id FROM chat_messages WHERE conversation_id = 'legacy-conv'")
                ).all()
            )
        assert legacy == {"m1": None, "m2": "m1", "m3": "m2"}
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
            columns = {column["name"] for column in inspect(connection).get_columns("chat_messages")}
        assert [d for d in differences if "chat_messages" in str(d)] == []
        assert "parent_id" in columns

        command.downgrade(config, PREVIOUS_REVISION)
        with scratch.connect() as connection:
            columns = {column["name"] for column in inspect(connection).get_columns("chat_messages")}
        assert "parent_id" not in columns
        assert ChatMessage.__table__.c.parent_id is not None
    finally:
        scratch.dispose()


def test_data_api_branch_migration_migrates_legacy_conversations_once_and_spares_branches():
    base = (
        SQL_DIRECTORY / "0007_chat_conversations.sql",
        SQL_DIRECTORY / "0017_chat_conversation_model.sql",
        SQL_DIRECTORY / "0023_chat_conversation_trash.sql",
    )
    with scratch_data_api_database(*base) as database:
        with database._engine.begin() as connection:
            _seed_conversation(connection, "legacy-conv", "legacy-user", auth_table=False)
            for index, message_id in enumerate(("m1", "m2", "m3")):
                _insert_message(connection, message_id, "legacy-conv", "legacy-user", index)
            _seed_conversation(connection, "branched-conv", "branched-user", auth_table=False)
            _insert_message(connection, "q1", "branched-conv", "branched-user", 0)
            statements = _statements(BRANCH_MIGRATION.read_text(encoding="utf-8"))
            for statement in statements:
                connection.execute(text(statement))

            _insert_message(connection, "a1", "branched-conv", "branched-user", 1, parent_id="q1")
            _insert_message(connection, "a2", "branched-conv", "branched-user", 2, parent_id="q1")
            _seed_conversation(connection, "late-conv", "late-user", auth_table=False)
            _insert_message(connection, "l1", "late-conv", "late-user", 0)
            _insert_message(connection, "l2", "late-conv", "late-user", 1)
            for statement in statements:
                connection.execute(text(statement))
            legacy = dict(
                connection.execute(text("SELECT id, parent_id FROM chat_messages WHERE conversation_id = 'legacy-conv'")).all()
            )
            branched = dict(
                connection.execute(text("SELECT id, parent_id FROM chat_messages WHERE conversation_id = 'branched-conv'")).all()
            )
            late = dict(
                connection.execute(text("SELECT id, parent_id FROM chat_messages WHERE conversation_id = 'late-conv'")).all()
            )
    assert legacy == {"m1": None, "m2": "m1", "m3": "m2"}
    assert branched == {"q1": None, "a1": "q1", "a2": "q1"}
    assert late == {"l1": None, "l2": "l1"}


def test_data_api_branch_migration_backfills_all_legacy_null_parents_including_mixed_conversations():
    base = (
        SQL_DIRECTORY / "0007_chat_conversations.sql",
        SQL_DIRECTORY / "0017_chat_conversation_model.sql",
        SQL_DIRECTORY / "0023_chat_conversation_trash.sql",
    )
    with scratch_data_api_database(*base) as database:
        with database._engine.begin() as connection:
            connection.execute(text("ALTER TABLE chat_messages ADD COLUMN parent_id TEXT"))
            _seed_conversation(connection, "null-conv", "u1", auth_table=False)
            for index, message_id in enumerate(("n1", "n2", "n3")):
                _insert_message(connection, message_id, "null-conv", "u1", index)
            _seed_conversation(connection, "mixed-conv", "u2", auth_table=False)
            for index, message_id in enumerate(("m1", "m2", "m3", "m4")):
                _insert_message(connection, message_id, "mixed-conv", "u2", index)
            _insert_message(connection, "m5", "mixed-conv", "u2", 4, parent_id="m4")
            _insert_message(connection, "m6", "mixed-conv", "u2", 5, parent_id="m5")
            for statement in _statements(BRANCH_MIGRATION.read_text(encoding="utf-8")):
                connection.execute(text(statement))
            null_rows = dict(
                connection.execute(text("SELECT id, parent_id FROM chat_messages WHERE conversation_id = 'null-conv'")).all()
            )
            mixed_rows = dict(
                connection.execute(text("SELECT id, parent_id FROM chat_messages WHERE conversation_id = 'mixed-conv'")).all()
            )
    assert null_rows == {"n1": None, "n2": "n1", "n3": "n2"}
    assert mixed_rows == {"m1": None, "m2": "m1", "m3": "m2", "m4": "m3", "m5": "m4", "m6": "m5"}
