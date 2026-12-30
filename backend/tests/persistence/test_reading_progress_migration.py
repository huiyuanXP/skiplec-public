"""The reading-progress Alembic revisions and Data API SQL keep stored progress."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, SQLModel

from alembic import command
from app.core.config import settings
from app.core.db import engine
from app.learning.chapters import note_chapters
from app.learning.progress_merge import NoteStructure, ReadBatch, chapters_digest, merge_report, note_digest
from app.learning.quiz_placement import outline_of
from app.learning.sqlalchemy_progress_store import SqlAlchemyProgressStore
from app.persistence.migrations import _statements
from app.persistence.reading_progress import DataApiProgressStore
from tests.learning.conftest import scratch_data_api_database

BACKEND = Path(__file__).parents[2]
SQL_DIRECTORY = BACKEND / "app" / "persistence" / "sql"


PROGRESS_TABLES = {"note_reading_progress", "note_chapter_progress", "note_chapter_reads"}


PLACEMENT_REVISION = "b6c8d0e2f4a6"
PREVIOUS_REVISION = "c9e1f2a3b4d5"
PLACEMENT_SQL = SQL_DIRECTORY / "0051_chapter_progress_placement.sql"

LINKED = datetime(2026, 12, 1, 9, 30)
UPDATED = datetime(2026, 12, 1, 10, 0)
QUOTED_TITLE = '梯度 "下降" 与 \'引号\''
LEGACY_NOTES = (
    {
        "clerk_user_id": "mig-user-1",
        "task_id": "dup",
        "furthest_permille": 750,
        "linked_at": LINKED,
        "updated_at": UPDATED,
    },
    {
        "clerk_user_id": "mig-user-1",
        "task_id": "no-chapters",
        "furthest_permille": 250,
        "linked_at": None,
        "updated_at": UPDATED,
    },
    {
        "clerk_user_id": "mig-user-2",
        "task_id": "dup",
        "furthest_permille": 500,
        "linked_at": LINKED,
        "updated_at": UPDATED,
    },
)
LEGACY_CHAPTERS = (
    {
        "clerk_user_id": "mig-user-1",
        "task_id": "dup",
        "chapter_index": 0,
        "title": "Review",
        "read_permille": 500,
        "point_ids": '["point-a"]',
        "manual_complete": True,
    },
    {
        "clerk_user_id": "mig-user-1",
        "task_id": "dup",
        "chapter_index": 1,
        "title": "Review",
        "read_permille": 250,
        "point_ids": "[]",
        "manual_complete": False,
    },
    {
        "clerk_user_id": "mig-user-1",
        "task_id": "dup",
        "chapter_index": 2,
        "title": QUOTED_TITLE,
        "read_permille": 1000,
        "point_ids": "[]",
        "manual_complete": True,
    },
    {
        "clerk_user_id": "mig-user-1",
        "task_id": "dup",
        "chapter_index": 3,
        "title": "Unread",
        "read_permille": 0,
        "point_ids": "[]",
        "manual_complete": False,
    },
    {
        "clerk_user_id": "mig-user-1",
        "task_id": "dup",
        "chapter_index": 4,
        "title": "Marked",
        "read_permille": 0,
        "point_ids": "[]",
        "manual_complete": True,
    },
    {
        "clerk_user_id": "mig-user-2",
        "task_id": "dup",
        "chapter_index": 0,
        "title": "另一个标题",
        "read_permille": 750,
        "point_ids": "[]",
        "manual_complete": False,
    },
)

_INSERT_NOTE = text(
    "INSERT INTO note_reading_progress "
    "(clerk_user_id, task_id, furthest_permille, linked_at, updated_at) "
    "VALUES (CAST(:clerk_user_id AS TEXT), CAST(:task_id AS TEXT), CAST(:furthest_permille AS INTEGER), "
    "CAST(:linked_at AS TIMESTAMP), CAST(:updated_at AS TIMESTAMP))"
)
_INSERT_CHAPTER = text(
    "INSERT INTO note_chapter_progress "
    "(clerk_user_id, task_id, chapter_index, title, read_permille, point_ids, manual_complete) "
    "VALUES (CAST(:clerk_user_id AS TEXT), CAST(:task_id AS TEXT), CAST(:chapter_index AS INTEGER), "
    "CAST(:title AS TEXT), CAST(:read_permille AS INTEGER), CAST(:point_ids AS TEXT), "
    "CAST(:manual_complete AS BOOLEAN))"
)


def _seed_legacy(connection, *, with_users: bool) -> None:
    if with_users:
        for user in sorted({note["clerk_user_id"] for note in LEGACY_NOTES}):
            connection.execute(
                text(
                    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                    "VALUES (:user, :user, 'user', 0, :now, :now)"
                ),
                {"user": user, "now": UPDATED},
            )
    for note in sorted(LEGACY_NOTES, key=lambda item: (item["clerk_user_id"], item["task_id"])):
        connection.execute(_INSERT_NOTE, note)
    for chapter in sorted(
        LEGACY_CHAPTERS,
        key=lambda item: (item["clerk_user_id"], item["task_id"], item["chapter_index"]),
    ):
        connection.execute(_INSERT_CHAPTER, chapter)


def _chapter_snapshot(rows) -> list[tuple]:
    return [
        (
            row["clerk_user_id"],
            row["task_id"],
            int(row["chapter_index"]),
            row["title"],
            int(row["read_permille"]),
            tuple(json.loads(row["point_ids"])),
            bool(row["manual_complete"]),
        )
        for row in rows
    ]


def _expected_chapters() -> list[tuple]:
    return [
        (
            chapter["clerk_user_id"],
            chapter["task_id"],
            chapter["chapter_index"],
            chapter["title"],
            chapter["read_permille"],
            tuple(json.loads(chapter["point_ids"])),
            chapter["manual_complete"],
        )
        for chapter in sorted(
            LEGACY_CHAPTERS,
            key=lambda item: (item["clerk_user_id"], item["task_id"], item["chapter_index"]),
        )
    ]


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

    progress_differences = [d for d in differences if any(table in str(d) for table in PROGRESS_TABLES)]
    assert progress_differences == []


REJECTED_VALUES = [
    ("note_reading_progress", {"clerk_user_id": "nobody", "task_id": "t", "furthest_permille": 1001, "updated_at": "2026-12-10", "note_digest": ""}),
    ("note_reading_progress", {"clerk_user_id": "nobody", "task_id": "t", "furthest_permille": -1, "updated_at": "2026-12-10", "note_digest": ""}),
    ("note_chapter_progress", {"clerk_user_id": "nobody", "task_id": "t", "chapter_index": -1}),
    ("note_chapter_progress", {"clerk_user_id": "nobody", "task_id": "t", "chapter_index": 0, "read_permille": 1001}),
    ("note_chapter_progress", {"clerk_user_id": "nobody", "task_id": "t", "chapter_index": 0, "title": "x" * 201}),
    ("note_chapter_reads", {"clerk_user_id": "nobody", "task_id": "t", "read_no": -1}),
    ("note_chapter_reads", {"clerk_user_id": "nobody", "task_id": "t", "read_no": 0, "chapter_index": -1}),
    ("note_chapter_reads", {"clerk_user_id": "nobody", "task_id": "t", "read_no": 0, "read_permille": 1001}),
    ("note_chapter_reads", {"clerk_user_id": "nobody", "task_id": "t", "read_no": 0, "read_permille": -1}),
    ("note_chapter_reads", {"clerk_user_id": "nobody", "task_id": "t", "read_no": 0, "title": "x" * 201}),
]


def test_revision_enforces_the_value_checks_of_the_sql_migration(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        for table, values in REJECTED_VALUES:
            columns = ", ".join(values)
            placeholders = ", ".join(f":{name}" for name in values)
            with scratch.begin() as connection, pytest.raises(IntegrityError) as raised:
                connection.execute(text(f"INSERT INTO {table} ({columns}) VALUES ({placeholders})"), values)

            # 23514 is a CHECK violation; a missing constraint would surface as the 23503 foreign-key violation.
            assert raised.value.orig.pgcode == "23514", values
    finally:
        scratch.dispose()


# The report statement sent by applications that predate the placement migration.
_LEGACY_REPORT = text("""
INSERT INTO note_reading_progress (clerk_user_id, task_id, furthest_permille, linked_at, updated_at)
VALUES (
    CAST(:clerk_user_id AS TEXT), CAST(:task_id AS TEXT), :furthest_permille,
    CAST(:linked_at AS TIMESTAMPTZ), CURRENT_TIMESTAMP
)
ON CONFLICT (clerk_user_id, task_id) DO UPDATE
SET furthest_permille = GREATEST(note_reading_progress.furthest_permille, EXCLUDED.furthest_permille),
    linked_at = COALESCE(EXCLUDED.linked_at, note_reading_progress.linked_at),
    updated_at = CURRENT_TIMESTAMP
""")


def _snapshot(connection):
    return {
        table: connection.execute(text(f"SELECT * FROM {table} ORDER BY {order}")).mappings().all()
        for table, order in (
            ("note_reading_progress", "clerk_user_id, task_id"),
            ("note_chapter_progress", "clerk_user_id, task_id, chapter_index"),
            ("note_chapter_reads", "clerk_user_id, task_id, read_no"),
        )
    }


def _assert_migrated(connection):
    inspector = inspect(connection)
    columns = {c["name"]: c for c in inspector.get_columns("note_reading_progress")}
    assert {"note_digest", "outline", "chapters_digest"} <= columns.keys()
    assert not columns["note_digest"]["nullable"]
    assert columns["note_digest"]["default"] is None
    assert "origin_digest" not in {c["name"] for c in inspector.get_columns("note_chapter_progress")}
    snapshot = _snapshot(connection)
    notes = snapshot["note_reading_progress"]
    assert len(notes) == len(LEGACY_NOTES)
    by_key = {(row["clerk_user_id"], row["task_id"]): row for row in notes}
    for note in LEGACY_NOTES:
        row = by_key[(note["clerk_user_id"], note["task_id"])]
        assert row["furthest_permille"] == note["furthest_permille"]
        linked = row["linked_at"]
        assert (linked.replace(tzinfo=None) if linked else None) == note["linked_at"]
        assert row["note_digest"] == row["chapters_digest"] == ""
        assert row["outline"] == "[]"
    assert _chapter_snapshot(snapshot["note_chapter_progress"]) == _expected_chapters()
    assert [dict(row) for row in snapshot["note_chapter_reads"]] == [
        {
            "clerk_user_id": c["clerk_user_id"],
            "task_id": c["task_id"],
            "read_no": c["chapter_index"],
            "chapter_index": c["chapter_index"],
            "read_permille": c["read_permille"],
            "manual_complete": c["manual_complete"],
            "origin_digest": "",
            "title": "",
            "digest": "",
            "outline": "[]",
        }
        for c in LEGACY_CHAPTERS if c["read_permille"] or c["manual_complete"]
    ]
    return snapshot


def _assert_downgraded(connection):
    inspector = inspect(connection)
    assert not inspector.has_table("note_chapter_reads")
    columns = {c["name"] for c in inspector.get_columns("note_reading_progress")}
    assert not {"note_digest", "outline", "chapters_digest"} & columns
    assert "origin_digest" not in {c["name"] for c in inspector.get_columns("note_chapter_progress")}
    rows = connection.execute(text("SELECT clerk_user_id, task_id, furthest_permille FROM note_reading_progress"))
    assert {(row[0], row[1]): row[2] for row in rows} == {
        (note["clerk_user_id"], note["task_id"]): note["furthest_permille"] for note in LEGACY_NOTES
    }
    chapters = connection.execute(
        text("SELECT * FROM note_chapter_progress ORDER BY clerk_user_id, task_id, chapter_index")
    ).mappings()
    assert _chapter_snapshot(chapters) == _expected_chapters()


def _assert_cutover(scratch, progress):
    user, task = "mig-user-1", "dup"
    before = progress.get_note_progress(user, task)
    assert before is not None
    markdown = (
        "## Review\nfirst body\n\n"
        "## Review\nsecond body\n\n"
        f"## {QUOTED_TITLE}\nthird body\n"
        "## Unread\nfourth body\n"
        "## Marked\nfifth body\n"
    )
    parsed = tuple(note_chapters(markdown, "note"))
    assert [chapter.title for chapter in parsed] == [chapter.title for chapter in before.chapters]
    structure = NoteStructure(
        note_digest(markdown),
        parsed,
        tuple(chapter.point_ids for chapter in before.chapters),
        before.linked_at or LINKED.replace(tzinfo=UTC),
        baseline=parsed,
    )
    after = progress.update(
        user,
        task,
        lambda state: merge_report(
            state,
            furthest_fraction=before.furthest_fraction,
            batches=[ReadBatch(structure.note_digest, len(parsed), {})],
            structure=structure,
        ),
    )
    assert after is not None
    assert after.furthest_fraction == before.furthest_fraction
    assert after.linked_at == before.linked_at
    assert after.note_digest == structure.note_digest
    assert after.chapters == before.chapters
    captured = []
    assert progress.update(user, task, lambda state: captured.append(state) or None) is None
    state = captured[0]
    assert state.outline == outline_of(parsed)
    assert state.chapters_digest == chapters_digest(parsed)
    assert [(r.no, r.chapter_index, r.origin_digest) for r in state.reads] == [
        (c.index, c.index, state.outline[c.index].digest)
        for c in before.chapters if c.read_fraction or c.manual_complete
    ]

    with scratch.connect() as connection:
        saved = _snapshot(connection)
    with pytest.raises(IntegrityError) as raised, scratch.begin() as connection:
        connection.execute(
            _LEGACY_REPORT,
            {"clerk_user_id": user, "task_id": task, "furthest_permille": 999, "linked_at": UPDATED},
        )
    assert raised.value.orig.pgcode == "23502"
    assert raised.value.orig.diag.column_name == "note_digest"
    with scratch.connect() as connection:
        assert _snapshot(connection) == saved
    assert progress.get_note_progress(user, task) == after
    updated = progress.update(
        user,
        task,
        lambda current: merge_report(
            current,
            furthest_fraction=0.9,
            batches=[ReadBatch(structure.note_digest, len(parsed), {0: 0.8})],
            structure=None,
        ),
    )
    assert updated.furthest_fraction == 0.9
    assert updated.chapters[0].read_fraction == 0.8
    assert progress.get_note_progress(user, task) == updated
    # Restore the seed to check all the original values across downgrade and re-upgrade.
    assert progress.update(user, task, lambda _: state).chapters == before.chapters


def test_placement_revision_backfills_reads_and_keeps_progress(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            assert "note_digest" not in {c["name"] for c in inspect(connection).get_columns("note_reading_progress")}
            _seed_legacy(connection, with_users=True)
        command.upgrade(config, "head")
        with scratch.connect() as connection:
            _assert_migrated(connection)
        _assert_cutover(scratch, SqlAlchemyProgressStore(lambda: Session(scratch)))
        command.downgrade(config, PREVIOUS_REVISION)
        with scratch.connect() as connection:
            _assert_downgraded(connection)
        command.upgrade(config, "head")
        with scratch.connect() as connection:
            _assert_migrated(connection)
    finally:
        scratch.dispose()


def test_data_api_placement_sql_backfills_like_alembic_and_repeats_safely():
    statements = _statements(PLACEMENT_SQL.read_text(encoding="utf-8"))
    legacy = (
        SQL_DIRECTORY / "0016_reading_progress.sql",
        SQL_DIRECTORY / "0033_chapter_manual_complete.sql",
    )
    with scratch_data_api_database(*legacy) as database:
        with database.transaction() as transaction:
            _seed_legacy(transaction._connection, with_users=False)

        def upgrade():
            with database.transaction() as transaction:
                for statement in statements:
                    transaction.execute(statement)

        upgrade()
        with database._engine.connect() as connection:
            initial = _assert_migrated(connection)
        upgrade()
        with database._engine.connect() as connection:
            assert _snapshot(connection) == initial

        _assert_cutover(database._engine, DataApiProgressStore(database))
        with database.transaction() as transaction:
            transaction.execute(
                """UPDATE note_reading_progress SET outline = :outline WHERE clerk_user_id = :user""",
                {"outline": '[["custom-title", "body-digest"]]', "user": "mig-user-2"},
            )
            transaction.execute("UPDATE note_chapter_reads SET read_no = read_no + 10")
            saved = _snapshot(transaction._connection)
        upgrade()
        with database._engine.begin() as connection:
            assert _snapshot(connection) == saved
            # Data API migrations are forward-only. Exercise the shared schema rollback on the SQL tables.
            revision = ScriptDirectory.from_config(_alembic_config()).get_revision(PLACEMENT_REVISION)
            with Operations.context(MigrationContext.configure(connection)):
                revision.module.downgrade()
            _assert_downgraded(connection)
        upgrade()
        with database._engine.connect() as connection:
            _assert_migrated(connection)
