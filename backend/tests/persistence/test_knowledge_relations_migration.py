"""Both migration paths turn the prerequisite edges into relations and enforce the relation table."""

from __future__ import annotations

from datetime import datetime

import pytest
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError

from alembic import command
from app.persistence.migrations import _statements
from tests.learning.conftest import SQL_DIRECTORY, scratch_data_api_database
from tests.persistence.test_knowledge_points_migration import _alembic_config, fresh_database_url  # noqa: F401

RELATIONS_REVISION = "a3d5e7f9b1c2"
OLD_TABLE = "knowledge_point_prerequisites"
CREATED = datetime(2026, 12, 1, 9, 30)
IDS = [f"00000000-0000-4000-8000-00000000000{digit}" for digit in (1, 2, 3)]
INSERT_OLD = text(f"INSERT INTO {OLD_TABLE} (point_id, prerequisite_id, created_at) VALUES (:point, :needs, :created)")
RELATIONS = text(
    "SELECT from_id::text, to_id::text, kind, state, source, confidence, quote, quote_task_id, created_at, updated_at "
    "FROM knowledge_relations ORDER BY from_id, to_id"
)


def _seed_points(connection) -> None:
    for point_id in IDS:
        connection.execute(
            text(
                "INSERT INTO knowledge_points (id, clerk_user_id, term, term_key, kind, definition, mastery, "
                "mastery_source, created_at, updated_at) VALUES (:id, 'kr-owner', :term, :term, 'concept', '', 0, "
                "'computed', now(), now())"
            ),
            # The id is TEXT on the Alembic schema and UUID on the Data API schema.
            {"id": point_id, "term": f"term {point_id[-1]}"},
        )


def _seed_owner(connection) -> None:
    connection.execute(
        text(
            "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
            "VALUES ('kr-owner', 'kr-owner', 'user', 0, now(), now())"
        )
    )


def _seed_edges(connection) -> None:
    a, b, c = IDS
    for point, needs in ((b, a), (a, c)):
        connection.execute(INSERT_OLD, {"point": point, "needs": needs, "created": CREATED})


def _expected(created: datetime) -> list[tuple]:
    a, b, c = IDS
    edge = ("prerequisite", "accepted", "manual", None, None, None, created, created)
    return [(a, b, *edge), (c, a, *edge)]


def test_revision_moves_every_edge_to_an_accepted_manual_relation_and_downgrades_back(fresh_database_url):  # noqa: F811
    config = _alembic_config()
    before = ScriptDirectory.from_config(config).get_revision(RELATIONS_REVISION).down_revision
    command.upgrade(config, before)
    scratch = create_engine(fresh_database_url)
    a, b, c = IDS
    try:
        with scratch.begin() as connection:
            _seed_owner(connection)
            _seed_points(connection)
            _seed_edges(connection)

        command.upgrade(config, "head")

        with scratch.begin() as connection:
            assert OLD_TABLE not in inspect(connection).get_table_names()
            assert [tuple(row) for row in connection.execute(RELATIONS)] == _expected(CREATED)
            # What only the relation table can express stays behind on the way down.
            connection.execute(
                text(
                    "INSERT INTO knowledge_relations (from_id, to_id, kind, state, source, created_at, updated_at) "
                    "VALUES (:a, :b, 'contains', 'accepted', 'manual', now(), now()), "
                    "(:b, :c, 'prerequisite', 'rejected', 'manual', now(), now())"
                ),
                {"a": a, "b": b, "c": c},
            )

        command.downgrade(config, before)

        with scratch.begin() as connection:
            assert "knowledge_relations" not in inspect(connection).get_table_names()
            restored = connection.execute(
                text(f"SELECT point_id, prerequisite_id, created_at FROM {OLD_TABLE} ORDER BY point_id")
            )
            assert [tuple(row) for row in restored] == [(a, c, CREATED), (b, a, CREATED)]
    finally:
        scratch.dispose()


def test_data_api_migration_moves_every_edge_to_an_accepted_manual_relation():
    before = [
        SQL_DIRECTORY / name
        for name in (
            "0014_knowledge_points.sql",
            "0015_knowledge_point_prerequisites.sql",
            "0024_knowledge_point_trash.sql",
        )
    ]
    with scratch_data_api_database(*before) as database:
        with database.transaction() as transaction:
            for point_id in IDS:
                transaction.execute(
                    "INSERT INTO knowledge_points (id, clerk_user_id, term, term_key) "
                    "VALUES (:id, 'kr-owner', CAST(:term AS TEXT), CAST(:term AS TEXT))",
                    {"id": point_id, "term": f"term {point_id[-1]}"},
                )
            _seed_edges(transaction._connection)

        with database.transaction() as transaction:
            for statement in _statements((SQL_DIRECTORY / "0046_knowledge_relations.sql").read_text(encoding="utf-8")):
                transaction.execute(statement)

        with database.transaction() as transaction:
            rows = transaction._connection.execute(RELATIONS).all()
            tables = transaction.query(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()"
            )
    migrated = [(*row[:8], row[8].replace(tzinfo=None), row[9].replace(tzinfo=None)) for row in rows]
    # TIMESTAMPTZ reads back in the session's time zone, which is the one the edges were written in.
    assert migrated == _expected(CREATED)
    assert {row["table_name"] for row in tables} == {
        "knowledge_points",
        "knowledge_answers",
        "knowledge_relations",
        "knowledge_relation_trash",
    }


@pytest.fixture(params=["alembic", "data_api"])
def relation_schema(request):
    """A migrated schema of each path, holding three points."""
    if request.param == "data_api":
        names = ("0014_knowledge_points.sql", "0015_knowledge_point_prerequisites.sql", "0046_knowledge_relations.sql")
        with scratch_data_api_database(*(SQL_DIRECTORY / name for name in names)) as database:
            engine = database._engine
            with engine.begin() as connection:
                for point_id in IDS:
                    connection.execute(
                        text(
                            "INSERT INTO knowledge_points (id, clerk_user_id, term, term_key) "
                            "VALUES (:id, 'kr-owner', :id, :id)"
                        ),
                        {"id": point_id},
                    )
            yield engine
        return
    url = request.getfixturevalue("fresh_database_url")
    command.upgrade(_alembic_config(), "head")
    engine = create_engine(url)
    try:
        with engine.begin() as connection:
            _seed_owner(connection)
            _seed_points(connection)
        yield engine
    finally:
        engine.dispose()


def _insert(connection, **override) -> None:
    row = {
        "from_id": IDS[0],
        "to_id": IDS[1],
        "kind": "prerequisite",
        "state": "suggested",
        "source": "model",
        "confidence": 50,
        "quote": "A sentence.",
        "quote_task_id": "note",
        **override,
    }
    # The Alembic schema takes its timestamps from the application.
    columns = [*row, "created_at", "updated_at"]
    values = [*(f":{name}" for name in row), "now()", "now()"]
    connection.execute(
        text(f"INSERT INTO knowledge_relations ({', '.join(columns)}) VALUES ({', '.join(values)})"), row
    )


MANUAL = {"source": "manual", "confidence": None, "quote": None, "quote_task_id": None}


REJECTED_RELATIONS = [
    {"to_id": IDS[0]},
    {"kind": "friend"},
    {"state": "maybe"},
    {"source": "guess"},
    {"kind": "similar", "from_id": IDS[1], "to_id": IDS[0]},
    {"confidence": 101},
    {"confidence": -1},
    {"quote": ""},
    {"quote": "x" * 501},
    {"confidence": None},
    {"quote": None},
    {"quote_task_id": None},
    {**MANUAL, "confidence": 10},
    {**MANUAL, "quote": "A sentence."},
    {**MANUAL, "quote_task_id": "note"},
]


def test_the_relation_table_checks_values_keeps_one_row_per_key_and_follows_its_points(relation_schema):
    for override in REJECTED_RELATIONS:
        with relation_schema.begin() as connection, pytest.raises(IntegrityError) as raised:
            _insert(connection, **override)
        assert raised.value.orig.pgcode == "23514", override
    count = text("SELECT count(*) FROM knowledge_relations")
    with relation_schema.begin() as connection:
        _insert(connection)
        _insert(connection, **MANUAL, kind="similar")
        _insert(connection, kind="contains", from_id=IDS[2], to_id=IDS[0])
    with relation_schema.begin() as connection, pytest.raises(IntegrityError) as duplicate:
        _insert(connection, state="rejected")
    with relation_schema.begin() as connection, pytest.raises(IntegrityError) as dangling:
        _insert(connection, to_id="00000000-0000-4000-8000-000000000009")
    with relation_schema.begin() as connection:
        connection.execute(text("DELETE FROM knowledge_points WHERE id = :id"), {"id": IDS[1]})
        assert connection.execute(count).scalar() == 1
        connection.execute(text("DELETE FROM knowledge_points WHERE id = :id"), {"id": IDS[2]})
        assert connection.execute(count).scalar() == 0

    assert (duplicate.value.orig.pgcode, dangling.value.orig.pgcode) == ("23505", "23503")
