"""SQLAlchemy implementation of `QuizStore` (local Compose and Railway)."""

from __future__ import annotations

from collections.abc import Callable, Collection, Iterator, Mapping
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import and_, case, delete, func, update
from sqlalchemy import select as select_columns
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.sql.elements import ColumnElement
from sqlmodel import Session, col, select

from app.core.db_models import KnowledgePointRow, QuizQuestionRow, QuizSetRow
from app.learning.completion import QuizResult
from app.learning.legacy_digests import UpgradedOrigin
from app.learning.quiz_store import ChapterPlace, QuizQuestion, QuizSet, QuizStoreError, Settlement
from app.persistence.locking import active_transaction
from app.persistence.quiz import (
    encode_outline,
    point_ids,
    question_from_row,
    question_values,
    set_from_row,
    set_values,
    with_points,
)

_SCORING_QUESTION = and_(
    col(QuizQuestionRow.answered_at).is_not(None),
    col(QuizQuestionRow.voided_at).is_(None),
)


def _naive_utc(value: datetime | None) -> datetime | None:
    return None if value is None else value.astimezone(UTC).replace(tzinfo=None)


def close_question(
    session: Session,
    clerk_user_id: str,
    question_id: str,
    settlement: Settlement,
    answer_id: str | None = None,
) -> bool:
    """Settle an open question inside the caller's transaction; False when it is closed or not the user's."""
    closed = session.execute(
        update(QuizQuestionRow)
        .where(
            col(QuizQuestionRow.id) == question_id,
            col(QuizQuestionRow.clerk_user_id) == clerk_user_id,
            col(QuizQuestionRow.answered_at).is_(None),
            col(QuizQuestionRow.revealed_at).is_(None),
        )
        .values(
            answered_at=_naive_utc(settlement.answered_at),
            revealed_at=_naive_utc(settlement.revealed_at),
            user_answer=settlement.user_answer,
            correct=settlement.correct,
            reason=settlement.reason,
            error_cause=None if settlement.error_cause is None else settlement.error_cause.value,
            feedback=settlement.feedback,
            answer_id=answer_id,
        )
    )
    return closed.rowcount == 1  # type: ignore[attr-defined]


def _delete_sets(session: Session, *conditions: ColumnElement[bool]) -> None:
    # Questions first: SQLite cascades only with foreign keys switched on.
    doomed = select_columns(col(QuizSetRow.id)).where(*conditions)
    session.execute(delete(QuizQuestionRow).where(col(QuizQuestionRow.set_id).in_(doomed)))
    session.execute(delete(QuizSetRow).where(*conditions))


@contextmanager
def _failures(operation: str) -> Iterator[None]:
    try:
        yield
    except SQLAlchemyError as exc:
        raise QuizStoreError(operation) from exc


class SqlAlchemyQuizStore:
    def __init__(self, session_factory: Callable[[], Session]) -> None:
        self._session_factory = session_factory

    def _joined(self) -> Session:
        """A session on the transaction of the caller's named lock, or one of its own.

        Committing a session bound to the lock's connection leaves that transaction to the lock.
        """
        active = active_transaction()
        return self._session_factory() if active is None else Session(bind=active)

    def list_sets(self, clerk_user_id: str, task_id: str) -> list[QuizSet]:
        with _failures("Quiz listing failed"), self._joined() as session:
            set_rows = session.exec(
                select(QuizSetRow)
                .where(
                    col(QuizSetRow.clerk_user_id) == clerk_user_id,
                    col(QuizSetRow.task_id) == task_id,
                )
                .order_by(col(QuizSetRow.created_at).desc(), col(QuizSetRow.id).desc())
            ).all()
            question_rows = session.exec(
                select(QuizQuestionRow)
                .where(
                    col(QuizQuestionRow.clerk_user_id) == clerk_user_id,
                    col(QuizQuestionRow.set_id).in_([row.id for row in set_rows]),
                )
                .order_by(col(QuizQuestionRow.position), col(QuizQuestionRow.id))
            ).all()
            questions: dict[str, list[QuizQuestion]] = {}
            for row in question_rows:
                questions.setdefault(row.set_id, []).append(question_from_row(row.model_dump()))
            return [set_from_row(row.model_dump(), questions.get(row.id, ())) for row in set_rows]

    def get_question(self, clerk_user_id: str, question_id: str) -> QuizQuestion | None:
        with _failures("Quiz question lookup failed"), self._session_factory() as session:
            row = session.exec(
                select(QuizQuestionRow).where(
                    col(QuizQuestionRow.id) == question_id,
                    col(QuizQuestionRow.clerk_user_id) == clerk_user_id,
                )
            ).first()
            return None if row is None else question_from_row(row.model_dump())

    def add_set(self, clerk_user_id: str, quiz_set: QuizSet) -> QuizSet:
        with _failures("Quiz set could not be saved"), self._joined() as session:
            if wanted := point_ids(quiz_set):
                existing = session.exec(
                    select(col(KnowledgePointRow.id))
                    .where(
                        col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
                        col(KnowledgePointRow.id).in_(wanted),
                    )
                    .with_for_update(read=True, key_share=True)
                ).all()
                quiz_set = with_points(quiz_set, set(existing))
            values = set_values(quiz_set)
            values["created_at"] = _naive_utc(quiz_set.created_at)
            session.add(QuizSetRow(clerk_user_id=clerk_user_id, **values))
            session.flush()
            for question in quiz_set.questions:
                columns: dict[str, Any] = question_values(question)
                columns["answered_at"] = _naive_utc(columns["answered_at"])
                columns["revealed_at"] = _naive_utc(columns["revealed_at"])
                session.add(QuizQuestionRow(clerk_user_id=clerk_user_id, **columns))
            session.flush()
            if quiz_set.chapter_index is not None:
                self._delete_superseded(session, clerk_user_id, quiz_set)
            session.commit()
        return quiz_set

    @staticmethod
    def _delete_superseded(session: Session, clerk_user_id: str, quiz_set: QuizSet) -> None:
        """Keep the new set and the one contributing the chapter's score."""
        others: list[ColumnElement[bool]] = [
            col(QuizSetRow.clerk_user_id) == clerk_user_id,
            col(QuizSetRow.task_id) == quiz_set.task_id,
            col(QuizSetRow.chapter_index) == quiz_set.chapter_index,
            col(QuizSetRow.id) != quiz_set.id,
        ]
        scoring = select_columns(col(QuizQuestionRow.set_id)).where(_SCORING_QUESTION)
        kept = session.exec(
            select(col(QuizSetRow.id))
            .where(*others, col(QuizSetRow.id).in_(scoring))
            .order_by(col(QuizSetRow.created_at).desc(), col(QuizSetRow.id).desc())
            .limit(1)
        ).first()
        if kept is not None:
            others.append(col(QuizSetRow.id) != kept)
        _delete_sets(session, *others)

    def place_sets(self, clerk_user_id: str, places: Mapping[str, ChapterPlace]) -> None:
        if not places:
            return
        with _failures("Quiz sets could not be placed"), self._joined() as session:
            for set_id, place in places.items():
                session.execute(
                    update(QuizSetRow)
                    .where(col(QuizSetRow.id) == set_id, col(QuizSetRow.clerk_user_id) == clerk_user_id)
                    .values(
                        chapter_index=place.index,
                        chapter_digest=place.digest if isinstance(place, UpgradedOrigin) else col(QuizSetRow.chapter_digest),
                        placed_title=place.title,
                        placed_digest=place.digest,
                        placed_outline=encode_outline(place.outline),
                    )
                )
            session.commit()

    def settle(self, clerk_user_id: str, question_id: str, settlement: Settlement) -> bool:
        with _failures("Quiz question could not be closed"), self._session_factory() as session:
            closed = close_question(session, clerk_user_id, question_id, settlement)
            session.commit()
            return closed

    def chapter_results(
        self, clerk_user_id: str, task_ids: Collection[str]
    ) -> dict[str, dict[int, QuizResult]]:
        if not task_ids:
            return {}
        with _failures("Quiz results lookup failed"), self._session_factory() as session:
            rows = session.execute(
                select_columns(
                    col(QuizSetRow.task_id),
                    col(QuizSetRow.chapter_index),
                    func.sum(case((col(QuizQuestionRow.correct).is_(True), 1), else_=0)),
                    func.count(),
                )
                .join(QuizQuestionRow, col(QuizQuestionRow.set_id) == col(QuizSetRow.id))
                .where(
                    col(QuizSetRow.clerk_user_id) == clerk_user_id,
                    col(QuizSetRow.task_id).in_(list(task_ids)),
                    col(QuizSetRow.chapter_index).is_not(None),
                    _SCORING_QUESTION,
                )
                .group_by(col(QuizSetRow.id), col(QuizSetRow.task_id), col(QuizSetRow.chapter_index))
                .order_by(col(QuizSetRow.created_at).desc(), col(QuizSetRow.id).desc())
            ).all()
        results: dict[str, dict[int, QuizResult]] = {}
        for task_id, chapter_index, correct, total in rows:
            # Newest first: the first set of a chapter is the one that counts.
            results.setdefault(task_id, {}).setdefault(chapter_index, QuizResult(int(correct), int(total)))
        return results

    def delete_note(self, clerk_user_id: str, task_id: str) -> None:
        with _failures("Quiz sets could not be deleted"), self._session_factory() as session:
            _delete_sets(
                session,
                col(QuizSetRow.clerk_user_id) == clerk_user_id,
                col(QuizSetRow.task_id) == task_id,
            )
            session.commit()
