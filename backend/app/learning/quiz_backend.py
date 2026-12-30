"""The `QuizStore` of the configured persistence backend."""

from __future__ import annotations

from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.learning.quiz_store import QuizStore
from app.learning.sqlalchemy_quiz_store import SqlAlchemyQuizStore
from app.persistence.quiz import DataApiQuizStore


def get_quiz_store() -> QuizStore:
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        return DataApiQuizStore()
    return SqlAlchemyQuizStore(lambda: Session(engine))
