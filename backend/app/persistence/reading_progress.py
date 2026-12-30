"""RDS Data API progress store and the shared codec for independent reads."""

from __future__ import annotations

import json
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime
from itertools import batched
from typing import Any

from app.learning.chapters import MAX_CHAPTERS
from app.learning.progress_store import (
    NOTES_PER_QUERY,
    ChapterRecord,
    NoteProgressRecord,
    NoteProgressState,
    ProgressStoreError,
    ReadRecord,
    from_permille,
    to_permille,
)
from app.learning.quiz_store import ChapterMark, Outline
from app.persistence.data_api import DataApiDatabase, DataApiResponseTooLargeError
from app.persistence.knowledge_points import default_database
from app.persistence.locking import active_transaction
from app.persistence.quiz import encode_outline

_LOCK_NOTE_SQL = """
SELECT task_id, furthest_permille, linked_at, updated_at, note_digest, outline, chapters_digest
FROM note_reading_progress
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND task_id = CAST(:task_id AS TEXT)
FOR UPDATE
""".strip()

_INSERT_NOTE_SQL = """
INSERT INTO note_reading_progress (
    clerk_user_id, task_id, furthest_permille, linked_at, updated_at, note_digest, outline, chapters_digest
)
VALUES (
    CAST(:clerk_user_id AS TEXT), CAST(:task_id AS TEXT), CAST(:furthest_permille AS INTEGER),
    CAST(:linked_at AS TIMESTAMPTZ), CURRENT_TIMESTAMP,
    CAST(:note_digest AS TEXT), CAST(:outline AS TEXT), CAST(:chapters_digest AS TEXT)
)
ON CONFLICT (clerk_user_id, task_id) DO NOTHING
RETURNING task_id
""".strip()

_UPDATE_NOTE_SQL = """
UPDATE note_reading_progress
SET furthest_permille = CAST(:furthest_permille AS INTEGER),
    linked_at = CAST(:linked_at AS TIMESTAMPTZ),
    updated_at = CURRENT_TIMESTAMP,
    note_digest = CAST(:note_digest AS TEXT),
    outline = CAST(:outline AS TEXT),
    chapters_digest = CAST(:chapters_digest AS TEXT)
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND task_id = CAST(:task_id AS TEXT)
""".strip()

_DELETE_OTHER_CHAPTERS_SQL = """
DELETE FROM note_chapter_progress
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND task_id = CAST(:task_id AS TEXT)
  AND chapter_index >= :chapter_count
""".strip()

# `i` is the chapter index, `t` its title, `r` the read permille, `p` the JSON array of point ids as text,
# and `m` the manual mark.
_UPSERT_CHAPTERS_SQL = """
INSERT INTO note_chapter_progress (
    clerk_user_id, task_id, chapter_index, title, read_permille, point_ids, manual_complete
)
SELECT CAST(:clerk_user_id AS TEXT), CAST(:task_id AS TEXT),
       CAST(c.i AS INTEGER), CAST(c.t AS TEXT), CAST(c.r AS INTEGER),
       CAST(c.p AS TEXT), CAST(c.m AS BOOLEAN)
FROM jsonb_to_recordset(CAST(:chapters AS JSONB)) AS c(
    i INTEGER, t TEXT, r INTEGER, p TEXT, m BOOLEAN
)
ON CONFLICT (clerk_user_id, task_id, chapter_index) DO UPDATE
SET title = EXCLUDED.title,
    read_permille = EXCLUDED.read_permille,
    point_ids = EXCLUDED.point_ids,
    manual_complete = EXCLUDED.manual_complete
""".strip()

_NOTE_CHAPTERS_SQL = """
SELECT task_id, chapter_index, title, read_permille, point_ids, manual_complete
FROM note_chapter_progress
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND task_id = CAST(:task_id AS TEXT)
ORDER BY chapter_index
""".strip()

# A title has at most 200 characters (1,200 bytes even with JSON control escapes).
# Two marks per digest (four total), one tail and two SHA-256 digests take < 640 bytes.
# Budget 4 KiB per row including field envelopes, leaving half of the 1 MiB result limit.
# A displaced read whose origin digest predates `2:` may carry one digest for each of 60 chapters,
# 7.5 KiB per row: 128 such rows measure 0.98 MB, still below the limit.
READ_PAGE_SIZE = 128

_READS_SQL = """
SELECT read_no, chapter_index, origin_digest, read_permille, manual_complete, title, digest, outline
FROM note_chapter_reads
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND task_id = CAST(:task_id AS TEXT)
  AND read_no > :after_no
ORDER BY read_no
LIMIT :page_size
""".strip()

_UPSERT_READS_SQL = """
INSERT INTO note_chapter_reads (
    clerk_user_id, task_id, read_no, chapter_index, origin_digest, read_permille, manual_complete, title, digest, outline
)
SELECT CAST(:clerk_user_id AS TEXT), CAST(:task_id AS TEXT), r.*
FROM jsonb_to_recordset(CAST(:reads AS JSONB)) AS r(
    read_no INTEGER, chapter_index INTEGER, origin_digest TEXT, read_permille INTEGER,
    manual_complete BOOLEAN, title TEXT, digest TEXT, outline TEXT
)
ON CONFLICT (clerk_user_id, task_id, read_no) DO UPDATE
SET chapter_index = EXCLUDED.chapter_index,
    origin_digest = EXCLUDED.origin_digest,
    read_permille = EXCLUDED.read_permille,
    manual_complete = EXCLUDED.manual_complete,
    title = EXCLUDED.title,
    digest = EXCLUDED.digest,
    outline = EXCLUDED.outline
""".strip()

_DELETE_READS_SQL = """
DELETE FROM note_chapter_reads
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND task_id = CAST(:task_id AS TEXT)
  AND read_no IN (SELECT CAST(value AS INTEGER) FROM jsonb_array_elements_text(CAST(:numbers AS JSONB)))
""".strip()

_DELETE_NOTE_SQL = tuple(
    f"""
DELETE FROM {table}
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND task_id = CAST(:task_id AS TEXT)
""".strip()
    for table in ("note_chapter_reads", "note_chapter_progress", "note_reading_progress")
)


def _outline_value(value: Any) -> Outline:
    if not isinstance(value, list):
        raise ValueError("outline is not a list")
    marks: list[ChapterMark] = []
    for mark in value:
        if not isinstance(mark, list) or len(mark) != 2 or not all(isinstance(part, str) for part in mark):
            raise ValueError("outline mark is invalid")
        marks.append(ChapterMark(mark[0], mark[1]))
    return tuple(marks)


def decode_outline(text: str) -> Outline:
    """The outline stored as JSON text: `[[title, digest], ...]`."""
    try:
        return _outline_value(json.loads(text))
    except (TypeError, ValueError):
        raise ProgressStoreError("Stored reading progress outline is invalid") from None


def read_values(read: ReadRecord) -> dict[str, Any]:
    # Only the unlisted tail has a digest and an empty title mark.
    return {
        "read_no": read.no,
        "chapter_index": read.chapter_index,
        "origin_digest": read.origin_digest,
        "read_permille": to_permille(read.read_fraction),
        "manual_complete": read.manual_complete,
        "title": read.title,
        "digest": read.digest,
        "outline": encode_outline([mark for mark in read.outline if mark.title or mark.digest]),
    }


def read_from_row(row: Mapping[str, Any]) -> ReadRecord:
    outline = decode_outline(row["outline"])
    if outline and not outline[-1].title:
        padding = (ChapterMark("", ""),) * (MAX_CHAPTERS + 1 - len(outline))
        outline = (*outline[:-1], *padding, outline[-1])
    return ReadRecord(
        no=row["read_no"],
        chapter_index=row["chapter_index"],
        origin_digest=row["origin_digest"],
        read_fraction=from_permille(row["read_permille"]),
        manual_complete=row["manual_complete"],
        title=row["title"],
        digest=row["digest"],
        outline=outline,
    )


def read_changes(
    previous: Sequence[ReadRecord], current: Sequence[ReadRecord]
) -> tuple[list[ReadRecord], list[int]]:
    stored = {read.no: read for read in previous}
    changed = [read for read in current if stored.pop(read.no, None) != read]
    return changed, list(stored)


def _reads(transaction: Any, owner: dict[str, str]) -> tuple[ReadRecord, ...]:
    reads: list[ReadRecord] = []
    while True:
        after = reads[-1].no if reads else -1
        page = transaction.query(_READS_SQL, {**owner, "after_no": after, "page_size": READ_PAGE_SIZE})
        reads.extend(read_from_row(row) for row in page)
        if len(page) < READ_PAGE_SIZE:
            return tuple(reads)


def _write_reads(
    transaction: Any, owner: dict[str, str], previous: Sequence[ReadRecord], current: Sequence[ReadRecord]
) -> None:
    changed, removed = read_changes(previous, current)
    for numbers in batched(removed, READ_PAGE_SIZE):
        transaction.execute(_DELETE_READS_SQL, {**owner, "numbers": json.dumps(numbers)})
    for batch in batched(changed, READ_PAGE_SIZE):
        payload = json.dumps([read_values(read) for read in batch], ensure_ascii=False)
        transaction.execute(_UPSERT_READS_SQL, {**owner, "reads": payload})


def _task_placeholder(name: str) -> str:
    return f"CAST(:{name} AS TEXT)"


def _notes_sql(placeholders: str) -> str:
    return f"""
SELECT task_id, furthest_permille, linked_at, updated_at, note_digest
FROM note_reading_progress
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND task_id IN ({placeholders})
""".strip()


def _timestamp(value: Any) -> datetime | None:
    """Data API returns timestamps as 'YYYY-MM-DD HH:MM:SS[.ffffff]' strings in UTC."""
    if value is None:
        return None
    parsed = value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace(" ", "T"))
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)


def _iso(value: datetime | None) -> str | None:
    return None if value is None else value.astimezone(UTC).isoformat()


def _chapter(row: dict[str, Any]) -> ChapterRecord:
    try:
        return ChapterRecord(
            index=int(row["chapter_index"]),
            title=str(row["title"]),
            read_fraction=from_permille(int(row["read_permille"])),
            point_ids=tuple(json.loads(row["point_ids"])),
            manual_complete=bool(row.get("manual_complete", False)),
        )
    except (KeyError, TypeError, ValueError):
        raise ProgressStoreError("RDS Data API returned an invalid chapter progress row") from None


def _records(note_rows: Sequence[dict[str, Any]], chapter_rows: Sequence[dict[str, Any]]) -> dict[str, NoteProgressRecord]:
    chapters: dict[str, list[ChapterRecord]] = {}
    for row in chapter_rows:
        chapters.setdefault(str(row["task_id"]), []).append(_chapter(row))
    try:
        return {
            str(row["task_id"]): NoteProgressRecord(
                task_id=str(row["task_id"]),
                furthest_fraction=from_permille(int(row["furthest_permille"])),
                chapters=tuple(chapters.get(str(row["task_id"]), [])),
                linked_at=_timestamp(row["linked_at"]),
                updated_at=_timestamp(row["updated_at"]),  # type: ignore[arg-type]
                note_digest=str(row.get("note_digest") or ""),
            )
            for row in note_rows
        }
    except (KeyError, TypeError, ValueError):
        raise ProgressStoreError("RDS Data API returned an invalid reading progress row") from None


def query_note_progress(
    transaction: Any, clerk_user_id: str, task_ids: Collection[str]
) -> dict[str, NoteProgressRecord]:
    # A completion mark uses the digest and chapter index together, so they need one snapshot.
    tasks = {f"task_{i}": task for i, task in enumerate(task_ids)}
    placeholders = ", ".join(_task_placeholder(name) for name in tasks)
    rows = transaction.query(
        f"""
        SELECT n.task_id, n.furthest_permille, n.linked_at, n.updated_at, n.note_digest,
               c.chapter_index, c.title, c.read_permille, c.point_ids, c.manual_complete
        FROM note_reading_progress AS n
        LEFT JOIN note_chapter_progress AS c USING (clerk_user_id, task_id)
        WHERE n.clerk_user_id = CAST(:clerk_user_id AS TEXT)
          AND n.task_id IN ({placeholders})
        ORDER BY n.task_id, c.chapter_index
        """,
        {"clerk_user_id": clerk_user_id, **tasks},
    )
    notes = {row["task_id"]: row for row in rows}
    chapters = [row for row in rows if row["chapter_index"] is not None]
    return _records(list(notes.values()), chapters)


def _state(
    note_row: dict[str, Any], chapter_rows: Sequence[dict[str, Any]], reads: tuple[ReadRecord, ...]
) -> NoteProgressState:
    try:
        chapters = tuple(sorted((_chapter(row) for row in chapter_rows), key=lambda chapter: chapter.index))
        return NoteProgressState(
            furthest_fraction=from_permille(int(note_row["furthest_permille"])),
            chapters=chapters,
            linked_at=_timestamp(note_row["linked_at"]),
            note_digest=str(note_row["note_digest"] or ""),
            outline=decode_outline(str(note_row["outline"] or "[]")),
            reads=reads,
            chapters_digest=note_row["chapters_digest"],
        )
    except ProgressStoreError:
        raise
    except (KeyError, TypeError, ValueError):
        raise ProgressStoreError("RDS Data API returned an invalid reading progress row") from None


def _note_values(state: NoteProgressState) -> dict[str, Any]:
    return {
        "furthest_permille": to_permille(state.furthest_fraction),
        "linked_at": _iso(state.linked_at),
        "note_digest": state.note_digest,
        "outline": encode_outline(state.outline),
        "chapters_digest": state.chapters_digest,
    }


def _chapter_differs(row: dict[str, Any], chapter: ChapterRecord, permille: int) -> bool:
    try:
        return (
            str(row["title"]) != chapter.title
            or int(row["read_permille"]) != permille
            or bool(row.get("manual_complete", False)) != chapter.manual_complete
            or tuple(json.loads(row["point_ids"])) != chapter.point_ids
        )
    except (KeyError, TypeError, ValueError):
        raise ProgressStoreError("RDS Data API returned an invalid chapter progress row") from None


def _write_chapters(
    transaction: Any,
    owner: dict[str, str],
    stored_rows: Sequence[dict[str, Any]],
    chapters: Sequence[ChapterRecord],
) -> None:
    stored = {int(row["chapter_index"]): row for row in stored_rows}
    changed: list[dict[str, Any]] = []
    for chapter in chapters:
        permille = to_permille(chapter.read_fraction)
        row = stored.get(chapter.index)
        if row is not None and not _chapter_differs(row, chapter, permille):
            continue
        changed.append(
            {
                "i": chapter.index,
                "t": chapter.title,
                "r": permille,
                "p": json.dumps(list(chapter.point_ids), ensure_ascii=False),
                "m": chapter.manual_complete,
            }
        )
    if len(stored_rows) > len(chapters):
        transaction.execute(_DELETE_OTHER_CHAPTERS_SQL, {**owner, "chapter_count": len(chapters)})
    if changed:
        transaction.execute(_UPSERT_CHAPTERS_SQL, {**owner, "chapters": json.dumps(changed, ensure_ascii=False)})


def _failure(operation: str, exc: Exception) -> ProgressStoreError:
    if isinstance(exc, DataApiResponseTooLargeError):
        return ProgressStoreError(f"{operation}: the result was too large for the Data API")
    return ProgressStoreError(operation)


class DataApiProgressStore:
    def __init__(self, database: DataApiDatabase | None = None) -> None:
        self._explicit_database = database

    @property
    def _database(self) -> DataApiDatabase:
        return self._explicit_database or default_database()

    @contextmanager
    def _joined(self) -> Iterator[Any]:
        """The transaction of the caller's named lock, or a new one."""
        active = active_transaction()
        if active is not None:
            yield active
            return
        with self._database.transaction() as transaction:
            yield transaction

    def get_note_progress(self, clerk_user_id: str, task_id: str) -> NoteProgressRecord | None:
        return self.list_note_progress(clerk_user_id, [task_id]).get(task_id)

    def list_note_progress(self, clerk_user_id: str, task_ids: Collection[str]) -> dict[str, NoteProgressRecord]:
        found: dict[str, NoteProgressRecord] = {}
        for batch in batched(dict.fromkeys(task_ids), NOTES_PER_QUERY):
            try:
                with self._joined() as transaction:
                    found.update(query_note_progress(transaction, clerk_user_id, batch))
            except ProgressStoreError:
                raise
            except Exception as exc:
                raise _failure("Reading progress lookup failed", exc) from exc
        return found

    def update(
        self,
        clerk_user_id: str,
        task_id: str,
        change: Callable[[NoteProgressState | None], NoteProgressState | None],
    ) -> NoteProgressRecord | None:
        try:
            return self._update(clerk_user_id, task_id, change)
        except ProgressStoreError:
            raise
        except Exception as exc:
            raise _failure("Reading progress could not be saved", exc) from exc

    def _update(
        self,
        clerk_user_id: str,
        task_id: str,
        change: Callable[[NoteProgressState | None], NoteProgressState | None],
    ) -> NoteProgressRecord | None:
        owner = {"clerk_user_id": clerk_user_id, "task_id": task_id}
        with self._joined() as transaction:
            for _ in range(2):
                locked = transaction.query(_LOCK_NOTE_SQL, owner)
                rows = transaction.query(_NOTE_CHAPTERS_SQL, owner) if locked else []
                state = _state(locked[0], rows, _reads(transaction, owner)) if locked else None
                new_state = change(state)
                if new_state is None:
                    return None
                if new_state == state:
                    return _records(locked, rows)[task_id]
                values = {**owner, **_note_values(new_state)}
                if state is not None:
                    transaction.execute(_UPDATE_NOTE_SQL, values)
                    break
                if transaction.query(_INSERT_NOTE_SQL, values):
                    break
                # Another first write inserted the row; the next round locks it and merges into it.
            else:
                raise ProgressStoreError("Reading progress row disappeared during first write")
            _write_chapters(transaction, owner, rows, new_state.chapters)
            _write_reads(transaction, owner, state.reads if state else (), new_state.reads)
            note_rows = transaction.query(
                _notes_sql(_task_placeholder("task_0")),
                {"clerk_user_id": clerk_user_id, "task_0": task_id},
            )
            chapter_rows = transaction.query(_NOTE_CHAPTERS_SQL, owner)
        return _records(note_rows, chapter_rows)[task_id]

    def delete_note(self, clerk_user_id: str, task_id: str) -> None:
        try:
            with self._joined() as transaction:
                for statement in _DELETE_NOTE_SQL:
                    transaction.execute(statement, {"clerk_user_id": clerk_user_id, "task_id": task_id})
        except ProgressStoreError:
            raise
        except Exception as exc:
            raise _failure("Reading progress could not be deleted", exc) from exc
