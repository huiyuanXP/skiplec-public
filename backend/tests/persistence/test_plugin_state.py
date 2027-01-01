"""Plugin settings and event queue tables: migrations, schema parity and claim concurrency."""

from __future__ import annotations

import json
import threading
import uuid
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.runtime.migration import MigrationContext
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlmodel import SQLModel

from alembic import command
from app.core.config import settings
from app.core.db import engine
from app.persistence import plugin_state
from app.persistence.sql_transaction import SqlTransaction
from tests.learning.conftest import scratch_data_api_database
from tests.persistence.test_knowledge_points_migration import (  # noqa: F401
    _alembic_config,
    fresh_database_url,
)

pytestmark = pytest.mark.skipif(engine.dialect.name != "postgresql", reason="plugin state tests run on PostgreSQL")

BACKEND = Path(__file__).parents[2]
REVISION = "49fc571c2dbe"
PREVIOUS_REVISION = "d7f3b9e5a2c4"
DATA_API_SQL = BACKEND / "app" / "persistence" / "sql" / "0070_plugin_state.sql"
TABLES = ("plugin_settings", "plugin_events")
COLUMNS = {
    "plugin_settings": {"clerk_user_id", "plugin_id", "enabled", "updated_at"},
    "plugin_events": {
        "id",
        "clerk_user_id",
        "plugin_id",
        "event",
        "payload",
        "created_at",
        "attempts",
        "next_attempt_at",
        "last_error",
        "failed_at",
    },
}
INDEXES = {"ix_plugin_events_plugin_user_id", "ix_plugin_events_next_attempt_at"}
AUTH_SQL = (
    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
    "VALUES (:user, :user, 'user', 0, now(), now())"
)
SETTING_SQL = (
    "INSERT INTO plugin_settings (clerk_user_id, plugin_id, enabled) VALUES (:user, 'demo', true)"
)
EVENT_SQL = (
    "INSERT INTO plugin_events (clerk_user_id, plugin_id, event, payload) "
    "VALUES (:user, 'demo', 'note.trashed', CAST(:payload AS jsonb))"
)
PLUGIN = "sample-kit"


def _schema(target) -> dict[str, dict[str, object]]:
    inspector = inspect(target)
    return {
        table: {
            "columns": [(column["name"], str(column["type"]), column["nullable"]) for column in inspector.get_columns(table)],
            "primary_key": inspector.get_pk_constraint(table)["constrained_columns"],
            "indexes": sorted(index["name"] for index in inspector.get_indexes(table)),
        }
        for table in TABLES
    }


def _partial_index_definition(connection) -> str:
    return connection.execute(
        text(
            "SELECT indexdef FROM pg_indexes "
            "WHERE schemaname = current_schema() AND indexname = 'ix_plugin_events_next_attempt_at'"
        )
    ).scalar_one()


def test_revision_matches_the_orm_models(fresh_database_url):  # noqa: F811
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()
    assert [difference for difference in differences if any(table in str(difference) for table in TABLES)] == []


def test_revision_enforces_the_constraints_and_drops_the_tables(fresh_database_url):  # noqa: F811
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        assert not any(inspect(scratch).has_table(table) for table in TABLES)
    finally:
        scratch.dispose()

    command.upgrade(config, REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        inspector = inspect(scratch)
        assert {
            table: {column["name"] for column in inspector.get_columns(table)} for table in TABLES
        } == COLUMNS
        assert inspector.get_pk_constraint("plugin_settings")["constrained_columns"] == [
            "clerk_user_id",
            "plugin_id",
        ]
        assert inspector.get_pk_constraint("plugin_events")["constrained_columns"] == ["id"]
        assert [
            (
                tuple(fk["constrained_columns"]),
                fk["referred_table"],
                tuple(fk["referred_columns"]),
                fk["options"]["ondelete"],
            )
            for fk in inspector.get_foreign_keys("plugin_settings")
        ] == [(("clerk_user_id",), "auth_users", ("clerk_user_id",), "CASCADE")]
        assert inspector.get_foreign_keys("plugin_events") == []
        assert {
            index["name"] for table in TABLES for index in inspector.get_indexes(table)
        } >= INDEXES

        with scratch.connect() as connection:
            assert "WHERE (failed_at IS NULL)" in _partial_index_definition(connection)

        with scratch.begin() as connection:
            connection.execute(text(AUTH_SQL), {"user": "owner"})
            connection.execute(text(SETTING_SQL), {"user": "owner"})
            connection.execute(text(EVENT_SQL), {"user": "owner", "payload": json.dumps({"note_id": "n1"})})
        with pytest.raises(IntegrityError), scratch.begin() as connection:
            connection.execute(text(SETTING_SQL), {"user": "owner"})
        with pytest.raises(IntegrityError), scratch.begin() as connection:
            connection.execute(text(SETTING_SQL), {"user": "missing"})
        with scratch.begin() as connection:
            connection.execute(text("DELETE FROM auth_users WHERE clerk_user_id = 'owner'"))
            assert connection.execute(text("SELECT count(*) FROM plugin_settings")).scalar_one() == 0
            # Account cleanup publishes account.purged before deleting the account row.
            assert connection.execute(text("SELECT count(*) FROM plugin_events")).scalar_one() == 1
            assert connection.execute(text("SELECT event FROM plugin_events")).scalar_one() == "note.trashed"
    finally:
        scratch.dispose()

    command.downgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        assert not any(inspect(scratch).has_table(table) for table in TABLES)
    finally:
        scratch.dispose()


def test_data_api_sql_matches_the_orm_tables_and_is_repeatable():
    with scratch_data_api_database(DATA_API_SQL, DATA_API_SQL) as database:
        inspector = inspect(database._engine)
        assert {
            table: {column["name"]: column["nullable"] for column in inspector.get_columns(table)}
            for table in TABLES
        } == {
            table: {column.name: column.nullable for column in SQLModel.metadata.tables[table].columns}
            for table in TABLES
        }
        assert inspector.get_pk_constraint("plugin_settings")["constrained_columns"] == [
            "clerk_user_id",
            "plugin_id",
        ]
        assert inspector.get_pk_constraint("plugin_events")["constrained_columns"] == ["id"]
        assert {
            index["name"] for table in TABLES for index in inspector.get_indexes(table)
        } >= INDEXES
        with database._engine.connect() as connection:
            assert "WHERE (failed_at IS NULL)" in _partial_index_definition(connection)

        with database.transaction() as transaction:
            transaction.execute(SETTING_SQL, {"user": "owner"})
            transaction.execute(EVENT_SQL, {"user": "owner", "payload": json.dumps({"note_id": "n1"})})
        with pytest.raises(IntegrityError), database.transaction() as transaction:
            transaction.execute(SETTING_SQL, {"user": "owner"})
        with database.transaction() as transaction:
            row = transaction.query(
                "SELECT id, payload, attempts, last_error, failed_at FROM plugin_events WHERE clerk_user_id = 'owner'"
            )[0]
        assert row["id"] > 0
        assert row["payload"] == {"note_id": "n1"}
        assert (row["attempts"], row["last_error"], row["failed_at"]) == (0, None, None)


def test_alembic_and_data_api_sql_build_the_same_tables(fresh_database_url, monkeypatch):  # noqa: F811
    # The scratch Data API helper creates its schema through the application engine.
    monkeypatch.setattr(settings, "DATABASE_URL", engine.url.render_as_string(hide_password=False))
    with scratch_data_api_database(DATA_API_SQL) as database:
        sql_schema = _schema(database._engine)
    monkeypatch.setattr(settings, "DATABASE_URL", fresh_database_url)
    command.upgrade(_alembic_config(), "head")
    alembic_engine = create_engine(fresh_database_url)
    try:
        assert _schema(alembic_engine) == sql_schema
    finally:
        alembic_engine.dispose()


def _insert_events(user_id: str, events: list[tuple[str, dict[str, object]]]) -> None:
    with engine.begin() as connection:
        transaction = SqlTransaction(connection)
        for event, payload in events:
            plugin_state.add_events(transaction, user_id, event, payload, [PLUGIN])


def _delete_events(user_id: str) -> None:
    with engine.begin() as connection:
        connection.execute(text("DELETE FROM plugin_events WHERE clerk_user_id = :user"), {"user": user_id})


def _event_rows(user_id: str) -> list[dict[str, object]]:
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                "SELECT id, event, attempts, next_attempt_at, failed_at "
                "FROM plugin_events WHERE clerk_user_id = :user ORDER BY id"
            ),
            {"user": user_id},
        )
        return [dict(row._mapping) for row in rows]


def test_two_connections_never_claim_the_same_event():
    user_id = f"evt_{uuid.uuid4().hex[:10]}"
    _insert_events(user_id, [("note.trashed", {"note_id": "n1"})])
    held: list[list[plugin_state.PluginEvent]] = []
    claimed = threading.Event()
    release = threading.Event()

    def hold_first() -> None:
        with engine.begin() as connection:
            held.append(
                plugin_state.claim_events(SqlTransaction(connection), [PLUGIN], limit=1, lease_seconds=120)
            )
            claimed.set()
            release.wait(10)

    thread = threading.Thread(target=hold_first)
    thread.start()
    try:
        assert claimed.wait(10)
        with engine.begin() as connection:
            second = plugin_state.claim_events(
                SqlTransaction(connection), [PLUGIN], limit=1, lease_seconds=120
            )
    finally:
        release.set()
        thread.join(10)
        _delete_events(user_id)
    assert not thread.is_alive()
    assert [len(batch) for batch in held] == [1]
    assert second == []


def test_later_event_for_the_same_plugin_and_user_waits_for_the_lease():
    user_id = f"evt_{uuid.uuid4().hex[:10]}"
    try:
        _insert_events(
            user_id,
            [("note.trashed", {"note_id": "n1"}), ("note.restored", {"note_id": "n1"})],
        )
        with engine.begin() as connection:
            first = plugin_state.claim_events(
                SqlTransaction(connection), [PLUGIN], limit=5, lease_seconds=120
            )
        assert [(event.payload["note_id"], event.attempts) for event in first] == [("n1", 1)]
        assert [(row["event"], row["attempts"]) for row in _event_rows(user_id)] == [
            ("note.trashed", 1),
            ("note.restored", 0),
        ]

        with engine.begin() as connection:
            plugin_state.finish_event(SqlTransaction(connection), first[0].id)
        with engine.begin() as connection:
            second = plugin_state.claim_events(
                SqlTransaction(connection), [PLUGIN], limit=5, lease_seconds=120
            )
        assert [(event.event, event.payload["note_id"]) for event in second] == [
            ("note.restored", "n1")
        ]
    finally:
        _delete_events(user_id)
