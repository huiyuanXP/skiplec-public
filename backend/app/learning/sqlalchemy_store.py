"""SQLAlchemy implementation of `KnowledgeStore` (local Compose and Railway)."""

from __future__ import annotations

import json
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from functools import partial
from uuid import uuid4

from sqlalchemy import and_, exists, func, literal, or_
from sqlalchemy import delete as delete_rows
from sqlalchemy import select as select_columns
from sqlalchemy import update as update_rows
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.sql.elements import ColumnElement
from sqlmodel import Session, col, select

from app.core.db_models import (
    KnowledgeAnswerRow,
    KnowledgeImportRow,
    KnowledgePointRow,
    KnowledgeReviewRow,
    QuizQuestionRow,
)
from app.kernel import plugin_events
from app.kernel.artifacts import OpContext
from app.kernel.retention import RETENTION_WINDOW
from app.learning.grading import question_fingerprint
from app.learning.models import (
    AnswerRecord,
    ErrorCause,
    Grade,
    KnowledgeKind,
    KnowledgePoint,
    MasterySource,
    MatchPoint,
    QuestionType,
    stored_writer,
    writer_columns,
)
from app.learning.point_changes import FieldChange, record_edit, record_merge
from app.learning.point_names import merge_aliases
from app.learning.quiz_store import QuestionSettledError
from app.learning.sqlalchemy_quiz_store import close_question
from app.learning.sqlalchemy_relations import apply_relation_change, lock_relations
from app.learning.store import (
    DEFAULT_NEW_CARD_QUOTA,
    DEFINITION_EXCERPT_CHARS,
    EVIDENCE_LIMIT,
    IMPORT_LOOKUP_BATCH,
    POINT_READ_BATCH,
    UNSET,
    AnswerHistory,
    AnswerNotFoundError,
    AnswerPage,
    AnswerSummary,
    Decision,
    ImportChangedError,
    ImportCounts,
    ImportReceipt,
    KnowledgeStoreError,
    MergePlanner,
    NewCardQuota,
    PointEdit,
    PointLimitError,
    PointPage,
    PointQuery,
    PointSort,
    PointState,
    PointSummary,
    PointUpsert,
    QuestionClose,
    ReviewConflictError,
    ReviewDecision,
    ReviewNotOwnedError,
    ReviewRecord,
    ReviewResult,
    StalePointError,
    TermHolder,
    TermTakenError,
    Unset,
    VoidDecision,
    like_pattern,
    receipt_cutoff,
    same_holder,
)
from app.learning.suggestion_store import repoint_meanings
from app.persistence.sql_transaction import SqlTransaction


def _naive_utc(value: datetime | None) -> datetime | None:
    return None if value is None else value.astimezone(UTC).replace(tzinfo=None)


def _aware_utc(value: datetime | None) -> datetime | None:
    return None if value is None else value.replace(tzinfo=UTC)


def _point(row: KnowledgePointRow) -> KnowledgePoint:
    return KnowledgePoint(
        id=row.id,
        clerk_user_id=row.clerk_user_id,
        term=row.term,
        term_key=row.term_key,
        kind=KnowledgeKind(row.kind),
        definition=row.definition,
        aliases=tuple(json.loads(row.aliases)),
        source_url=row.source_url,
        definition_source=row.definition_source,
        mastery=row.mastery,
        mastery_source=MasterySource(row.mastery_source),
        reset_at=_aware_utc(row.reset_at),
        review_step=row.review_step,
        next_review_at=_aware_utc(row.next_review_at),
        created_at=_aware_utc(row.created_at),  # type: ignore[arg-type]
        updated_at=_aware_utc(row.updated_at),  # type: ignore[arg-type]
        source_task_id=row.source_task_id,
        explanation_key=row.explanation_key,
        course_id=row.course_id,
        tags=row.tags,
        writer=stored_writer(row.writer_type, row.writer_id, row.run_id, row.group_id),
    )


def _review(row: KnowledgeReviewRow) -> ReviewRecord:
    return ReviewRecord(
        id=row.id,
        point_id=row.point_id,
        clerk_user_id=row.clerk_user_id,
        grade=Grade(row.grade),
        reviewed_at=_aware_utc(row.reviewed_at),  # type: ignore[arg-type]
        review_step=row.review_step,
        next_review_at=_aware_utc(row.next_review_at),
        was_new=row.was_new,
    )


def _answer(row: KnowledgeAnswerRow) -> AnswerRecord:
    return AnswerRecord(
        id=row.id,
        point_id=row.point_id,
        clerk_user_id=row.clerk_user_id,
        question_type=QuestionType(row.question_type),
        stem=row.stem,
        expected_answer=row.expected_answer,
        user_answer=row.user_answer,
        correct=row.correct,
        grade=Grade(row.grade),
        error_cause=ErrorCause(row.error_cause) if row.error_cause else None,
        task_id=row.task_id,
        source_sentence=row.source_sentence,
        source_start=row.source_start,
        source_end=row.source_end,
        fingerprint=row.fingerprint,
        answered_at=_aware_utc(row.answered_at),  # type: ignore[arg-type]
        voided_at=_aware_utc(row.voided_at),
        writer=stored_writer(row.writer_type, row.writer_id, row.run_id, row.group_id),
    )


def _visible_answer(clerk_user_id: str) -> ColumnElement[bool]:
    return and_(
        col(KnowledgeAnswerRow.clerk_user_id) == clerk_user_id,
        exists().where(
            col(KnowledgePointRow.id) == KnowledgeAnswerRow.point_id,
            col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
            col(KnowledgePointRow.deleted_at).is_(None),
        ),
    )


# An answer counts once it is not voided and lies after its point's reset;
# both answer reads and the history behind mastery use this condition.
_COUNTED_ANSWER = and_(
    col(KnowledgeAnswerRow.voided_at).is_(None),
    or_(
        col(KnowledgePointRow.reset_at).is_(None),
        col(KnowledgeAnswerRow.answered_at) > col(KnowledgePointRow.reset_at),
    ),
)


def _apply_state(row: KnowledgePointRow, state: PointState) -> None:
    row.mastery = state.mastery
    row.mastery_source = state.mastery_source.value
    row.reset_at = _naive_utc(state.reset_at)
    row.review_step = state.review_step
    row.next_review_at = _naive_utc(state.next_review_at)
    row.updated_at = _naive_utc(datetime.now(UTC))  # type: ignore[assignment]


@contextmanager
def _failures(operation: str) -> Iterator[None]:
    try:
        yield
    except SQLAlchemyError as exc:
        raise KnowledgeStoreError(operation) from exc


def _unique_conflict(exc: IntegrityError) -> bool:
    """Whether a database integrity error comes from a unique constraint."""
    pgcode = getattr(exc.orig, "pgcode", None)
    if pgcode is not None:
        return pgcode == "23505"
    return "unique" in str(exc.orig).lower()


class SqlAlchemyKnowledgeStore:
    def __init__(self, session_factory: Callable[[], Session]) -> None:
        self._session_factory = session_factory

    @staticmethod
    def _owned(session: Session, clerk_user_id: str, point_id: str, *, lock: bool = False) -> KnowledgePointRow | None:
        statement = select(KnowledgePointRow).where(
            KnowledgePointRow.id == point_id,
            KnowledgePointRow.clerk_user_id == clerk_user_id,
            col(KnowledgePointRow.deleted_at).is_(None),
        )
        return session.exec(statement.with_for_update() if lock else statement).first()

    @staticmethod
    def _holder_rows(
        session: Session, clerk_user_id: str, term_keys: Sequence[str], *, lock: bool = False
    ) -> dict[str, KnowledgePointRow]:
        """The rows holding the terms, trashed or not: the unique constraint covers both."""
        statement = (
            select(KnowledgePointRow)
            .where(
                col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
                col(KnowledgePointRow.term_key).in_(term_keys),
            )
            .order_by(col(KnowledgePointRow.term_key))
        )
        rows = session.exec(statement.with_for_update() if lock else statement).all()
        return {row.term_key: row for row in rows}

    @classmethod
    def _term_holders(cls, session: Session, clerk_user_id: str, term_keys: Sequence[str]) -> dict[str, TermHolder]:
        rows = cls._holder_rows(session, clerk_user_id, term_keys)
        return {key: TermHolder(_point(row), row.deleted_at is not None) for key, row in rows.items()}

    @classmethod
    def _term_holder(cls, session: Session, clerk_user_id: str, term_key: str) -> TermHolder | None:
        return cls._term_holders(session, clerk_user_id, [term_key]).get(term_key)

    def list_points(self, clerk_user_id: str) -> list[KnowledgePoint]:
        with self._session_factory() as session:
            rows = session.exec(
                select(KnowledgePointRow)
                .where(
                    KnowledgePointRow.clerk_user_id == clerk_user_id,
                    col(KnowledgePointRow.deleted_at).is_(None),
                )
                .order_by(col(KnowledgePointRow.term_key), col(KnowledgePointRow.id))
            ).all()
            return [_point(row) for row in rows]

    def search_points(self, clerk_user_id: str, query: PointQuery) -> PointPage:
        owner = col(KnowledgePointRow.clerk_user_id) == clerk_user_id
        conditions: list[ColumnElement[bool]] = [owner, col(KnowledgePointRow.deleted_at).is_(None)]
        if query.text:
            pattern = like_pattern(query.text)
            conditions.append(
                or_(
                    col(KnowledgePointRow.term).ilike(pattern, escape="\\"),
                    col(KnowledgePointRow.definition).ilike(pattern, escape="\\"),
                )
            )
        if query.kind is not None:
            conditions.append(col(KnowledgePointRow.kind) == query.kind.value)
        if query.min_mastery is not None:
            conditions.append(col(KnowledgePointRow.mastery) >= query.min_mastery)
        if query.max_mastery is not None:
            conditions.append(col(KnowledgePointRow.mastery) <= query.max_mastery)
        if query.due_by is not None:
            conditions.append(col(KnowledgePointRow.next_review_at) <= _naive_utc(query.due_by))
        if query.updated_after is not None:
            conditions.append(col(KnowledgePointRow.updated_at) >= _naive_utc(query.updated_after))
        if query.updated_before is not None:
            conditions.append(col(KnowledgePointRow.updated_at) < _naive_utc(query.updated_before))
        if query.course_id is not None:
            conditions.append(col(KnowledgePointRow.course_id) == query.course_id)
        if query.outside_courses:
            conditions.append(
                or_(
                    col(KnowledgePointRow.course_id).is_(None),
                    col(KnowledgePointRow.course_id).not_in(list(query.outside_courses)),
                )
            )
        last_answered = (
            select_columns(func.max(KnowledgeAnswerRow.answered_at))
            .where(col(KnowledgeAnswerRow.point_id) == col(KnowledgePointRow.id))
            .correlate(KnowledgePointRow)
            .scalar_subquery()
        )
        sort_column = {
            PointSort.TERM: col(KnowledgePointRow.term_key),
            PointSort.MASTERY: col(KnowledgePointRow.mastery),
            PointSort.NEXT_REVIEW: col(KnowledgePointRow.next_review_at),
            PointSort.LAST_ANSWERED: last_answered,
        }[query.sort]
        ordering = sort_column.desc() if query.descending else sort_column.asc()
        with self._session_factory() as session:
            total = session.execute(
                select_columns(func.count()).select_from(KnowledgePointRow).where(*conditions)
            ).scalar_one()
            rows = session.execute(
                select_columns(
                    col(KnowledgePointRow.id),
                    col(KnowledgePointRow.term),
                    col(KnowledgePointRow.kind),
                    func.left(col(KnowledgePointRow.definition), DEFINITION_EXCERPT_CHARS),
                    col(KnowledgePointRow.mastery),
                    col(KnowledgePointRow.mastery_source),
                    col(KnowledgePointRow.review_step),
                    col(KnowledgePointRow.next_review_at),
                    last_answered,
                    col(KnowledgePointRow.updated_at),
                    col(KnowledgePointRow.course_id),
                )
                .where(*conditions)
                .order_by(ordering.nulls_last(), col(KnowledgePointRow.term_key), col(KnowledgePointRow.id))
                .limit(query.limit)
                .offset(query.offset)
            ).all()
        return PointPage(
            points=[
                PointSummary(
                    id=row[0],
                    term=row[1],
                    kind=KnowledgeKind(row[2]),
                    definition_excerpt=row[3],
                    mastery=row[4],
                    mastery_source=MasterySource(row[5]),
                    review_step=row[6],
                    next_review_at=_aware_utc(row[7]),
                    last_answered_at=_aware_utc(row[8]),
                    updated_at=_aware_utc(row[9]),  # type: ignore[arg-type]
                    course_id=row[10],
                )
                for row in rows
            ],
            total=total,
        )

    def list_match_points(self, clerk_user_id: str) -> list[MatchPoint]:
        with _failures("Knowledge match point listing failed"), self._session_factory() as session:
            rows = session.execute(
                select_columns(
                    col(KnowledgePointRow.id),
                    col(KnowledgePointRow.term),
                    col(KnowledgePointRow.term_key),
                    col(KnowledgePointRow.kind),
                    col(KnowledgePointRow.mastery),
                    col(KnowledgePointRow.review_step),
                    col(KnowledgePointRow.next_review_at),
                    col(KnowledgePointRow.mastery_source),
                    col(KnowledgePointRow.aliases),
                )
                .where(
                    col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
                    col(KnowledgePointRow.deleted_at).is_(None),
                )
                .order_by(col(KnowledgePointRow.term_key), col(KnowledgePointRow.id))
            ).all()
            return [
                MatchPoint(
                    id=row[0],
                    term=row[1],
                    term_key=row[2],
                    kind=KnowledgeKind(row[3]),
                    mastery=row[4],
                    review_step=row[5],
                    next_review_at=_aware_utc(row[6]),
                    mastery_source=MasterySource(row[7]),
                    aliases=tuple(json.loads(row[8])),
                )
                for row in rows
            ]

    def get_point(self, clerk_user_id: str, point_id: str) -> KnowledgePoint | None:
        with self._session_factory() as session:
            row = self._owned(session, clerk_user_id, point_id)
            return None if row is None else _point(row)

    def get_points(
        self, clerk_user_id: str, point_ids: Sequence[str], trashed: bool = False
    ) -> list[KnowledgePoint]:
        ids = list(dict.fromkeys(point_ids))
        if not ids:
            return []
        deleted = col(KnowledgePointRow.deleted_at).is_not(None) if trashed else col(KnowledgePointRow.deleted_at).is_(
            None
        )
        found: dict[str, KnowledgePoint] = {}
        with _failures("Knowledge point lookup failed"), self._session_factory() as session:
            for start in range(0, len(ids), POINT_READ_BATCH):
                batch = ids[start : start + POINT_READ_BATCH]
                rows = session.exec(
                    select(KnowledgePointRow).where(
                        col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
                        col(KnowledgePointRow.id).in_(batch),
                        deleted,
                    )
                ).all()
                for row in rows:
                    found[row.id] = _point(row)
        return [found[point_id] for point_id in ids if point_id in found]

    def list_due_points(
        self, clerk_user_id: str, now: datetime, course_id: str | None, limit: int
    ) -> list[KnowledgePoint]:
        conditions: list[ColumnElement[bool]] = [
            col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
            col(KnowledgePointRow.deleted_at).is_(None),
            col(KnowledgePointRow.next_review_at).is_not(None),
            col(KnowledgePointRow.next_review_at) <= _naive_utc(now),
        ]
        if course_id is not None:
            conditions.append(col(KnowledgePointRow.course_id) == course_id)
        with self._session_factory() as session:
            rows = session.exec(
                select(KnowledgePointRow)
                .where(*conditions)
                .order_by(
                    col(KnowledgePointRow.next_review_at),
                    col(KnowledgePointRow.term_key),
                    col(KnowledgePointRow.id),
                )
                .limit(limit)
            ).all()
            return [_point(row) for row in rows]

    def list_new_points(
        self, clerk_user_id: str, course_id: str | None, limit: int
    ) -> list[KnowledgePoint]:
        conditions: list[ColumnElement[bool]] = [
            col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
            col(KnowledgePointRow.deleted_at).is_(None),
            col(KnowledgePointRow.next_review_at).is_(None),
        ]
        if course_id is not None:
            conditions.append(col(KnowledgePointRow.course_id) == course_id)
        with self._session_factory() as session:
            rows = session.exec(
                select(KnowledgePointRow)
                .where(*conditions)
                .order_by(
                    col(KnowledgePointRow.created_at),
                    col(KnowledgePointRow.term_key),
                    col(KnowledgePointRow.id),
                )
                .limit(limit)
            ).all()
            return [_point(row) for row in rows]

    def term_holders(self, clerk_user_id: str, term_keys: Sequence[str]) -> dict[str, TermHolder]:
        keys = list(dict.fromkeys(term_keys))
        if not keys:
            return {}
        with _failures("Knowledge point lookup failed"), self._session_factory() as session:
            return self._term_holders(session, clerk_user_id, keys)

    def create_point(
        self,
        clerk_user_id: str,
        *,
        term: str,
        term_key: str,
        kind: KnowledgeKind | None,
        definition: str | None,
        aliases: Sequence[str] = (),
        source_url: str | None = None,
        definition_source: str = "user",
        point_id: str | None = None,
        source_task_id: str | None = None,
        course_id: str | None = None,
        tags: str | None = None,
        limit: int | None = None,
        writer: OpContext | None = None,
    ) -> tuple[KnowledgePoint, bool]:
        new_id = point_id or str(uuid4())
        for _ in range(2):
            with _failures("Knowledge point creation failed"), self._session_factory() as session:
                held = self._term_holder(session, clerk_user_id, term_key)
                if held:
                    holder, trashed = held
                    if holder.id == point_id and not trashed:
                        return holder, False
                    raise TermTakenError(holder, trashed=trashed)
                if limit is not None:
                    live = session.execute(
                        select_columns(func.count())
                        .select_from(KnowledgePointRow)
                        .where(
                            col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
                            col(KnowledgePointRow.deleted_at).is_(None),
                        )
                    ).scalar_one()
                    if live >= limit:
                        raise PointLimitError(f"A user can hold at most {limit} knowledge points")
                row = KnowledgePointRow(
                    id=new_id,
                    clerk_user_id=clerk_user_id,
                    term=term,
                    term_key=term_key,
                    kind=(kind or KnowledgeKind.CONCEPT).value,
                    definition=definition or "",
                    aliases=json.dumps(merge_aliases(term, aliases), ensure_ascii=False),
                    source_url=source_url,
                    definition_source=definition_source,
                    source_task_id=source_task_id,
                    course_id=course_id,
                    tags=tags or "",
                ).sqlmodel_update(writer_columns(writer))
                session.add(row)
                try:
                    session.commit()
                except IntegrityError:
                    # A concurrent request created the term, or a renamed point holds the id.
                    new_id = str(uuid4())
                    continue
                session.refresh(row)
                return _point(row), True
        raise KnowledgeStoreError("Knowledge point creation hit a unique constraint twice")

    def update_point(
        self,
        clerk_user_id: str,
        point_id: str,
        *,
        base_version: str,
        term: str | None,
        term_key: str | None,
        kind: KnowledgeKind | None,
        definition: str | None,
        course_id: str | None | Unset = UNSET,
        writer: OpContext | None = None,
    ) -> PointEdit | None:
        with _failures("Knowledge point update failed"), self._session_factory() as session:
            row = self._owned(session, clerk_user_id, point_id, lock=True)
            if row is None:
                return None
            current = _point(row)
            next_course = current.course_id if isinstance(course_id, Unset) else course_id
            if (
                term in (None, current.term)
                and term_key in (None, current.term_key)
                and kind in (None, current.kind)
                and definition in (None, current.definition)
                and next_course == current.course_id
            ):
                return PointEdit(current, None)
            if current.version != base_version:
                raise StalePointError(current)
            if term_key is not None and term_key != row.term_key:
                held = self._term_holder(session, clerk_user_id, term_key)
                if held:
                    raise TermTakenError(held.point, trashed=held.trashed)
            before: dict[str, str | None] = {}
            after: dict[str, str | None] = {}
            if (term is not None and term != row.term) or (term_key is not None and term_key != row.term_key):
                before["term"] = row.term
                before["term_key"] = row.term_key
                if term is not None:
                    row.term = term
                if term_key is not None:
                    row.term_key = term_key
                after["term"] = row.term
                after["term_key"] = row.term_key
            if kind is not None and kind.value != row.kind:
                before["kind"], after["kind"] = row.kind, kind.value
                row.kind = kind.value
            if definition is not None and definition != row.definition:
                before["definition"], after["definition"] = row.definition, definition
                before["definition_source"], after["definition_source"] = row.definition_source, "user"
                row.definition = definition
                row.definition_source = "user"
            if next_course != row.course_id:
                before["course_id"], after["course_id"] = row.course_id, next_course
                row.course_id = next_course
            row.sqlmodel_update(writer_columns(writer))
            row.updated_at = _naive_utc(datetime.now(UTC))  # type: ignore[assignment]
            session.add(row)
            try:
                session.flush()
                change_id = (
                    record_edit(
                        SqlTransaction(session.connection()),
                        clerk_user_id,
                        [FieldChange(point_id, before, after)],
                        name=row.term,
                        writer=writer,
                    )
                    if after
                    else None
                )
                session.commit()
            except IntegrityError:
                # A concurrent request may have taken the term between the check and the write.
                session.rollback()
                held = None if term_key is None else self._term_holder(session, clerk_user_id, term_key)
                if held is None or held.point.id == point_id:
                    raise
                raise TermTakenError(held.point, trashed=held.trashed) from None
            session.refresh(row)
            return PointEdit(_point(row), change_id)

    def import_receipt(self, clerk_user_id: str, import_id: str) -> ImportReceipt | None:
        with _failures("Knowledge import receipt lookup failed"), self._session_factory() as session:
            row = session.get(KnowledgeImportRow, (clerk_user_id, import_id))
            if row is None:
                return None
            return ImportReceipt(
                import_id=row.import_id,
                request_digest=row.request_digest,
                result=row.result,
                created_at=_aware_utc(row.created_at),  # type: ignore[arg-type]
            )

    def import_points(
        self,
        clerk_user_id: str,
        rows: Sequence[PointUpsert],
        *,
        expected: Mapping[str, TermHolder],
        receipt: ImportReceipt | None = None,
        writer: OpContext | None = None,
    ) -> ImportCounts:
        keys = [item.term_key for item in rows]
        if len(set(keys)) != len(keys):
            raise KnowledgeStoreError("Knowledge point import requires unique term keys")
        ordered = sorted(keys)
        created = updated = 0
        base_created_at = datetime.now(UTC)
        with self._session_factory() as session:
            try:
                locked: dict[str, KnowledgePointRow] = {}
                for start in range(0, len(ordered), IMPORT_LOOKUP_BATCH):
                    chunk = ordered[start : start + IMPORT_LOOKUP_BATCH]
                    locked.update(self._holder_rows(session, clerk_user_id, chunk, lock=True))
                for key in keys:
                    stored = locked.get(key)
                    actual = None if stored is None else TermHolder(_point(stored), stored.deleted_at is not None)
                    if not same_holder(expected.get(key), actual):
                        raise ImportChangedError(key)
                for position, item in enumerate(rows):
                    row = locked.get(item.term_key)
                    if row is None:
                        row = KnowledgePointRow(
                            id=item.id,
                            clerk_user_id=clerk_user_id,
                            term=item.term,
                            term_key=item.term_key,
                            kind=(item.kind or KnowledgeKind.CONCEPT).value,
                            definition=item.definition,
                            course_id=None if isinstance(item.course_id, Unset) else item.course_id,
                            tags=item.tags or "",
                            created_at=_naive_utc(base_created_at + timedelta(microseconds=position)),
                        )
                        created += 1
                    else:
                        row.deleted_at = None
                        if row.definition != item.definition:
                            row.definition = item.definition
                            row.definition_source = "user"
                        if item.kind is not None:
                            row.kind = item.kind.value
                        if not isinstance(item.course_id, Unset):
                            row.course_id = item.course_id
                        if item.tags is not None:
                            row.tags = item.tags
                        row.updated_at = _naive_utc(datetime.now(UTC))  # type: ignore[assignment]
                        updated += 1
                    row.sqlmodel_update(writer_columns(writer))
                    session.add(row)
                if receipt is not None:
                    stored_at = (
                        receipt.created_at
                        if receipt.created_at.tzinfo is not None
                        else receipt.created_at.replace(tzinfo=UTC)
                    )
                    session.execute(
                        delete_rows(KnowledgeImportRow).where(
                            col(KnowledgeImportRow.clerk_user_id) == clerk_user_id,
                            col(KnowledgeImportRow.created_at) < _naive_utc(receipt_cutoff(stored_at)),
                        )
                    )
                    session.add(
                        KnowledgeImportRow(
                            clerk_user_id=clerk_user_id,
                            import_id=receipt.import_id,
                            request_digest=receipt.request_digest,
                            result=receipt.result,
                            created_at=_naive_utc(stored_at),
                        )
                    )
                session.commit()
            except ImportChangedError:
                session.rollback()
                raise
            except IntegrityError as exc:
                session.rollback()
                if _unique_conflict(exc):
                    raise ImportChangedError("Knowledge point import conflicted with a concurrent write") from exc
                raise KnowledgeStoreError("Knowledge point import failed") from exc
            except SQLAlchemyError as exc:
                session.rollback()
                raise KnowledgeStoreError("Knowledge point import failed") from exc
        return ImportCounts(created=created, updated=updated)

    def delete_point(self, clerk_user_id: str, point_id: str) -> bool:
        return bool(self.delete_points(clerk_user_id, [point_id]))

    def delete_points(self, clerk_user_id: str, point_ids: Sequence[str]) -> list[str]:
        """Move the user's live listed points to the trash; missing ids are skipped."""
        unique = list(dict.fromkeys(point_ids))
        if not unique:
            return []
        with self._session_factory() as session:
            rows = session.execute(
                update_rows(KnowledgePointRow)
                .where(
                    col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
                    col(KnowledgePointRow.id).in_(unique),
                    col(KnowledgePointRow.deleted_at).is_(None),
                )
                .values(deleted_at=_naive_utc(datetime.now(UTC)))
                .returning(col(KnowledgePointRow.id))
            )
            changed = set(rows.scalars())
            deleted = [point_id for point_id in unique if point_id in changed]
            if deleted:
                plugin_events.publish(
                    SqlTransaction(session.connection()), clerk_user_id, "knowledge.deleted", {"point_ids": deleted}
                )
                session.commit()
            return deleted

    def restore_points(self, clerk_user_id: str, point_ids: Sequence[str]) -> list[str]:
        """Restore the user's listed points whose deletion is within the retention window."""
        unique = list(dict.fromkeys(point_ids))
        if not unique:
            return []
        cutoff = _naive_utc(datetime.now(UTC) - RETENTION_WINDOW)
        with self._session_factory() as session:
            restorable = session.exec(
                select(col(KnowledgePointRow.id)).where(
                    col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
                    col(KnowledgePointRow.id).in_(unique),
                    col(KnowledgePointRow.deleted_at).is_not(None),
                    col(KnowledgePointRow.deleted_at) > cutoff,
                )
            ).all()
            restorable_ids = set(restorable)
            restored = [point_id for point_id in unique if point_id in restorable_ids]
            if restored:
                session.execute(
                    update_rows(KnowledgePointRow)
                    .where(
                        col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
                        col(KnowledgePointRow.id).in_(restored),
                        col(KnowledgePointRow.deleted_at).is_not(None),
                    )
                    .values(deleted_at=None)
                )
                session.commit()
            return restored

    def trashed_point(self, clerk_user_id: str, point_id: str) -> KnowledgePoint | None:
        with self._session_factory() as session:
            row = session.exec(
                select(KnowledgePointRow).where(
                    col(KnowledgePointRow.id) == point_id,
                    col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
                    col(KnowledgePointRow.deleted_at).is_not(None),
                )
            ).first()
            return None if row is None else _point(row)

    def merge_points(
        self,
        clerk_user_id: str,
        target_id: str,
        source_id: str,
        plan: MergePlanner,
        *,
        adopt_explanation: bool = False,
        writer: OpContext | None = None,
    ) -> PointEdit | None:
        with self._session_factory() as session:
            locked = lock_relations(session, clerk_user_id)
            if target_id not in locked.known or source_id not in locked.known:
                return None
            source = self._owned(session, clerk_user_id, source_id)
            assert source is not None
            change = plan(locked)
            session.flush()
            transaction = SqlTransaction(session.connection())
            change_id = record_merge(
                transaction,
                clerk_user_id,
                target_id,
                source_id,
                change,
                writer=writer,
                id_type="text",
            )
            apply_relation_change(session, change)
            source_answers = session.execute(
                select_columns(
                    col(KnowledgeAnswerRow.id),
                    col(KnowledgeAnswerRow.task_id),
                    col(KnowledgeAnswerRow.source_sentence),
                    col(KnowledgeAnswerRow.stem),
                    col(KnowledgeAnswerRow.expected_answer),
                ).where(col(KnowledgeAnswerRow.point_id) == source_id)
            ).all()
            session.execute(
                update_rows(KnowledgeAnswerRow)
                .where(col(KnowledgeAnswerRow.point_id) == source_id)
                .values(point_id=target_id)
            )
            for answer_id, task_id, source_sentence, stem, expected_answer in source_answers:
                session.execute(
                    update_rows(KnowledgeAnswerRow)
                    .where(col(KnowledgeAnswerRow.id) == answer_id)
                    .values(
                        fingerprint=question_fingerprint(
                            point_id=target_id,
                            task_id=task_id,
                            source_sentence=source_sentence,
                            stem=stem,
                            expected_answer=expected_answer,
                        )
                    )
                )
            session.execute(
                update_rows(KnowledgeReviewRow)
                .where(col(KnowledgeReviewRow.point_id) == source_id)
                .values(point_id=target_id)
            )
            session.execute(
                update_rows(QuizQuestionRow)
                .where(col(QuizQuestionRow.point_id) == source_id)
                .values(point_id=target_id)
            )
            target = self._owned(session, clerk_user_id, target_id)
            assert target is not None
            aliases = merge_aliases(target.term, json.loads(target.aliases), [source.term], json.loads(source.aliases))
            target.aliases = json.dumps(aliases, ensure_ascii=False)
            if target.source_task_id is None:
                target.source_task_id = source.source_task_id
            if adopt_explanation:
                target.explanation_key = source.explanation_key
            repoint_meanings(transaction, clerk_user_id, source_id, target_id)
            session.execute(delete_rows(KnowledgePointRow).where(col(KnowledgePointRow.id) == source_id))
            target.updated_at = _naive_utc(datetime.now(UTC))  # type: ignore[assignment]
            session.add(target)
            plugin_events.publish(
                transaction, clerk_user_id, "knowledge.merged", {"source_id": source_id, "target_id": target_id}
            )
            session.commit()
            session.refresh(target)
            return PointEdit(_point(target), change_id)

    def list_explanation_keys(self, clerk_user_id: str) -> dict[str, str]:
        with _failures("Knowledge point explanation listing failed"), self._session_factory() as session:
            rows = session.exec(
                select(col(KnowledgePointRow.id), col(KnowledgePointRow.explanation_key)).where(
                    KnowledgePointRow.clerk_user_id == clerk_user_id
                )
            )
            return {point_id: key for point_id, key in rows}

    def explanation_key(self, clerk_user_id: str, point_id: str) -> str | None:
        with _failures("Knowledge point explanation key lookup failed"), self._session_factory() as session:
            return session.exec(
                select(col(KnowledgePointRow.explanation_key)).where(
                    KnowledgePointRow.id == point_id, KnowledgePointRow.clerk_user_id == clerk_user_id
                )
            ).first()

    def get_answer(self, clerk_user_id: str, answer_id: str) -> AnswerRecord | None:
        with _failures("Knowledge answer lookup failed"), self._session_factory() as session:
            row = session.exec(
                select(KnowledgeAnswerRow).where(KnowledgeAnswerRow.id == answer_id, _visible_answer(clerk_user_id))
            ).first()
            return _answer(row) if row else None

    def list_answers(self, clerk_user_id: str, point_id: str, limit: int) -> AnswerPage:
        with self._session_factory() as session:
            rows = session.exec(
                select(KnowledgeAnswerRow)
                .where(KnowledgeAnswerRow.point_id == point_id, _visible_answer(clerk_user_id))
                .order_by(col(KnowledgeAnswerRow.answered_at).desc(), col(KnowledgeAnswerRow.id).desc())
                .limit(limit + 1)
            ).all()
            return AnswerPage([_answer(row) for row in reversed(rows[:limit])], truncated=len(rows) > limit)

    def answered_points(self, clerk_user_id: str, point_ids: Collection[str]) -> set[str]:
        ids = list(dict.fromkeys(point_ids))
        if not ids:
            return set()
        with _failures("Knowledge answered point lookup failed"), self._session_factory() as session:
            rows = session.execute(
                select_columns(col(KnowledgeAnswerRow.point_id))
                .select_from(KnowledgeAnswerRow)
                .join(KnowledgePointRow, col(KnowledgePointRow.id) == col(KnowledgeAnswerRow.point_id))
                .where(
                    col(KnowledgeAnswerRow.clerk_user_id) == clerk_user_id,
                    col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
                    col(KnowledgeAnswerRow.point_id).in_(ids),
                    _COUNTED_ANSWER,
                )
                .distinct()
            ).scalars().all()
            return {str(point_id) for point_id in rows}

    def counted_answers(
        self, clerk_user_id: str, point_ids: Collection[str], limit: int
    ) -> dict[str, list[AnswerRecord]]:
        ids = list(dict.fromkeys(point_ids))
        if not ids:
            return {}
        ranked = (
            select_columns(
                col(KnowledgeAnswerRow.id).label("answer_id"),
                col(KnowledgeAnswerRow.point_id).label("point_id"),
                func.row_number()
                .over(
                    partition_by=col(KnowledgeAnswerRow.point_id),
                    order_by=(col(KnowledgeAnswerRow.answered_at).desc(), col(KnowledgeAnswerRow.id).desc()),
                )
                .label("answer_rank"),
            )
            .select_from(KnowledgeAnswerRow)
            .join(KnowledgePointRow, col(KnowledgePointRow.id) == col(KnowledgeAnswerRow.point_id))
            .where(
                col(KnowledgeAnswerRow.clerk_user_id) == clerk_user_id,
                col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
                col(KnowledgeAnswerRow.point_id).in_(ids),
                _COUNTED_ANSWER,
            )
            .subquery()
        )
        with _failures("Knowledge counted answer lookup failed"), self._session_factory() as session:
            rows = session.exec(
                select(KnowledgeAnswerRow)
                .join(ranked, col(KnowledgeAnswerRow.id) == ranked.c.answer_id)
                .where(ranked.c.answer_rank <= limit)
                .order_by(ranked.c.point_id, col(KnowledgeAnswerRow.answered_at), col(KnowledgeAnswerRow.id))
            ).all()
        grouped: dict[str, list[AnswerRecord]] = {}
        for row in rows:
            grouped.setdefault(row.point_id, []).append(_answer(row))
        return grouped

    @staticmethod
    def _history(
        session: Session,
        clerk_user_id: str,
        row: KnowledgePointRow,
        fingerprint: str,
        history_limit: int,
    ) -> AnswerHistory:
        counting: list[ColumnElement[bool]] = [
            col(KnowledgeAnswerRow.point_id) == row.id,
            col(KnowledgeAnswerRow.clerk_user_id) == clerk_user_id,
            col(KnowledgePointRow.clerk_user_id) == clerk_user_id,
            _COUNTED_ANSWER,
        ]
        recent = session.exec(
            select(col(KnowledgeAnswerRow.answered_at), col(KnowledgeAnswerRow.correct))
            .join(KnowledgePointRow, col(KnowledgePointRow.id) == col(KnowledgeAnswerRow.point_id))
            .where(*counting)
            .order_by(col(KnowledgeAnswerRow.answered_at).desc(), col(KnowledgeAnswerRow.id).desc())
            .limit(history_limit)
        ).all()
        restated = session.exec(
            select(col(KnowledgeAnswerRow.id))
            .join(KnowledgePointRow, col(KnowledgePointRow.id) == col(KnowledgeAnswerRow.point_id))
            .where(*counting, col(KnowledgeAnswerRow.correct), col(KnowledgeAnswerRow.fingerprint) == fingerprint)
            .limit(1)
        ).first()
        return AnswerHistory(
            summaries=[AnswerSummary(_aware_utc(at), correct) for at, correct in reversed(recent)],  # type: ignore[arg-type]
            restated=restated is not None,
        )

    def record_answer(
        self,
        clerk_user_id: str,
        point_id: str,
        fingerprint: str,
        decide: Decision,
        *,
        history_limit: int = EVIDENCE_LIMIT,
        close: QuestionClose | None = None,
    ) -> KnowledgePoint | None:
        with _failures("Knowledge answer recording failed"), self._session_factory() as session:
            row = session.exec(
                select(KnowledgePointRow)
                .where(
                    KnowledgePointRow.id == point_id,
                    KnowledgePointRow.clerk_user_id == clerk_user_id,
                    col(KnowledgePointRow.deleted_at).is_(None),
                )
                .with_for_update()
            ).first()
            if row is None:
                return None
            history = self._history(session, clerk_user_id, row, fingerprint, history_limit)
            answer, state = decide(_point(row), history)
            session.add(
                KnowledgeAnswerRow(
                    id=answer.id,
                    point_id=answer.point_id,
                    clerk_user_id=clerk_user_id,
                    question_type=answer.question_type.value,
                    stem=answer.stem,
                    expected_answer=answer.expected_answer,
                    user_answer=answer.user_answer,
                    correct=answer.correct,
                    grade=answer.grade.value,
                    error_cause=answer.error_cause.value if answer.error_cause else None,
                    task_id=answer.task_id,
                    source_sentence=answer.source_sentence,
                    source_start=answer.source_start,
                    source_end=answer.source_end,
                    fingerprint=answer.fingerprint,
                    answered_at=_naive_utc(answer.answered_at),  # type: ignore[arg-type]
                ).sqlmodel_update(writer_columns(answer.writer))
            )
            if close is not None:
                session.flush()  # the question's answer_id refers to the new row
                if not close_question(session, clerk_user_id, close.question_id, close.settlement, answer.id):
                    raise QuestionSettledError(close.question_id)
            _apply_state(row, state)
            session.add(row)
            session.commit()
            session.refresh(row)
            return _point(row)

    def void_answer(
        self,
        clerk_user_id: str,
        point_id: str,
        answer_id: str,
        now: datetime,
        decide: VoidDecision,
        *,
        voided: bool = True,
        history_limit: int = EVIDENCE_LIMIT,
    ) -> tuple[KnowledgePoint, bool] | None:
        with self._session_factory() as session:
            row = session.exec(
                select(KnowledgePointRow)
                .where(
                    KnowledgePointRow.id == point_id,
                    KnowledgePointRow.clerk_user_id == clerk_user_id,
                    col(KnowledgePointRow.deleted_at).is_(None),
                )
                .with_for_update()
            ).first()
            if row is None:
                return None
            answer_row = session.exec(
                select(KnowledgeAnswerRow).where(
                    KnowledgeAnswerRow.id == answer_id,
                    KnowledgeAnswerRow.point_id == point_id,
                    KnowledgeAnswerRow.clerk_user_id == clerk_user_id,
                )
            ).first()
            if answer_row is None:
                raise AnswerNotFoundError(answer_id)
            if (answer_row.voided_at is not None) == voided:
                return _point(row), False
            answer_row.voided_at = _naive_utc(now) if voided else None
            session.add(answer_row)
            session.flush()
            session.execute(
                update_rows(QuizQuestionRow)
                .where(
                    col(QuizQuestionRow.clerk_user_id) == clerk_user_id,
                    col(QuizQuestionRow.answer_id) == answer_id,
                )
                .values(voided_at=answer_row.voided_at)
            )
            history = self._history(session, clerk_user_id, row, "", history_limit)
            state = decide(_point(row), history)
            _apply_state(row, state)
            session.add(row)
            session.commit()
            session.refresh(row)
            return _point(row), True

    def record_review(
        self,
        clerk_user_id: str,
        point_id: str,
        review_id: str,
        grade: Grade,
        now: datetime,
        decide: ReviewDecision,
        *,
        quota: NewCardQuota = DEFAULT_NEW_CARD_QUOTA,
    ) -> ReviewResult | None:
        for attempt in range(2):
            with self._session_factory() as session:
                row = session.exec(
                    select(KnowledgePointRow)
                    .where(
                        KnowledgePointRow.id == point_id,
                        KnowledgePointRow.clerk_user_id == clerk_user_id,
                        col(KnowledgePointRow.deleted_at).is_(None),
                    )
                    .with_for_update()
                ).first()
                if row is None:
                    return None
                existing = session.get(KnowledgeReviewRow, review_id)
                if existing is not None:
                    return self._resolve_existing_review(row, existing, clerk_user_id, point_id, grade)
                was_new = row.next_review_at is None
                state = decide(_point(row))
                if was_new:
                    transaction = SqlTransaction(session.connection())
                    quota.check(transaction, clerk_user_id, now, partial(self._new_cards_introduced, session))
                review = KnowledgeReviewRow(
                    id=review_id,
                    point_id=point_id,
                    clerk_user_id=clerk_user_id,
                    grade=grade.value,
                    reviewed_at=_naive_utc(now),
                    review_step=state.review_step,
                    next_review_at=_naive_utc(state.next_review_at),
                    was_new=was_new,
                )
                session.add(review)
                _apply_state(row, state)
                session.add(row)
                try:
                    session.commit()
                except IntegrityError:
                    # Another request inserted the same review id concurrently; resolve it as a repeat.
                    session.rollback()
                    if attempt == 0:
                        continue
                    raise KnowledgeStoreError("Knowledge review recording conflict") from None
                session.refresh(row)
                session.refresh(review)
                return ReviewResult(_point(row), _review(review), True)
        raise KnowledgeStoreError("Knowledge review recording lost a concurrency race")

    def _resolve_existing_review(
        self,
        point: KnowledgePointRow,
        existing: KnowledgeReviewRow,
        clerk_user_id: str,
        point_id: str,
        grade: Grade,
    ) -> ReviewResult:
        if existing.clerk_user_id != clerk_user_id:
            raise ReviewNotOwnedError(existing.id)
        if existing.point_id != point_id or existing.grade != grade.value:
            raise ReviewConflictError(existing.id)
        return ReviewResult(_point(point), _review(existing), False)

    def review_days(self, clerk_user_id: str, since: datetime, tz: str) -> dict[date, int]:
        # Stored timestamps are naive UTC; first shift to timestamptz, then to the user's zone.
        local_day = func.date(func.timezone(literal(tz), func.timezone("UTC", KnowledgeReviewRow.reviewed_at)))
        with self._session_factory() as session:
            rows = session.execute(
                select_columns(local_day.label("day"), func.count())
                .where(
                    col(KnowledgeReviewRow.clerk_user_id) == clerk_user_id,
                    col(KnowledgeReviewRow.reviewed_at) >= _naive_utc(since),
                )
                .group_by(local_day)
                .order_by(local_day)
            ).all()
        days: dict[date, int] = {}
        for day, count in rows:
            parsed = day if isinstance(day, date) else date.fromisoformat(str(day))
            days[parsed] = int(count)
        return days

    def new_cards_introduced(self, clerk_user_id: str, since: datetime, until: datetime) -> int:
        with self._session_factory() as session:
            return self._new_cards_introduced(session, clerk_user_id, since, until)

    @staticmethod
    def _new_cards_introduced(session: Session, clerk_user_id: str, since: datetime, until: datetime) -> int:
        count = session.exec(
            select(func.count())
            .select_from(KnowledgeReviewRow)
            .where(
                col(KnowledgeReviewRow.clerk_user_id) == clerk_user_id,
                col(KnowledgeReviewRow.was_new).is_(True),
                col(KnowledgeReviewRow.reviewed_at) >= _naive_utc(since),
                col(KnowledgeReviewRow.reviewed_at) < _naive_utc(until),
            )
        ).one()
        return int(count)

    def change_state(
        self, clerk_user_id: str, point_id: str, decide: ReviewDecision
    ) -> KnowledgePoint | None:
        with self._session_factory() as session, session.begin():
            row = self._owned(session, clerk_user_id, point_id, lock=True)
            if row is None:
                return None
            _apply_state(row, decide(_point(row)))
            # Read the stored timestamps before another writer can acquire the lock.
            session.flush()
            session.refresh(row)
            return _point(row)
