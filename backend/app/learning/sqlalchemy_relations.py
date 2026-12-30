"""SQLAlchemy implementation of `RelationStore` (local Compose and Railway)."""

from __future__ import annotations

from collections.abc import Callable, Collection, Iterator, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Any, TypeVar

from sqlalchemy import delete as delete_rows
from sqlalchemy import func
from sqlalchemy import select as select_columns
from sqlalchemy import update as update_rows
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.sql import Select
from sqlalchemy.sql.elements import ColumnElement
from sqlmodel import Session, col, select

from app.core.db_models import KnowledgePointRow, KnowledgeRelationRow
from app.learning import relation_trash
from app.learning.relations import (
    LockedRelations,
    Relation,
    RelationChange,
    RelationKey,
    RelationKind,
    RelationRow,
    RelationSource,
    RelationState,
)
from app.learning.store import KnowledgeStoreError
from app.persistence.sql_transaction import SqlTransaction

T = TypeVar("T")

_ROW_COLUMNS = (
    col(KnowledgeRelationRow.from_id),
    col(KnowledgeRelationRow.to_id),
    col(KnowledgeRelationRow.kind),
    col(KnowledgeRelationRow.state),
    col(KnowledgeRelationRow.source),
    col(KnowledgeRelationRow.confidence),
    col(KnowledgeRelationRow.quote_task_id),
    func.md5(
        func.concat_ws(
            ":",
            col(KnowledgeRelationRow.confidence),
            col(KnowledgeRelationRow.quote_task_id),
            col(KnowledgeRelationRow.quote),
        )
    ),
)


def _now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _relations_query(clerk_user_id: str, *columns: Any, live: bool) -> Select:
    """Relations of the user; `live` leaves out those with an end in the trash."""
    points = select(col(KnowledgePointRow.id)).where(col(KnowledgePointRow.clerk_user_id) == clerk_user_id)
    if live:
        points = points.where(col(KnowledgePointRow.deleted_at).is_(None))
    return select_columns(*columns).where(
        col(KnowledgeRelationRow.from_id).in_(points), col(KnowledgeRelationRow.to_id).in_(points)
    )


def _row(
    from_id: str,
    to_id: str,
    kind: str,
    state: str,
    source: str,
    confidence: int | None,
    quote_task_id: str | None,
    version: str,
) -> RelationRow:
    return RelationRow(
        RelationKey(from_id, to_id, RelationKind(kind)),
        RelationState(state),
        RelationSource(source),
        confidence,
        quote_task_id,
        version=version,
    )


def _matches(key: RelationKey) -> tuple[ColumnElement[bool], ...]:
    return (
        col(KnowledgeRelationRow.from_id) == key.from_id,
        col(KnowledgeRelationRow.to_id) == key.to_id,
        col(KnowledgeRelationRow.kind) == key.kind.value,
    )


def _raw(session: Session) -> SqlTransaction:
    """The session's own transaction, for the statements both backends share."""
    return SqlTransaction(session.connection())


def lock_relations(session: Session, clerk_user_id: str, trash_id: str | None = None) -> LockedRelations:
    """Lock the user's live points, so relation writes serialize, then read what a write decides on."""
    known = session.exec(
        select(col(KnowledgePointRow.id))
        .where(
            KnowledgePointRow.clerk_user_id == clerk_user_id,
            col(KnowledgePointRow.deleted_at).is_(None),
        )
        # One lock order for every writer.
        .order_by(col(KnowledgePointRow.id))
        .with_for_update()
    ).all()
    rows = session.execute(_relations_query(clerk_user_id, *_ROW_COLUMNS, live=False)).all()
    raw = _raw(session)
    trashed = relation_trash.lock_trashed(raw, clerk_user_id, trash_id) if trash_id else None
    return LockedRelations(frozenset(known), [_row(*row) for row in rows], trashed, transaction=raw)


def apply_relation_change(session: Session, change: RelationChange) -> None:
    """Write `change` in its field order inside the caller's transaction."""
    now = _now()
    raw = _raw(session)
    relation_trash.move_to_trash(raw, change.trash, id_type="text")
    relation_trash.remove_from_trash(raw, change.untrash)
    if change.reattach_trash is not None:
        relation_trash.reattach_trash(raw, *change.reattach_trash, id_type="text")
    for key in change.delete:
        session.execute(delete_rows(KnowledgeRelationRow).where(*_matches(key)))
    for current, new in change.move:
        session.execute(
            update_rows(KnowledgeRelationRow)
            .where(*_matches(current))
            .values(from_id=new.from_id, to_id=new.to_id, kind=new.kind.value, updated_at=now)
        )
    for key, state in change.set_state:
        session.execute(
            update_rows(KnowledgeRelationRow).where(*_matches(key)).values(state=state.value, updated_at=now)
        )
    for relation in change.insert:
        session.add(
            KnowledgeRelationRow(
                from_id=relation.key.from_id,
                to_id=relation.key.to_id,
                kind=relation.key.kind.value,
                state=relation.state.value,
                source=relation.source.value,
                confidence=relation.confidence,
                quote=relation.quote,
                quote_task_id=relation.quote_task_id,
                created_at=now,
                updated_at=now,
            )
        )
    session.flush()


@contextmanager
def _storage(operation: str) -> Iterator[None]:
    """Report a database failure as the store error; wraps storage calls only, never a caller's callback."""
    try:
        yield
    except SQLAlchemyError as exc:
        raise KnowledgeStoreError(operation) from exc


class SqlAlchemyRelationStore:
    def __init__(self, session_factory: Callable[[], Session]) -> None:
        self._session_factory = session_factory

    def list_rows(
        self, clerk_user_id: str, state: RelationState, *, include_trashed: bool = False
    ) -> list[RelationRow]:
        query = _relations_query(clerk_user_id, *_ROW_COLUMNS, live=not include_trashed).where(
            col(KnowledgeRelationRow.state) == state.value
        )
        with _storage("Knowledge relation listing failed"), self._session_factory() as session:
            rows = session.execute(query).all()
        return sorted((_row(*row) for row in rows), key=lambda row: row.key)

    def list_relations(
        self,
        clerk_user_id: str,
        state: RelationState,
        *,
        point_id: str | None = None,
        quote_task_ids: Collection[str] | None = None,
    ) -> list[Relation]:
        query = _relations_query(clerk_user_id, *_ROW_COLUMNS, col(KnowledgeRelationRow.quote), live=True).where(
            col(KnowledgeRelationRow.state) == state.value
        )
        if point_id is not None:
            query = query.where(
                (col(KnowledgeRelationRow.from_id) == point_id) | (col(KnowledgeRelationRow.to_id) == point_id)
            )
        if quote_task_ids is not None:
            query = query.where(col(KnowledgeRelationRow.quote_task_id).in_(list(quote_task_ids)))
        with _storage("Knowledge relation listing failed"), self._session_factory() as session:
            rows = session.execute(query).all()
        relations = []
        for *columns, quote in rows:
            row = _row(*columns)
            relations.append(
                Relation(
                    row.key, row.state, row.source, row.confidence, row.quote_task_id, quote, version=row.version
                )
            )
        return sorted(relations, key=lambda relation: relation.key)

    def latest_trash_ids(self, clerk_user_id: str, keys: Sequence[RelationKey], *, locked: LockedRelations) -> list[str]:
        with _storage("Knowledge relation trash lookup failed"):
            return relation_trash.latest_trash_ids(locked.transaction, clerk_user_id, keys, id_type="text")

    def update(
        self,
        clerk_user_id: str,
        decide: Callable[[LockedRelations], tuple[RelationChange, T]],
        confirm: Callable[[Any, T], None] | None = None,
        *,
        trash_id: str | None = None,
    ) -> T:
        failure = "Knowledge relation update failed"
        # Leaving the session without a commit rolls back.
        with self._session_factory() as session:
            with _storage(failure):
                locked = lock_relations(session, clerk_user_id, trash_id)
            change, result = decide(locked)
            with _storage(failure):
                apply_relation_change(session, change)
            if confirm is not None:
                confirm(session, result)
            with _storage(failure):
                session.commit()
        return result
