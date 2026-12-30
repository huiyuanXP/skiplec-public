"""SQLAlchemy progress store. The locked note serializes changes to its summaries and reads."""

from __future__ import annotations

import json
from collections.abc import Callable, Collection, Sequence
from datetime import UTC, datetime
from itertools import batched
from typing import Any

from sqlalchemy import delete, insert, update
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, col, select

from app.core.db_models import NoteChapterProgressRow, NoteChapterReadRow, NoteReadingProgressRow
from app.learning.progress_store import (
    ChapterRecord,
    NoteProgressRecord,
    NoteProgressState,
    ProgressStoreError,
    ReadRecord,
    from_permille,
    to_permille,
)
from app.persistence.locking import active_transaction
from app.persistence.quiz import encode_outline
from app.persistence.reading_progress import (
    READ_PAGE_SIZE,
    decode_outline,
    query_note_progress,
    read_changes,
    read_from_row,
    read_values,
)
from app.persistence.sql_transaction import SqlTransaction


def _naive_utc(value: datetime | None) -> datetime | None:
    return None if value is None else value.astimezone(UTC).replace(tzinfo=None)


def _aware_utc(value: datetime | None) -> datetime | None:
    return None if value is None else value.replace(tzinfo=UTC)


def _now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _chapter_records(rows: Sequence[NoteChapterProgressRow]) -> tuple[ChapterRecord, ...]:
    return tuple(
        ChapterRecord(
            index=row.chapter_index,
            title=row.title,
            read_fraction=from_permille(row.read_permille),
            point_ids=tuple(json.loads(row.point_ids)),
            manual_complete=bool(row.manual_complete),
        )
        for row in sorted(rows, key=lambda item: item.chapter_index)
    )


def _record(note: NoteReadingProgressRow, chapters: Sequence[NoteChapterProgressRow]) -> NoteProgressRecord:
    return NoteProgressRecord(
        task_id=note.task_id,
        furthest_fraction=from_permille(note.furthest_permille),
        chapters=_chapter_records(chapters),
        linked_at=_aware_utc(note.linked_at),
        updated_at=_aware_utc(note.updated_at),  # type: ignore[arg-type]
        note_digest=note.note_digest or "",
    )


def _reads(session: Session, clerk_user_id: str, task_id: str) -> tuple[ReadRecord, ...]:
    reads: list[ReadRecord] = []
    while True:
        after = reads[-1].no if reads else -1
        page = session.exec(
            select(NoteChapterReadRow)
            .where(
                col(NoteChapterReadRow.clerk_user_id) == clerk_user_id,
                col(NoteChapterReadRow.task_id) == task_id,
                col(NoteChapterReadRow.read_no) > after,
            )
            .order_by(col(NoteChapterReadRow.read_no))
            .limit(READ_PAGE_SIZE)
        ).all()
        reads.extend(read_from_row(row.model_dump()) for row in page)
        if len(page) < READ_PAGE_SIZE:
            return tuple(reads)


def _save_reads(
    session: Session,
    clerk_user_id: str,
    task_id: str,
    previous: Sequence[ReadRecord],
    current: Sequence[ReadRecord],
) -> None:
    changed, removed = read_changes(previous, current)
    for numbers in batched(removed, READ_PAGE_SIZE):
        session.execute(
            delete(NoteChapterReadRow).where(
                col(NoteChapterReadRow.clerk_user_id) == clerk_user_id,
                col(NoteChapterReadRow.task_id) == task_id,
                col(NoteChapterReadRow.read_no).in_(numbers),
            )
        )
    existing = {read.no for read in previous}
    owner = {"clerk_user_id": clerk_user_id, "task_id": task_id}
    for batch in batched(changed, READ_PAGE_SIZE):
        added: list[dict[str, Any]] = []
        modified: list[dict[str, Any]] = []
        for read in batch:
            target = modified if read.no in existing else added
            target.append({**owner, **read_values(read)})
        if added:
            session.execute(insert(NoteChapterReadRow), added)
        if modified:
            session.execute(update(NoteChapterReadRow), modified)


def _state(
    session: Session, note: NoteReadingProgressRow, chapters: Sequence[NoteChapterProgressRow]
) -> NoteProgressState:
    return NoteProgressState(
        furthest_fraction=from_permille(note.furthest_permille),
        chapters=_chapter_records(chapters),
        linked_at=_aware_utc(note.linked_at),
        note_digest=note.note_digest or "",
        outline=decode_outline(note.outline or "[]"),
        chapters_digest=note.chapters_digest,
        reads=_reads(session, note.clerk_user_id, note.task_id),
    )


def _chapter_differs(row: NoteChapterProgressRow, chapter: ChapterRecord) -> bool:
    return (
        row.title != chapter.title
        or row.read_permille != to_permille(chapter.read_fraction)
        or bool(row.manual_complete) != chapter.manual_complete
        or tuple(json.loads(row.point_ids)) != chapter.point_ids
    )


def _save_chapters(
    session: Session,
    clerk_user_id: str,
    task_id: str,
    existing: Sequence[NoteChapterProgressRow],
    chapters: Sequence[ChapterRecord],
) -> list[NoteChapterProgressRow]:
    by_index = {row.chapter_index: row for row in existing}
    removed = by_index.keys() - {chapter.index for chapter in chapters}
    if removed:
        session.execute(
            delete(NoteChapterProgressRow).where(
                col(NoteChapterProgressRow.clerk_user_id) == clerk_user_id,
                col(NoteChapterProgressRow.task_id) == task_id,
                col(NoteChapterProgressRow.chapter_index).in_(removed),
            )
        )
    saved: list[NoteChapterProgressRow] = []
    for chapter in chapters:
        row = by_index.get(chapter.index)
        if row is None:
            row = NoteChapterProgressRow(
                clerk_user_id=clerk_user_id,
                task_id=task_id,
                chapter_index=chapter.index,
                title=chapter.title,
                read_permille=to_permille(chapter.read_fraction),
                point_ids=json.dumps(list(chapter.point_ids)),
                manual_complete=chapter.manual_complete,
            )
            session.add(row)
        elif _chapter_differs(row, chapter):
            row.title = chapter.title
            row.read_permille = to_permille(chapter.read_fraction)
            row.point_ids = json.dumps(list(chapter.point_ids))
            row.manual_complete = chapter.manual_complete
            session.add(row)
        saved.append(row)
    return saved


class _FirstWriteConflict(Exception):
    """A concurrent report may have created the note after the initial lookup."""


class SqlAlchemyProgressStore:
    def __init__(self, session_factory: Callable[[], Session]) -> None:
        self._session_factory = session_factory

    def _joined(self) -> Session:
        """Committing a bound session leaves the transaction to the caller's named lock."""
        active = active_transaction()
        return self._session_factory() if active is None else Session(bind=active)

    def get_note_progress(self, clerk_user_id: str, task_id: str) -> NoteProgressRecord | None:
        return self.list_note_progress(clerk_user_id, [task_id]).get(task_id)

    def list_note_progress(self, clerk_user_id: str, task_ids: Collection[str]) -> dict[str, NoteProgressRecord]:
        if not task_ids:
            return {}
        try:
            with self._joined() as session:
                return query_note_progress(SqlTransaction(session.connection()), clerk_user_id, task_ids)
        except ProgressStoreError:
            raise
        except Exception as exc:
            raise ProgressStoreError("Reading progress lookup failed") from exc

    def update(
        self,
        clerk_user_id: str,
        task_id: str,
        change: Callable[[NoteProgressState | None], NoteProgressState | None],
    ) -> NoteProgressRecord | None:
        try:
            try:
                return self._update(clerk_user_id, task_id, change)
            except _FirstWriteConflict:
                return self._update(clerk_user_id, task_id, change)
        except ProgressStoreError:
            raise
        except Exception as exc:
            raise ProgressStoreError("Reading progress could not be saved") from exc

    def _update(
        self,
        clerk_user_id: str,
        task_id: str,
        change: Callable[[NoteProgressState | None], NoteProgressState | None],
    ) -> NoteProgressRecord | None:
        with self._joined() as session:
            note = session.exec(
                select(NoteReadingProgressRow)
                .where(
                    col(NoteReadingProgressRow.clerk_user_id) == clerk_user_id,
                    col(NoteReadingProgressRow.task_id) == task_id,
                )
                .with_for_update()
            ).first()
            chapters = (
                session.exec(
                    select(NoteChapterProgressRow).where(
                        col(NoteChapterProgressRow.clerk_user_id) == clerk_user_id,
                        col(NoteChapterProgressRow.task_id) == task_id,
                    )
                ).all()
                if note is not None
                else []
            )
            state = _state(session, note, chapters) if note is not None else None
            new_state = change(state)
            if new_state is None:
                return None
            if note is not None and new_state == state:
                return _record(note, chapters)
            if note is None:
                note = NoteReadingProgressRow(clerk_user_id=clerk_user_id, task_id=task_id)
            note.furthest_permille = to_permille(new_state.furthest_fraction)
            note.linked_at = _naive_utc(new_state.linked_at)
            note.note_digest = new_state.note_digest
            note.outline = encode_outline(new_state.outline)
            note.chapters_digest = new_state.chapters_digest
            note.updated_at = _now()
            if state is None:
                # A losing insert must leave the caller's named-lock transaction usable for the retry.
                try:
                    with session.begin_nested():
                        session.add(note)
                except IntegrityError as exc:
                    raise _FirstWriteConflict from exc
            saved_chapters = _save_chapters(
                session, clerk_user_id, task_id, chapters, new_state.chapters
            )
            _save_reads(session, clerk_user_id, task_id, state.reads if state else (), new_state.reads)
            record = _record(note, saved_chapters)
            session.commit()
            return record

    def delete_note(self, clerk_user_id: str, task_id: str) -> None:
        try:
            with self._joined() as session:
                for table in (NoteChapterReadRow, NoteChapterProgressRow, NoteReadingProgressRow):
                    session.execute(
                        delete(table).where(col(table.clerk_user_id) == clerk_user_id, col(table.task_id) == task_id)
                    )
                session.commit()
        except Exception as exc:
            raise ProgressStoreError("Reading progress could not be deleted") from exc
