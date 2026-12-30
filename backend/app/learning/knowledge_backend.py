"""Knowledge storage and service for the configured persistence backend."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.learning.answer_log import AnswerLog
from app.learning.point_changes import PointChangeStore
from app.learning.service import KnowledgeService
from app.learning.sqlalchemy_store import SqlAlchemyKnowledgeStore
from app.learning.store import KnowledgeStore
from app.learning.suggestion_store import SuggestionStore, Transaction
from app.persistence import knowledge_points
from app.persistence.locking import active_transaction
from app.persistence.sql_transaction import SqlTransaction


@contextmanager
def _transaction() -> Iterator[Transaction]:
    active = active_transaction()
    data_api = settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"
    if active is not None:
        yield active if data_api else SqlTransaction(active)
    elif data_api:
        with knowledge_points.default_database().transaction() as tx:
            yield tx
    else:
        with engine.begin() as connection:
            yield SqlTransaction(connection)


def get_suggestion_store() -> SuggestionStore:
    return SuggestionStore(_transaction)


def get_knowledge_store() -> KnowledgeStore:
    """The store of the configured persistence backend."""
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        return knowledge_points.DataApiKnowledgeStore()
    return SqlAlchemyKnowledgeStore(lambda: Session(engine))


def get_knowledge_service() -> KnowledgeService:
    """The service over the configured persistence backend."""
    return KnowledgeService(get_knowledge_store())


def get_answer_log() -> AnswerLog:
    """The answer history of the configured persistence backend."""
    return AnswerLog(_transaction)


def get_change_store() -> PointChangeStore:
    """The edit and merge change records of the configured persistence backend."""
    data_api = settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"
    return PointChangeStore(_transaction, "uuid" if data_api else "text")
