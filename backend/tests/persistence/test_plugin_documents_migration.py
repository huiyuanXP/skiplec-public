"""The plugin-document tables: Alembic revision, Data API SQL and the ORM models agree."""

from __future__ import annotations

from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.runtime.migration import MigrationContext
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlmodel import SQLModel

from alembic import command
from tests.learning.conftest import scratch_data_api_database
from tests.persistence.test_knowledge_points_migration import _alembic_config, fresh_database_url  # noqa: F401

BACKEND = Path(__file__).parents[2]
REVISION = "d7f3b9e5a2c4"
PREVIOUS_REVISION = "c8e2f4a6b1d3"
DATA_API_SQL = BACKEND / "app" / "persistence" / "sql" / "0068_plugin_documents.sql"
TABLES = ("plugin_documents", "plugin_document_links")
COLUMNS = {
    "plugin_documents": {"id", "clerk_user_id", "kind", "key", "name", "created_at", "updated_at", "deleted_at"},
    "plugin_document_links": {"document_id", "target_type", "target_id", "merged_from"},
}
AUTH_SQL = (
    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
    "VALUES (:user, :user, 'user', 0, now(), now())"
)
DOCUMENT_SQL = (
    "INSERT INTO plugin_documents (id, clerk_user_id, kind, key, name, created_at, updated_at) "
    "VALUES (:id, :user, 'plugin.demo.cards', :key, 'Cards', now(), now())"
)
LINK_SQL = "INSERT INTO plugin_document_links (document_id, target_type, target_id) VALUES (:document, :target, 'note')"


def test_revision_matches_the_orm_models(fresh_database_url):  # noqa: F811
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()
    assert [difference for difference in differences if any(table in str(difference) for table in TABLES)] == []


def test_revision_enforces_links_and_drops_the_tables(fresh_database_url):  # noqa: F811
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
        assert inspector.get_pk_constraint("plugin_documents")["constrained_columns"] == ["id"]
        assert inspector.get_pk_constraint("plugin_document_links")["constrained_columns"] == [
            "document_id",
            "target_type",
            "target_id",
        ]
        assert [
            (tuple(fk["constrained_columns"]), fk["referred_table"], tuple(fk["referred_columns"]), fk["options"]["ondelete"])
            for table in TABLES
            for fk in inspector.get_foreign_keys(table)
        ] == [
            (("clerk_user_id",), "auth_users", ("clerk_user_id",), "CASCADE"),
            (("document_id",), "plugin_documents", ("id",), "CASCADE"),
        ]
        assert {
            (constraint["name"], tuple(constraint["column_names"]))
            for constraint in inspector.get_unique_constraints("plugin_documents")
        } == {("uq_plugin_documents_user_kind_key", ("clerk_user_id", "kind", "key"))}
        assert {constraint["name"] for constraint in inspector.get_check_constraints("plugin_document_links")} == {
            "plugin_document_links_target_type_check"
        }
        assert {
            index["name"]
            for table in TABLES
            for index in inspector.get_indexes(table)
        } >= {"ix_plugin_documents_deleted_at", "ix_plugin_document_links_target"}

        with scratch.begin() as connection:
            for user in ("owner", "other"):
                connection.execute(text(AUTH_SQL), {"user": user})
            connection.execute(text(DOCUMENT_SQL), {"id": "doc-1", "user": "owner", "key": "one"})
            connection.execute(text(DOCUMENT_SQL), {"id": "doc-2", "user": "other", "key": "two"})
            connection.execute(text(LINK_SQL), {"document": "doc-1", "target": "note"})
            connection.execute(text(LINK_SQL), {"document": "doc-2", "target": "note"})
        with pytest.raises(IntegrityError), scratch.begin() as connection:
            connection.execute(text(DOCUMENT_SQL), {"id": "doc-3", "user": "owner", "key": "one"})
        with pytest.raises(IntegrityError), scratch.begin() as connection:
            connection.execute(text(LINK_SQL), {"document": "doc-1", "target": "note"})
        with pytest.raises(IntegrityError), scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO plugin_document_links (document_id, target_type, target_id) "
                    "VALUES ('doc-1', 'paper', 'note')"
                )
            )
        with scratch.begin() as connection:
            connection.execute(text("DELETE FROM plugin_documents WHERE id = 'doc-1'"))
            assert connection.execute(
                text("SELECT document_id FROM plugin_document_links ORDER BY document_id")
            ).scalars().all() == ["doc-2"]
            connection.execute(text("DELETE FROM auth_users WHERE clerk_user_id = 'other'"))
            assert connection.execute(text("SELECT id FROM plugin_documents")).scalars().all() == []
            assert connection.execute(text("SELECT count(*) FROM plugin_document_links")).scalar_one() == 0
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
        assert inspector.get_pk_constraint("plugin_documents")["constrained_columns"] == ["id"]
        assert inspector.get_pk_constraint("plugin_document_links")["constrained_columns"] == [
            "document_id",
            "target_type",
            "target_id",
        ]
        assert [
            (tuple(fk["constrained_columns"]), fk["referred_table"], tuple(fk["referred_columns"]), fk["options"]["ondelete"])
            for fk in inspector.get_foreign_keys("plugin_document_links")
        ] == [(("document_id",), "plugin_documents", ("id",), "CASCADE")]
        assert {
            (constraint["name"], tuple(constraint["column_names"]))
            for constraint in inspector.get_unique_constraints("plugin_documents")
        } == {("uq_plugin_documents_user_kind_key", ("clerk_user_id", "kind", "key"))}
        assert {constraint["name"] for constraint in inspector.get_check_constraints("plugin_document_links")} == {
            "plugin_document_links_target_type_check"
        }
        assert {
            index["name"]
            for table in TABLES
            for index in inspector.get_indexes(table)
        } >= {"ix_plugin_documents_deleted_at", "ix_plugin_document_links_target"}

        with database.transaction() as transaction:
            transaction.execute(
                DOCUMENT_SQL,
                {"id": "doc-1", "user": "owner", "key": "one"},
            )
            transaction.execute(LINK_SQL, {"document": "doc-1", "target": "note"})
        with pytest.raises(IntegrityError), database.transaction() as transaction:
            transaction.execute(DOCUMENT_SQL, {"id": "doc-2", "user": "owner", "key": "one"})
        with pytest.raises(IntegrityError), database.transaction() as transaction:
            transaction.execute(
                "INSERT INTO plugin_document_links (document_id, target_type, target_id) "
                "VALUES ('doc-1', 'paper', 'note')"
            )
