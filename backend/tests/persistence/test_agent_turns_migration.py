"""Exercise Agent turn and session token constraints on both PostgreSQL schemas."""

from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.runtime.migration import MigrationContext
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlmodel import SQLModel

from alembic import command
from app.persistence.migrations import _statements
from tests.persistence.test_agent_profiles_migration import _alembic_config, fresh_database_url  # noqa: F401

SQL = Path(__file__).parents[2] / "app/persistence/sql"
TABLES = ("agent_turns", "agent_turn_events", "access_tokens")


def _check_schema(engine):
    inspector = inspect(engine)
    assert inspector.get_pk_constraint("agent_turn_events")["constrained_columns"] == ["turn_id", "seq"]
    assert {index["name"] for index in inspector.get_indexes("agent_turns")} == {
        "uq_agent_turns_active_session",
        "ix_agent_turns_lost_session",
        "ix_agent_turns_conversation_id",
        "ix_agent_turns_clerk_user_id",
        "ix_agent_turns_finished_at",
    }
    for table, parent in (("agent_turns", "chat_conversations"), ("agent_turn_events", "agent_turns")):
        fk = next(f for f in inspector.get_foreign_keys(table) if f["referred_table"] == parent)
        assert fk["options"]["ondelete"] == "CASCADE"

    token = """INSERT INTO access_tokens
        (id, clerk_user_id, kind, name, token_hash, scopes, write_tier, created_at, workspaces, run_id, expires_at)
        VALUES ('t', 'owner', :kind, 'chat', 'digest', '[]', 'read', now(), CAST(:spaces AS JSONB), :run, :expiry)"""
    valid = {"kind": "session", "spaces": '["note"]', "run": "turn", "expiry": "2030-01-01"}
    for key in ("spaces", "run", "expiry"):
        with pytest.raises(IntegrityError, match="access_tokens_session_check"), engine.begin() as connection:
            connection.execute(text(token), {**valid, key: None})
    with pytest.raises(IntegrityError, match="access_tokens_run_check"), engine.begin() as connection:
        connection.execute(text(token), {**valid, "kind": "run"})

    turn = """INSERT INTO agent_turns (id, session_id, clerk_user_id, kind, provider, status, request)
        VALUES (:id, 's', 'owner', 'chat', 'pi', :status, '{}')"""
    with engine.begin() as connection:
        connection.execute(text(token), valid)
        connection.execute(text(turn), {"id": "first", "status": "completed"})
        connection.execute(text(turn), {"id": "second", "status": "queued"})
    for status, constraint in (("running", "uq_agent_turns_active_session"), ("other", "agent_turns_status_check")):
        with pytest.raises(IntegrityError, match=constraint), engine.begin() as connection:
            connection.execute(text(turn), {"id": "third", "status": status})


def test_upgrade_and_downgrade(fresh_database_url):  # noqa: F811
    config = _alembic_config()
    scratch = create_engine(fresh_database_url)
    try:
        command.upgrade(config, "e5b7c9d1f3a6")
        with scratch.begin() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
            assert not [diff for diff in differences if any(table in str(diff) for table in TABLES)]
            connection.execute(
                text(
                    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at)"
                    " VALUES ('owner', 'owner', 'user', 0, now(), now())"
                )
            )
        assert any(
            fk["referred_table"] == "auth_users" and fk["options"]["ondelete"] == "CASCADE"
            for fk in inspect(scratch).get_foreign_keys("agent_turns")
        )
        _check_schema(scratch)
        command.downgrade(config, "b8e2c4a6d9f1")
        inspector = inspect(scratch)
        assert not inspector.has_table("agent_turns")
        assert not inspector.has_table("agent_turn_events")
        assert "workspaces" not in {c["name"] for c in inspector.get_columns("access_tokens")}
        assert all("session" not in c["sqltext"] for c in inspector.get_check_constraints("access_tokens"))
    finally:
        scratch.dispose()


def test_data_api_migration_is_repeatable(fresh_database_url):  # noqa: F811
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            for file in (
                "0007_chat_conversations.sql",
                "0053_access_tokens.sql",
                "0054_agent_turns.sql",
                "0054_agent_turns.sql",
            ):
                for statement in _statements((SQL / file).read_text()):
                    connection.execute(text(statement))
        _check_schema(scratch)
    finally:
        scratch.dispose()
