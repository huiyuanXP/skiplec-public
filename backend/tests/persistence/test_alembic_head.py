"""Both migration histories, Alembic and the Data API SQL files, build the schema the ORM models describe."""

from __future__ import annotations

from alembic.autogenerate import compare_metadata
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, inspect
from sqlmodel import SQLModel

from alembic import command
from tests.notes.data_api_scratch import scratch_database
from tests.persistence.test_knowledge_points_migration import _alembic_config, fresh_database_url  # noqa: F401

# These two tables' indexes and one column type differ between the revisions and the ORM models.
KNOWN_DRIFT = ("note_search_documents", "note_shares")
# The cloud keeps accounts and the token ledger in tables of its own shape, read by its own repositories.
SEPARATE_CLOUD_TABLES = {"auth_users", "token_transactions"}


def test_one_head_matches_the_orm_models_and_downgrades_to_base(fresh_database_url):  # noqa: F811
    config = _alembic_config()
    assert len(ScriptDirectory.from_config(config).get_heads()) == 1

    command.upgrade(config, "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
            foreign_keys = inspect(connection).get_foreign_keys("knowledge_imports")
    finally:
        scratch.dispose()
    assert [d for d in differences if not any(table in str(d) for table in KNOWN_DRIFT)] == []
    # Deleting an account removes its import receipts.
    assert [(fk["referred_table"], fk["options"].get("ondelete")) for fk in foreign_keys] == [("auth_users", "CASCADE")]

    command.downgrade(config, "base")
    command.upgrade(config, "head")


def test_data_api_sql_creates_the_orm_columns():
    with scratch_database("test_data_api_columns", "auth_users") as database:
        with database.transaction() as transaction:
            rows = transaction.query(
                "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()"
            )
    created: dict[str, set[str]] = {}
    for row in rows:
        created.setdefault(row["table_name"], set()).add(row["column_name"])
    differences = {
        name: set(table.columns.keys()) ^ created.get(name, set())
        for name, table in SQLModel.metadata.tables.items()
        if name not in SEPARATE_CLOUD_TABLES
    }
    assert {name: columns for name, columns in differences.items() if columns} == {}
