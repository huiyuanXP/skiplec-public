"""The knowledge-point migrations enforce value checks and backfill explanation keys."""

from __future__ import annotations

import uuid
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlmodel import SQLModel

from alembic import command
from app.core.config import settings
from app.core.db import engine
from app.persistence.migrations import _statements
from tests.learning.conftest import SQL_DIRECTORY, scratch_data_api_database

BACKEND = Path(__file__).parents[2]


KNOWLEDGE_TABLES = {"knowledge_points", "knowledge_answers", "knowledge_relations", "knowledge_relation_trash"}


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


def test_revision_matches_the_orm_models(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()

    # Diff entries render their table, so a text match isolates this revision from unrelated drift.
    knowledge_differences = [
        difference for difference in differences if any(table in str(difference) for table in KNOWLEDGE_TABLES)
    ]
    assert knowledge_differences == []


POINT_VALUES = {
    "id": "p1",
    "clerk_user_id": "nobody",
    "term": "Gradient descent",
    "term_key": "gradient descent",
    "kind": "concept",
    "definition": "",
    "mastery": 0,
    "mastery_source": "computed",
    "created_at": "2026-12-01",
    "updated_at": "2026-12-01",
}
ANSWER_VALUES = {
    "id": "a1",
    "point_id": "p1",
    "clerk_user_id": "nobody",
    "question_type": "choice",
    "stem": "Q?",
    "expected_answer": "B",
    "user_answer": "B",
    "correct": True,
    "grade": "good",
    "error_cause": None,
    "fingerprint": "f" * 64,
    "answered_at": "2026-12-01",
}


REJECTED_VALUES = [
    ("knowledge_points", POINT_VALUES, {"kind": "bogus"}),
    ("knowledge_points", POINT_VALUES, {"mastery": 101}),
    ("knowledge_points", POINT_VALUES, {"mastery": -1}),
    ("knowledge_points", POINT_VALUES, {"mastery_source": "guess"}),
    ("knowledge_points", POINT_VALUES, {"term": "   "}),
    ("knowledge_points", POINT_VALUES, {"term_key": ""}),
    ("knowledge_points", POINT_VALUES, {"definition": "x" * 2001}),
    ("knowledge_answers", ANSWER_VALUES, {"question_type": "essay"}),
    ("knowledge_answers", ANSWER_VALUES, {"grade": "perfect"}),
    ("knowledge_answers", ANSWER_VALUES, {"error_cause": "bad_luck", "correct": False}),
    ("knowledge_answers", ANSWER_VALUES, {"error_cause": "structural_gap", "correct": True}),
]


def test_revision_enforces_the_value_checks_of_the_sql_migration(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        for table, values, override in REJECTED_VALUES:
            row = {**values, **override}
            columns = ", ".join(row)
            placeholders = ", ".join(f":{name}" for name in row)
            with scratch.begin() as connection, pytest.raises(IntegrityError) as raised:
                connection.execute(text(f"INSERT INTO {table} ({columns}) VALUES ({placeholders})"), row)

            # 23514 is a CHECK violation; a missing constraint would surface as the 23503 foreign-key violation.
            assert raised.value.orig.pgcode == "23514", override
    finally:
        scratch.dispose()


def _seed_explanation_points(connection):
    connection.execute(text("CREATE TABLE knowledge_points (id TEXT PRIMARY KEY, deleted_at TIMESTAMP)"))
    connection.execute(text("INSERT INTO knowledge_points VALUES ('live', NULL), ('trashed', CURRENT_TIMESTAMP)"))


def _explanation_keys(connection):
    columns = {c["name"]: c for c in inspect(connection).get_columns("knowledge_points")}
    assert columns["explanation_key"]["nullable"] is False
    rows = connection.execute(text("SELECT id, explanation_key FROM knowledge_points"))
    keys = {point: uuid.UUID(str(key)) for point, key in rows}
    assert keys.keys() == {"live", "trashed"}
    assert len(set(keys.values())) == 2
    assert all(key.version == 4 for key in keys.values())
    return keys


def _check_explanation_revision(connection):
    revision = ScriptDirectory.from_config(_alembic_config()).get_revision("e5b7c9d1f3a6")
    _seed_explanation_points(connection)
    with Operations.context(MigrationContext.configure(connection)):
        revision.module.upgrade()
        _explanation_keys(connection)
        revision.module.downgrade()
    assert {c["name"] for c in inspect(connection).get_columns("knowledge_points")} == {"id", "deleted_at"}


def test_sqlite_backfills_independent_explanation_keys():
    with create_engine("sqlite://").begin() as connection:
        _check_explanation_revision(connection)


@pytest.mark.parametrize("data_api", [False, True])
def test_postgres_backfills_independent_explanation_keys(data_api):
    with scratch_data_api_database() as database, database._engine.begin() as connection:
        if not data_api:
            _check_explanation_revision(connection)
            return
        _seed_explanation_points(connection)
        statements = _statements((SQL_DIRECTORY / "0055_knowledge_source_note.sql").read_text(encoding="utf-8"))
        for statement in statements:
            connection.execute(text(statement))
        keys = _explanation_keys(connection)
        for statement in statements:
            connection.execute(text(statement))
        assert _explanation_keys(connection) == keys
