"""The chat-conversation `model` column exists in the Alembic history, the ORM and the Data API SQL alike."""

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
from app.core.db_models import ChatConversation
from tests.notes.data_api_scratch import scratch_database

BACKEND = Path(__file__).parents[2]
REVISION = "e0d1c2b3a495"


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


def _conversation_columns(url: str) -> set[str]:
    scratch = create_engine(url)
    try:
        return {column["name"] for column in inspect(scratch).get_columns("chat_conversations")}
    finally:
        scratch.dispose()


def test_revision_adds_and_drops_the_model_column(fresh_database_url):
    config = _alembic_config()

    command.upgrade(config, "head")
    assert "model" in _conversation_columns(fresh_database_url)

    command.downgrade(config, f"{REVISION}-1")
    assert "model" not in _conversation_columns(fresh_database_url)

    command.upgrade(config, "head")
    assert "model" in _conversation_columns(fresh_database_url)


def test_revision_matches_the_orm_models(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()

    assert [d for d in differences if "chat_conversations" in str(d)] == []


def test_data_api_sql_creates_the_same_conversation_columns_as_the_orm():
    with scratch_database("test_chat_conversation_columns", "chat_conversations") as database:
        with database.transaction() as transaction:
            rows = transaction.query(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name = 'chat_conversations' AND table_schema = current_schema()"
            )

    assert {row["column_name"] for row in rows} == set(ChatConversation.__table__.columns.keys())
