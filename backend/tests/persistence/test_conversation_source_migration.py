"""Migration 0067 backfills a conversation's model source from messages or the user's endpoints."""

from __future__ import annotations

import json
import uuid
from pathlib import Path

import pytest
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text

from alembic import command
from app.core.config import settings
from app.core.db import engine
from app.persistence.migrations import _statements
from tests.learning.conftest import scratch_data_api_database

BACKEND = Path(__file__).parents[2]
SQL_DIRECTORY = BACKEND / "app" / "persistence" / "sql"
PREVIOUS_REVISION = "b6e2c4d8f1a3"
DATA_API_SQL = SQL_DIRECTORY / "0067_conversation_model_source.sql"
BASE_MIGRATIONS = tuple(
    SQL_DIRECTORY / name
    for name in (
        "0007_chat_conversations.sql",
        "0008_llm_provider_configs.sql",
        "0017_chat_conversation_model.sql",
        "0018_provider_enabled_order.sql",
        "0023_chat_conversation_trash.sql",
        "0030_platform_provider_config.sql",
        "0031_llm_provider_model_ids_nullable.sql",
        "0057_user_managed_endpoints.sql",
    )
)
USER = "source-user"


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


def _seed(connection, *, with_auth: bool) -> None:
    if with_auth:
        connection.execute(
            text(
                "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at)"
                " VALUES (:user, :user, 'user', 0, NOW(), NOW())"
            ),
            {"user": USER},
        )

    def endpoint(
        endpoint_id: str,
        model_ids: list[str] | None,
        *,
        is_active: bool = False,
        sort_order: int | None = None,
        deleted: bool = False,
        age: int = 0,
    ) -> None:
        connection.execute(
            text("""
                INSERT INTO llm_provider_configs
                  (id, clerk_user_id, provider_id, display_name, driver, base_url, models_url, api_key,
                   default_model, model_ids, is_active, enabled, sort_order, deleted_at, created_at, updated_at)
                VALUES
                  (:id, :user, :endpoint_id, :endpoint_id, 'openai_chat', '', '', '', '',
                   CAST(:model_ids AS jsonb), :is_active, TRUE, :sort_order,
                   CASE WHEN :deleted THEN NOW() ELSE NULL END,
                   NOW() - :age * INTERVAL '1 day', NOW())
            """),
            {
                "id": f"{USER}-{endpoint_id}",
                "user": USER,
                "endpoint_id": endpoint_id,
                "model_ids": json.dumps(model_ids) if model_ids is not None else None,
                "is_active": is_active,
                "sort_order": sort_order,
                "deleted": deleted,
                "age": age,
            },
        )

    endpoint("default_ep", ["shared"], is_active=True, age=3)
    endpoint("second_ep", ["shared", "only-second"], age=2)
    endpoint("third_ep", ["only-second"], age=1)
    endpoint("trashed_ep", ["ghost-model"], deleted=True)

    def conversation(conversation_id: str, model: str | None) -> None:
        connection.execute(
            text(
                "INSERT INTO chat_conversations (id, clerk_user_id, title, model, created_at, updated_at)"
                " VALUES (:id, :user, 'Chat', :model, NOW(), NOW())"
            ),
            {"id": conversation_id, "user": USER, "model": model},
        )

    def message(
        message_id: str,
        conversation_id: str,
        model: str | None,
        provider: str | None,
        offset: int,
    ) -> None:
        connection.execute(
            text(
                "INSERT INTO chat_messages"
                " (id, conversation_id, clerk_user_id, role, content, model, provider, created_at)"
                " VALUES (:id, :conversation_id, :user, 'assistant', :content, :model, :provider,"
                " NOW() + :offset * INTERVAL '1 second')"
            ),
            {
                "id": message_id,
                "conversation_id": conversation_id,
                "user": USER,
                "content": message_id,
                "model": model,
                "provider": provider,
                "offset": offset,
            },
        )

    conversation("conv-message", "shared")
    message("m1", "conv-message", "shared", "second_ep", 0)
    message("m2", "conv-message", "other", "default_ep", 1)
    message("m3", "conv-message", "shared", "", 2)

    conversation("conv-default", "shared")
    message("m4", "conv-default", "shared", None, 0)

    conversation("conv-list", "only-second")
    message("m5", "conv-list", "only-second", None, 0)

    conversation("conv-missing", "unknown")
    message("m6", "conv-missing", "unknown", None, 0)

    conversation("conv-no-model", None)
    message("m7", "conv-no-model", None, "default_ep", 0)


def _model_snapshot(connection) -> tuple[dict[str, str | None], list[tuple[str, int]]]:
    rows = connection.execute(text("SELECT id, model FROM chat_conversations ORDER BY id")).all()
    counts = connection.execute(
        text("SELECT conversation_id, count(*) FROM chat_messages GROUP BY conversation_id ORDER BY conversation_id")
    ).all()
    return {row[0]: row[1] for row in rows}, [(row[0], row[1]) for row in counts]


def _source_snapshot(connection) -> tuple[dict[str, tuple[str | None, str | None, str | None]], list[tuple[str, int]]]:
    rows = connection.execute(
        text("SELECT id, model, provider, thinking FROM chat_conversations ORDER BY id")
    ).all()
    counts = connection.execute(
        text("SELECT conversation_id, count(*) FROM chat_messages GROUP BY conversation_id ORDER BY conversation_id")
    ).all()
    return {row[0]: (row[1], row[2], row[3]) for row in rows}, [(row[0], row[1]) for row in counts]


EXPECTED_PROVIDERS = {
    "conv-default": "default_ep",
    "conv-list": "second_ep",
    "conv-message": "second_ep",
    "conv-missing": None,
    "conv-no-model": None,
}


def _assert_backfill(connection, before_models: dict[str, str | None], before_counts):
    after, counts = _source_snapshot(connection)
    assert counts == before_counts
    assert {key: value[0] for key, value in after.items()} == before_models
    assert {key: value[1] for key, value in after.items()} == EXPECTED_PROVIDERS
    assert all(value[2] is None for value in after.values())


def test_alembic_backfills_sources_and_keeps_the_message_width(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            _seed(connection, with_auth=True)
            before_models, before_counts = _model_snapshot(connection)
        command.upgrade(config, "head")
        with scratch.connect() as connection:
            _assert_backfill(connection, before_models, before_counts)
            assert next(
                column["type"].length
                for column in inspect(connection).get_columns("chat_messages")
                if column["name"] == "provider"
            ) == 128

        command.downgrade(config, PREVIOUS_REVISION)
        inspector = inspect(scratch)
        assert "provider" not in {column["name"] for column in inspector.get_columns("chat_conversations")}
        assert "thinking" not in {column["name"] for column in inspector.get_columns("chat_conversations")}
        assert next(
            column["type"].length
            for column in inspector.get_columns("chat_messages")
            if column["name"] == "provider"
        ) == 128
    finally:
        scratch.dispose()
    command.upgrade(config, "head")


def test_data_api_sql_backfills_sources_once_and_keeps_messages():
    statements = _statements(DATA_API_SQL.read_text(encoding="utf-8"))
    with scratch_data_api_database(*BASE_MIGRATIONS) as database:
        with database._engine.begin() as connection:
            _seed(connection, with_auth=False)
            before_models, before_counts = _model_snapshot(connection)
            for statement in statements:
                connection.execute(text(statement))
            _assert_backfill(connection, before_models, before_counts)
            first = _source_snapshot(connection)
            for statement in statements:
                connection.execute(text(statement))
            assert _source_snapshot(connection) == first
