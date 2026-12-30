"""The chat scope and instruction Data API SQL cascades instructions when an account is deleted."""

from __future__ import annotations

import json
from pathlib import Path

from sqlalchemy import text

from app.persistence.migrations import _statements
from tests.learning.conftest import scratch_data_api_database

BACKEND = Path(__file__).parents[2]
SQL_DIRECTORY = BACKEND / "app" / "persistence" / "sql"
REVISION = "d9e0f1a2b3c4"
SCOPE_INSTRUCTIONS_MIGRATION = SQL_DIRECTORY / "0036_chat_scope_instructions.sql"


def test_data_api_scope_instructions_migration_is_idempotent():
    base = (
        SQL_DIRECTORY / "0007_chat_conversations.sql",
        SQL_DIRECTORY / "0017_chat_conversation_model.sql",
        SQL_DIRECTORY / "0023_chat_conversation_trash.sql",
        SQL_DIRECTORY / "0028_chat_message_branches.sql",
        SQL_DIRECTORY / "0029_chat_message_feedback.sql",
    )
    with scratch_data_api_database(*base) as database:
        with database._engine.begin() as connection:
            statements = _statements(SCOPE_INSTRUCTIONS_MIGRATION.read_text(encoding="utf-8"))
            for _ in range(2):
                for statement in statements:
                    connection.execute(text(statement))
            connection.execute(
                text(
                    "INSERT INTO chat_conversations "
                    "(id, clerk_user_id, title, resource_scope, custom_instruction, created_at, updated_at) "
                    "VALUES ('scope-conv', 'scope-user', 'Scoped', CAST(:scope AS jsonb), 'Be brief', NOW(), NOW())"
                ),
                {"scope": json.dumps({"note_ids": ["note-1"], "course_ids": ["course-1"]})},
            )
            connection.execute(
                text(
                    "INSERT INTO chat_user_instructions (clerk_user_id, instruction, updated_at) "
                    "VALUES ('scope-user', 'Custom style', NOW())"
                )
            )
            connection.execute(
                text(
                    "UPDATE chat_user_instructions SET instruction = 'Updated style' "
                    "WHERE clerk_user_id = 'scope-user'"
                )
            )
        with database._engine.connect() as connection:
            conversation = connection.execute(
                text(
                    "SELECT resource_scope, custom_instruction FROM chat_conversations "
                    "WHERE id = 'scope-conv'"
                )
            ).one()
            instruction = connection.execute(
                text("SELECT instruction FROM chat_user_instructions WHERE clerk_user_id = 'scope-user'")
            ).one()
            index_rows = connection.execute(
                text(
                    "SELECT indexname, indexdef FROM pg_indexes "
                    "WHERE schemaname = current_schema() AND tablename = 'chat_messages'"
                )
            ).all()
        assert conversation.resource_scope == {"note_ids": ["note-1"], "course_ids": ["course-1"]}
        assert conversation.custom_instruction == "Be brief"
        assert instruction.instruction == "Updated style"
        assert any(
            row.indexname == "ix_chat_messages_clerk_user"
            and "(clerk_user_id)" in row.indexdef
            for row in index_rows
        )
        assert len(statements) == 5


def test_data_api_scope_instructions_migration_cascades_from_auth_users_when_present():
    base = (
        SQL_DIRECTORY / "0007_chat_conversations.sql",
        SQL_DIRECTORY / "0017_chat_conversation_model.sql",
        SQL_DIRECTORY / "0023_chat_conversation_trash.sql",
        SQL_DIRECTORY / "0028_chat_message_branches.sql",
        SQL_DIRECTORY / "0029_chat_message_feedback.sql",
    )
    with scratch_data_api_database(*base) as database:
        with database._engine.begin() as connection:
            connection.execute(
                text(
                    "CREATE TABLE auth_users (clerk_user_id TEXT PRIMARY KEY, username TEXT NOT NULL)"
                )
            )
            connection.execute(
                text("INSERT INTO auth_users (clerk_user_id, username) VALUES ('scope-user', 'scope-user')")
            )
            statements = _statements(SCOPE_INSTRUCTIONS_MIGRATION.read_text(encoding="utf-8"))
            for _ in range(2):
                for statement in statements:
                    connection.execute(text(statement))
            connection.execute(
                text(
                    "INSERT INTO chat_user_instructions (clerk_user_id, instruction, updated_at) "
                    "VALUES ('scope-user', 'Custom style', NOW())"
                )
            )
        with database._engine.begin() as connection:
            connection.execute(text("DELETE FROM auth_users WHERE clerk_user_id = 'scope-user'"))
        with database._engine.connect() as connection:
            remaining = connection.execute(
                text("SELECT COUNT(*) FROM chat_user_instructions WHERE clerk_user_id = 'scope-user'")
            ).scalar()

    assert remaining == 0
