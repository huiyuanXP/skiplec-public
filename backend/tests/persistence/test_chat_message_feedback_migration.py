"""The chat-message feedback migration adds the rating and reason columns on both backends."""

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
PREVIOUS_REVISION = "a6b7c8d9e0f1"
FEEDBACK_MIGRATION = SQL_DIRECTORY / "0029_chat_message_feedback.sql"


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


def test_alembic_adds_feedback_columns_and_can_be_reverted(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        command.upgrade(config, "head")
        with scratch.connect() as connection:
            columns = {column["name"] for column in inspect(connection).get_columns("chat_messages")}
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
        assert {"feedback_rating", "feedback_reason"} <= columns
        assert [d for d in differences if "chat_messages" in str(d)] == []

        command.downgrade(config, PREVIOUS_REVISION)
        with scratch.connect() as connection:
            columns = {column["name"] for column in inspect(connection).get_columns("chat_messages")}
        assert "feedback_rating" not in columns
        assert "feedback_reason" not in columns
        assert ChatMessage.__table__.c.feedback_rating is not None
        assert ChatMessage.__table__.c.feedback_reason is not None
    finally:
        scratch.dispose()


def test_data_api_feedback_migration_is_idempotent():
    base = (
        SQL_DIRECTORY / "0007_chat_conversations.sql",
        SQL_DIRECTORY / "0017_chat_conversation_model.sql",
        SQL_DIRECTORY / "0023_chat_conversation_trash.sql",
        SQL_DIRECTORY / "0028_chat_message_branches.sql",
    )
    with scratch_data_api_database(*base) as database:
        with database._engine.begin() as connection:
            statements = _statements(FEEDBACK_MIGRATION.read_text(encoding="utf-8"))
            for _ in range(2):
                for statement in statements:
                    connection.execute(text(statement))
            connection.execute(
                text(
                    "INSERT INTO chat_conversations (id, clerk_user_id, title, created_at, updated_at) "
                    "VALUES ('feedback-conv', 'feedback-user', 'Feedback', NOW(), NOW())"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO chat_messages "
                    "(id, conversation_id, clerk_user_id, role, content, parent_id, created_at) "
                    "VALUES ('feedback-msg', 'feedback-conv', 'feedback-user', 'assistant', 'Answer', NULL, NOW())"
                )
            )
            connection.execute(
                text(
                    "UPDATE chat_messages SET feedback_rating = 'up', feedback_reason = 'Clear' "
                    "WHERE id = 'feedback-msg'"
                )
            )
        with database._engine.connect() as connection:
            row = connection.execute(
                text("SELECT feedback_rating, feedback_reason FROM chat_messages WHERE id = 'feedback-msg'")
            ).one()
        assert tuple(row) == ("up", "Clear")
