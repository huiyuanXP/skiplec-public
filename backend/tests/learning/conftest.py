"""Fixtures that run the learning stores on both persistence backends.

The SQLAlchemy store uses the test database through the ORM models. The Data
API store runs its real SQL, parameter style included, against a scratch
PostgreSQL schema created from the migrations listed in `MIGRATIONS`.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import timezone
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import create_engine, event, text
from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.learning.answer_log import AnswerLog
from app.learning.knowledge_backend import get_answer_log, get_change_store, get_suggestion_store
from app.learning.point_changes import PointChangeStore
from app.learning.service import ImportOutcome, KnowledgeService
from app.learning.sqlalchemy_progress_store import SqlAlchemyProgressStore
from app.learning.sqlalchemy_quiz_store import SqlAlchemyQuizStore
from app.learning.sqlalchemy_relations import SqlAlchemyRelationStore
from app.learning.sqlalchemy_store import SqlAlchemyKnowledgeStore
from app.learning.suggestion_store import SuggestionStore
from app.persistence.data_api import _UUID_STRING, DataApiResponseTooLargeError
from app.persistence.knowledge_points import DataApiKnowledgeStore
from app.persistence.knowledge_relations import DataApiRelationStore
from app.persistence.migrations import _statements
from app.persistence.quiz import DataApiQuizStore
from app.persistence.reading_progress import DataApiProgressStore
from tests.cheatsheet.conftest import (  # noqa: F401  (fixtures shared with the progress route tests)
    Learner,
    Teacher,
    knowledge,
    learner,
    learners,
    other_learner,
    teacher,
)
from tests.conftest import create_user, delete_user

SQL_DIRECTORY = Path(__file__).parents[2] / "app" / "persistence" / "sql"
MIGRATIONS = [
    SQL_DIRECTORY / "0014_knowledge_points.sql",
    SQL_DIRECTORY / "0015_knowledge_point_prerequisites.sql",
    SQL_DIRECTORY / "0024_knowledge_point_trash.sql",
    SQL_DIRECTORY / "0032_knowledge_reviews_and_import.sql",
    SQL_DIRECTORY / "0041_checkpoints_retention.sql",
    SQL_DIRECTORY / "0046_knowledge_relations.sql",
    SQL_DIRECTORY / "0048_quiz.sql",
    SQL_DIRECTORY / "0052_knowledge_writers.sql",
    SQL_DIRECTORY / "0055_knowledge_source_note.sql",
    SQL_DIRECTORY / "0058_knowledge_suggestions.sql",
    SQL_DIRECTORY / "0063_quiz_voided_at.sql",
    SQL_DIRECTORY / "0064_knowledge_imports.sql",
    SQL_DIRECTORY / "0066_knowledge_changes.sql",
    SQL_DIRECTORY / "0068_plugin_documents.sql",
    SQL_DIRECTORY / "0071_note_suggestion_choice.sql",
]
PROGRESS_MIGRATIONS = [
    SQL_DIRECTORY / "0016_reading_progress.sql",
    SQL_DIRECTORY / "0033_chapter_manual_complete.sql",
    SQL_DIRECTORY / "0051_chapter_progress_placement.sql",
]


class _PostgresTransaction:
    """Executes Data API style SQL on a SQLAlchemy connection and decodes rows like the Data API."""

    def __init__(self, connection: Any) -> None:
        self._connection = connection

    @staticmethod
    def _decode(value: Any) -> Any:
        if hasattr(value, "astimezone"):
            return value.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")
        if isinstance(value, uuid.UUID):
            return str(value)
        return value

    @staticmethod
    def _hinted(parameters: dict[str, Any] | None) -> dict[str, Any]:
        # Like the RDS Data API, bind UUID-looking strings as `uuid` values, so TEXT columns need a CAST.
        return {
            name: uuid.UUID(value) if isinstance(value, str) and _UUID_STRING.fullmatch(value) else value
            for name, value in (parameters or {}).items()
        }

    def query(self, sql: str, parameters: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        result = self._connection.execute(text(sql), self._hinted(parameters))
        if not result.returns_rows:
            return []
        rows = [{name: self._decode(value) for name, value in row._mapping.items()} for row in result]
        if len(json.dumps(rows, ensure_ascii=False, default=str).encode("utf-8")) > 1024 * 1024:
            raise DataApiResponseTooLargeError("RDS Data API response exceeded the 1 MiB limit")
        return rows

    def execute(self, sql: str, parameters: dict[str, Any] | None = None) -> int:
        return self._connection.execute(text(sql), self._hinted(parameters)).rowcount


class _PostgresDataApiDatabase:
    def __init__(self, scratch_engine: Any) -> None:
        self._engine = scratch_engine

    @contextmanager
    def transaction(self) -> Iterator[_PostgresTransaction]:
        with self._engine.begin() as connection:
            yield _PostgresTransaction(connection)


@contextmanager
def scratch_data_api_database(*migrations: Path) -> Iterator[_PostgresDataApiDatabase]:
    """A scratch PostgreSQL schema built from Data API migration files, applied in order."""
    if engine.dialect.name != "postgresql":
        pytest.skip("The Data API SQL runs on PostgreSQL only")
    schema = f"kp_test_{uuid.uuid4().hex[:10]}"
    with engine.begin() as connection:
        connection.execute(text(f"CREATE SCHEMA {schema}"))
    scratch = create_engine(settings.DATABASE_URL, connect_args={"options": f"-csearch_path={schema}"})
    try:
        with scratch.begin() as connection:
            for migration in migrations:
                for statement in _statements(migration.read_text(encoding="utf-8")):
                    connection.execute(text(statement))
        yield _PostgresDataApiDatabase(scratch)
    finally:
        scratch.dispose()
        with engine.begin() as connection:
            connection.execute(text(f"DROP SCHEMA {schema} CASCADE"))


@pytest.fixture
def data_api_database() -> Iterator[_PostgresDataApiDatabase]:
    with scratch_data_api_database(*MIGRATIONS) as database:
        yield database


@pytest.fixture
def progress_database() -> Iterator[_PostgresDataApiDatabase]:
    with scratch_data_api_database(*PROGRESS_MIGRATIONS) as database:
        yield database


@pytest.fixture
def users() -> Iterator[tuple[str, str]]:
    names = [f"learner_{uuid.uuid4().hex[:10]}" for _ in range(2)]
    ids = tuple(create_user(name) for name in names)
    yield ids  # type: ignore[misc]
    for name in names:
        delete_user(name)


@pytest.fixture(params=["sqlalchemy", "data_api"])
def store(request: pytest.FixtureRequest, users: tuple[str, str]) -> Iterator[Any]:
    if request.param == "sqlalchemy":
        yield SqlAlchemyKnowledgeStore(lambda: Session(engine))
        # Rows reference auth_users, so remove them before the users go away.
        owners = {"a": users[0], "b": users[1]}
        with engine.begin() as connection:
            # Relations go with their points (ON DELETE CASCADE).
            for table in ("knowledge_reviews", "knowledge_answers", "knowledge_points"):
                connection.execute(text(f"DELETE FROM {table} WHERE clerk_user_id IN (:a, :b)"), owners)
    else:
        yield DataApiKnowledgeStore(request.getfixturevalue("data_api_database"))


@pytest.fixture
def suggestion_store(store: Any) -> SuggestionStore:
    if isinstance(store, DataApiKnowledgeStore):
        return SuggestionStore(store._database.transaction)
    return get_suggestion_store()


@pytest.fixture
def change_store(store: Any) -> PointChangeStore:
    """The edit and merge change store on the same backend and database as `store`."""
    if isinstance(store, DataApiKnowledgeStore):
        return PointChangeStore(store._database.transaction, "uuid")
    return get_change_store()


@pytest.fixture
def answer_log(store: Any) -> AnswerLog:
    """The answer log on the same backend and database as `store`."""
    if isinstance(store, DataApiKnowledgeStore):
        return AnswerLog(store._database.transaction)
    return get_answer_log()


@pytest.fixture
def service(
    store: Any,
    suggestion_store: SuggestionStore,
    change_store: PointChangeStore,
    answer_log: AnswerLog,
) -> KnowledgeService:
    """The knowledge service with its suggestion, change and answer stores on `store`'s backend."""
    return KnowledgeService(store, suggestions=suggestion_store, changes=change_store, answers=answer_log)


@pytest.fixture
def quiz_store(store: Any, users: tuple[str, str]) -> Iterator[Any]:
    """The quiz store on the same backend and database as `store`."""
    if isinstance(store, DataApiKnowledgeStore):
        yield DataApiQuizStore(store._database)
        return
    yield SqlAlchemyQuizStore(lambda: Session(engine))
    owners = {"a": users[0], "b": users[1]}
    with engine.begin() as connection:
        for table in ("quiz_questions", "quiz_sets"):
            connection.execute(text(f"DELETE FROM {table} WHERE clerk_user_id IN (:a, :b)"), owners)


@pytest.fixture
def relation_store(store: Any, request: pytest.FixtureRequest) -> Any:
    """The relation store on the same backend and database as `store`."""
    if isinstance(store, SqlAlchemyKnowledgeStore):
        return SqlAlchemyRelationStore(lambda: Session(engine))
    return DataApiRelationStore(request.getfixturevalue("data_api_database"))


@pytest.fixture(params=["sqlalchemy", "data_api"])
def progress_store(request: pytest.FixtureRequest, users: tuple[str, str]) -> Iterator[Any]:
    if request.param == "sqlalchemy":
        yield SqlAlchemyProgressStore(lambda: Session(engine))
        owners = {"a": users[0], "b": users[1]}
        with engine.begin() as connection:
            for table in ("note_chapter_reads", "note_chapter_progress", "note_reading_progress"):
                connection.execute(text(f"DELETE FROM {table} WHERE clerk_user_id IN (:a, :b)"), owners)
    else:
        yield DataApiProgressStore(request.getfixturevalue("progress_database"))


@pytest.fixture
def refresh_during_get(progress_store):
    database = progress_store._database._engine if isinstance(progress_store, DataApiProgressStore) else engine

    @contextmanager
    def interleave(refresh):
        # The reader still holds its connection, so the refresh commits on a second one.
        def after_query(_connection, _cursor, statement, *_args):
            assert "note_reading_progress" in statement
            refresh()

        event.listen(database, "after_cursor_execute", after_query, once=True)
        try:
            yield
        finally:
            event.remove(database, "after_cursor_execute", after_query)

    return interleave


def commit_import(
    service: KnowledgeService, user: str, course_id: str, content: bytes, *, import_id: str | None = None, **options
) -> ImportOutcome:
    """Preview an import and confirm it with the previewed plan under a fresh import ID."""
    preview = service.import_cards(user, course_id, content, **options)
    return service.import_cards(
        user,
        course_id,
        content,
        commit=True,
        import_id=import_id or uuid.uuid4().hex,
        plan_version=preview.plan.plan_version,
        **options,
    )
