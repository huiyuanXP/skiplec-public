"""Quiz migrations preserve scores and enforce the quiz tables on both persistence paths."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from sqlalchemy import Engine, create_engine, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlmodel import SQLModel

from alembic import command
from app.core.config import settings
from app.core.db import engine
from app.learning.grading import grade_numeric
from app.persistence.migrations import _statements
from tests.learning.conftest import MIGRATIONS, SQL_DIRECTORY, scratch_data_api_database

BACKEND = Path(__file__).parents[2]


QUIZ_TABLES = {"quiz_sets", "quiz_questions"}


BEFORE_VOID = "b4d8f2a6c1e3"
VOID_SQL = SQL_DIRECTORY / "0063_quiz_voided_at.sql"

POINT_ID = "00000000-0000-4000-8000-000000000001"
ANSWER_ID = "00000000-0000-4000-8000-000000000002"
SET_ID = "00000000-0000-4000-8000-000000000003"
QUESTION_ID = "00000000-0000-4000-8000-000000000004"

SET_ROW = {
    "id": SET_ID,
    "clerk_user_id": "quiz-owner",
    "task_id": "task",
    "chapter_index": 0,
    "chapter_title": "One",
    "chapter_digest": "digest",
    "placed_title": "One",
    "placed_digest": "digest",
    "placed_outline": '[["One", "digest"]]',
    "dropped": 0,
    "model": "model",
    "created_at": "2026-12-01",
}
QUESTION_ROW = {
    "id": QUESTION_ID,
    "set_id": SET_ID,
    "clerk_user_id": "quiz-owner",
    "task_id": "task",
    "position": 0,
    "stage": "completion",
    "question_type": "choice",
    "stem": "Q?",
    "expected_answer": "A",
    "explanation": "Because.",
    "source_sentence": "Source.",
    "source_start": 0,
    "source_end": 7,
}
ANSWERED = {"answered_at": "2026-12-01", "user_answer": "B", "correct": False}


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


def _insert(connection, table: str, row: dict) -> None:
    columns = ", ".join(row)
    placeholders = ", ".join(f":{name}" for name in row)
    connection.execute(text(f"INSERT INTO {table} ({columns}) VALUES ({placeholders})"), row)


@pytest.fixture(params=["alembic", "data_api_sql"])
def migrated(request: pytest.FixtureRequest) -> Iterator:
    """An engine on a schema built by one of the two migration paths."""
    if request.param == "alembic":
        url = request.getfixturevalue("fresh_database_url")
        command.upgrade(_alembic_config(), "head")
        scratch = create_engine(url)
        try:
            yield scratch
        finally:
            scratch.dispose()
        return
    with scratch_data_api_database(*MIGRATIONS) as database:
        yield database._engine


def _seed(connection, path: str) -> None:
    """One user's point, answer, set and question; only the Alembic schema has a users table."""
    if path == "alembic":
        connection.execute(
            text(
                "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                "VALUES ('quiz-owner', 'quiz-owner', 'user', 0, now(), now())"
            )
        )
    point = {"id": POINT_ID, "clerk_user_id": "quiz-owner", "term": "t", "term_key": "t"}
    point |= {"kind": "concept", "definition": "", "mastery": 0, "mastery_source": "computed"}
    point |= {"created_at": "2026-12-01", "updated_at": "2026-12-01"}
    _insert(connection, "knowledge_points", point)
    answer = {"id": ANSWER_ID, "point_id": POINT_ID, "clerk_user_id": "quiz-owner", "question_type": "choice"}
    answer |= {"stem": "Q?", "expected_answer": "A", "user_answer": "A", "correct": True, "grade": "good"}
    answer |= {"fingerprint": "f" * 64, "answered_at": "2026-12-01"}
    _insert(connection, "knowledge_answers", answer)
    _insert(connection, "quiz_sets", SET_ROW)
    _insert(connection, "quiz_questions", {**QUESTION_ROW, "point_id": POINT_ID, "answer_id": ANSWER_ID})


# Question type, stored key, migrated key and an equivalent learner answer.
ANSWER_KEYS = [
    ("numeric", "2×103 m", "2×10^3 m", "2 km"),
    ("numeric", "2x103 J", "2x10^3 J", "2 kJ"),
    ("numeric", "1.5 x 10-3 s", "1.5 x 10^-3 s", "1.5 ms"),
    ("numeric", "-.5*10 { +2 } kg", "-.5*10^+2 kg", "-50 kg"),
    ("numeric", "1,234.5×10{0} m²", "1,234.5×10^0 m²", "1234.5 m^2"),
    ("numeric", "2 × 10 ^ {3} m", "2 × 10 ^ {3} m", "2000 m"),
    ("numeric", "3.14", "3.14", "3.140"),
    ("numeric", "2×10", "2×10", None),
    ("numeric", "2 kg×103", "2 kg×103", None),
    ("choice", "2×103 m", "2×103 m", None),
    ("open", "2×103 m", "2×103 m", None),
]


def _seed_quiz_backfill(target: Engine, path: str) -> None:
    with target.begin() as connection:
        _seed(connection, path)
        connection.execute(text("UPDATE knowledge_answers SET voided_at = '2026-12-02 10:15:30.123456'"))
        connection.execute(text("UPDATE quiz_questions SET answered_at = '2026-12-01', user_answer = 'A', correct = true"))
        _insert(connection, "quiz_questions", {**QUESTION_ROW, **ANSWERED, "id": str(uuid.uuid4()), "position": 1})
        for position, (kind, key, _, _) in enumerate(ANSWER_KEYS, start=2):
            row = {**QUESTION_ROW, "id": str(uuid.uuid4()), "position": position}
            _insert(connection, "quiz_questions", {**row, "question_type": kind, "expected_answer": key})


def _assert_answer_keys(target: Engine) -> None:
    with target.connect() as connection:
        keys = connection.scalars(
            text("SELECT expected_answer FROM quiz_questions WHERE answered_at IS NULL ORDER BY position")
        )
        for key, (_, _, expected, answer) in zip(keys, ANSWER_KEYS, strict=True):
            assert key == expected
            if answer is not None:
                assert grade_numeric(answer, key).correct


def _assert_void_backfilled(target: Engine) -> None:
    with target.begin() as connection:
        stamp = connection.execute(text("SELECT voided_at FROM knowledge_answers")).scalar_one()
        assert stamp is not None
        connection.execute(text("DELETE FROM knowledge_points"))
        assert connection.execute(
            text("SELECT position, voided_at FROM quiz_questions WHERE answered_at IS NOT NULL ORDER BY position")
        ).all() == [(0, stamp), (1, None)]


def test_revision_backfills_voided_questions_and_numeric_keys_then_downgrades(fresh_database_url: str) -> None:
    config = _alembic_config()
    command.upgrade(config, BEFORE_VOID)
    scratch = create_engine(fresh_database_url)
    try:
        _seed_quiz_backfill(scratch, "alembic")
        command.upgrade(config, "head")
        _assert_answer_keys(scratch)
        _assert_void_backfilled(scratch)
        command.downgrade(config, BEFORE_VOID)
        assert "voided_at" not in {column["name"] for column in inspect(scratch).get_columns("quiz_questions")}
    finally:
        scratch.dispose()


def test_data_api_sql_backfills_voided_questions_and_numeric_keys_idempotently() -> None:
    with scratch_data_api_database(*(path for path in MIGRATIONS if path.name < VOID_SQL.name)) as database:
        _seed_quiz_backfill(database._engine, "data_api_sql")
        for _ in range(2):
            with database.transaction() as transaction:
                for statement in _statements(VOID_SQL.read_text(encoding="utf-8")):
                    transaction.execute(statement)
            _assert_answer_keys(database._engine)
        _assert_void_backfilled(database._engine)


def test_revision_matches_the_orm_models(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()

    assert [d for d in differences if any(table in str(d) for table in QUIZ_TABLES)] == []


REJECTED_VALUES = [
    ("quiz_sets", {"chapter_index": -1}),
    ("quiz_sets", {"dropped": -1}),
    ("quiz_questions", {"stage": "review"}),
    ("quiz_questions", {"question_type": "essay"}),
    ("quiz_questions", {**ANSWERED, "error_cause": "bad_luck"}),
    ("quiz_questions", {**ANSWERED, "correct": True, "error_cause": "structural_gap"}),
    ("quiz_questions", {"error_cause": "structural_gap"}),
    ("quiz_questions", {**ANSWERED, "revealed_at": "2026-12-01"}),
    ("quiz_questions", {**ANSWERED, "user_answer": None}),
    ("quiz_questions", {**ANSWERED, "correct": None}),
]


def test_each_path_rejects_the_value(migrated):
    for table, override in REJECTED_VALUES:
        row = {**(SET_ROW if table == "quiz_sets" else QUESTION_ROW), **override}

        with migrated.begin() as connection, pytest.raises(IntegrityError) as raised:
            _insert(connection, table, row)

        # 23514 is a CHECK violation; a missing constraint would surface as the 23503 foreign-key violation.
        assert raised.value.orig.pgcode == "23514", override


def test_each_path_keeps_a_question_whose_evidence_goes_and_drops_it_with_its_set(request, migrated):
    path = request.node.callspec.params["migrated"]
    references = text("SELECT point_id, answer_id FROM quiz_questions")

    with migrated.begin() as connection:
        _seed(connection, path)
        connection.execute(text("DELETE FROM knowledge_points"))  # its answers cascade
        assert [tuple(row) for row in connection.execute(references)] == [(None, None)]
        connection.execute(text("DELETE FROM quiz_sets"))
        assert connection.execute(references).all() == []
