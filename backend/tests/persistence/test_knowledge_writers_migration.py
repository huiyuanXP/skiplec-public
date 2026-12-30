"""Knowledge writer columns preserve existing points and answers on both migration paths."""

import pytest
from sqlalchemy import CheckConstraint, create_engine, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlmodel import SQLModel

from alembic import command
from app.persistence.migrations import _statements
from tests.learning.conftest import SQL_DIRECTORY, scratch_data_api_database
from tests.persistence.test_knowledge_points_migration import _alembic_config, fresh_database_url  # noqa: F401

REVISION = "a7d9e1f3b5c8"
PREVIOUS_REVISION = "b6c8d0e2f4a6"
TABLES = ("knowledge_points", "knowledge_answers")
COLUMNS = ("writer_type", "writer_id", "run_id", "group_id")


def _seed(connection):
    point = "00000000-0000-4000-8000-000000000001"
    connection.execute(
        text(
            "INSERT INTO knowledge_points (id, clerk_user_id, term, term_key, kind, definition, mastery, "
            "mastery_source, created_at, updated_at) VALUES (:point, 'owner', 't', 't', 'concept', '', 0, "
            "'computed', now(), now())"
        ),
        {"point": point},
    )
    connection.execute(
        text(
            "INSERT INTO knowledge_answers (id, point_id, clerk_user_id, question_type, stem, expected_answer, "
            "user_answer, correct, grade, fingerprint, answered_at) VALUES ('00000000-0000-4000-8000-000000000002', "
            ":point, 'owner', 'choice', 'Q?', 'A', 'A', true, 'good', 'f', now())"
        ),
        {"point": point},
    )


def _assert_writers(engine):
    for table in TABLES:
        model = SQLModel.metadata.tables[table]
        columns = {column["name"]: column for column in inspect(engine).get_columns(table)}
        for name in COLUMNS:
            assert columns[name]["nullable"] and model.c[name].nullable
            assert str(columns[name]["type"]) == model.c[name].type.compile(dialect=engine.dialect)
        check = f"{table}_writer_type_check"
        assert check in {c.name for c in model.constraints if isinstance(c, CheckConstraint)}
        with engine.begin() as connection:
            row = connection.execute(text(f"SELECT {', '.join(COLUMNS)} FROM {table}")).one()
            assert row == (None, None, None, None)
            for writer in ("user", "run", "plugin"):
                connection.execute(text(f"UPDATE {table} SET writer_type = :writer"), {"writer": writer})
        with pytest.raises(IntegrityError, match=check), engine.begin() as connection:
            connection.execute(text(f"UPDATE {table} SET writer_type = 'bogus'"))


def test_revision_preserves_rows_and_downgrades(fresh_database_url):  # noqa: F811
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
            _seed(connection)
        command.upgrade(config, REVISION)
        _assert_writers(scratch)
        command.downgrade(config, PREVIOUS_REVISION)
        for table in TABLES:
            assert set(COLUMNS).isdisjoint(c["name"] for c in inspect(scratch).get_columns(table))
    finally:
        scratch.dispose()


def test_data_api_sql_preserves_rows_and_is_idempotent():
    statements = _statements((SQL_DIRECTORY / "0052_knowledge_writers.sql").read_text(encoding="utf-8"))
    with scratch_data_api_database(SQL_DIRECTORY / "0014_knowledge_points.sql") as database:
        with database.transaction() as transaction:
            _seed(transaction._connection)
            for _ in range(2):
                for statement in statements:
                    transaction.execute(statement)
        _assert_writers(database._engine)
