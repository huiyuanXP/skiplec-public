"""Exercise both MCP token migrations on a fresh PostgreSQL database."""

from pathlib import Path

import pytest
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError

from alembic import command
from app.persistence.migrations import _statements
from tests.persistence.test_agent_profiles_migration import _alembic_config, fresh_database_url  # noqa: F401

SQL_FILE = Path(__file__).parents[2] / "app/persistence/sql/0053_access_tokens.sql"


def _schema(engine):
    inspector = inspect(engine)
    table = "access_tokens"
    assert inspector.get_pk_constraint(table)["constrained_columns"] == ["id"]
    assert any(u["column_names"] == ["token_hash"] for u in inspector.get_unique_constraints(table))
    assert any(
        i["name"] == "ix_access_tokens_clerk_user_id" and i["column_names"] == ["clerk_user_id"]
        for i in inspector.get_indexes(table)
    )
    checks = {c["name"]: c["sqltext"] for c in inspector.get_check_constraints(table)}
    assert set(checks) == {"access_tokens_run_check", "access_tokens_kind_check", "access_tokens_write_tier_check"}
    with pytest.raises(IntegrityError, match="access_tokens_run_check"), engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO access_tokens (id, clerk_user_id, kind, name, token_hash, scopes, write_tier, created_at)"
                " VALUES ('t', 'owner', 'run', 'task', 'digest', '[]', 'auto', now())"
            )
        )
    return checks, {c["name"]: c["nullable"] for c in inspector.get_columns(table)}


def test_upgrade_downgrade_and_data_api_twin(fresh_database_url):  # noqa: F811
    config = _alembic_config()
    scratch = create_engine(fresh_database_url)
    try:
        command.upgrade(config, "b8e2c4a6d9f1")
        shape = _schema(scratch)
        assert "workspaces" not in shape[1]
        assert inspect(scratch).get_foreign_keys("access_tokens")[0]["options"]["ondelete"] == "CASCADE"
        command.downgrade(config, "a7d9e1f3b5c8")
        assert not inspect(scratch).has_table("access_tokens")
        with scratch.begin() as connection:
            for _ in range(2):
                for statement in _statements(SQL_FILE.read_text()):
                    connection.execute(text(statement))
        assert _schema(scratch) == shape
    finally:
        scratch.dispose()
