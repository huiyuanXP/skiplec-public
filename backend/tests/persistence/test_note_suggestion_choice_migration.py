"""The note suggestion choice revision marks existing scan rows as enabled."""

from __future__ import annotations

from sqlalchemy import create_engine, text

from alembic import command
from tests.persistence.test_knowledge_points_migration import (  # noqa: F401
    _alembic_config,
    fresh_database_url,
)

PREVIOUS_REVISION = "49fc571c2dbe"


def test_upgrade_defaults_existing_note_scans_to_enabled(fresh_database_url):  # noqa: F811
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                    "VALUES ('owner', 'owner', 'user', 0, now(), now())"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO knowledge_note_scans (clerk_user_id, task_id, seen, meanings, pending) "
                    "VALUES ('owner', 'note', '{\"first\": {}}', '{}', '{}')"
                )
            )
        command.upgrade(config, "head")
        with scratch.connect() as connection:
            row = connection.execute(
                text(
                    "SELECT enabled, seen FROM knowledge_note_scans "
                    "WHERE clerk_user_id = 'owner' AND task_id = 'note'"
                )
            ).one()
            assert tuple(row) == (True, '{"first": {}}')
    finally:
        scratch.dispose()
