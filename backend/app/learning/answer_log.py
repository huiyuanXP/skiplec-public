"""Answer history across a user's live knowledge points, shared by both persistence backends."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from app.learning.models import (
    AnswerRecord,
    ErrorCause,
    Grade,
    QuestionType,
    stored_writer,
)
from app.persistence.data_api import DataApiTransaction
from app.persistence.sql_transaction import SqlTransaction

Transaction = SqlTransaction | DataApiTransaction

# Bounds that keep one answer-log response well under the Data API's 1 MiB limit.
MAX_PAGE = 20

_FROM = """
FROM knowledge_answers a
JOIN knowledge_points p ON p.id = a.point_id
WHERE a.clerk_user_id = CAST(:owner AS text)
  AND p.clerk_user_id = CAST(:owner AS text)
  AND p.deleted_at IS NULL
  AND (CAST(:point_id AS text) IS NULL OR CAST(a.point_id AS text) = CAST(:point_id AS text))
  AND (NOT CAST(:wrong_only AS boolean) OR NOT a.correct)
""".strip()

# The two backends store ids and timestamps differently, so the SQL casts ids to text and the
# decoder accepts both string and datetime values.
_SELECT = f"""
SELECT CAST(a.id AS text) AS id,
       CAST(a.point_id AS text) AS point_id,
       a.clerk_user_id,
       a.question_type,
       a.stem,
       a.expected_answer,
       a.user_answer,
       a.correct,
       a.grade,
       a.error_cause,
       a.task_id,
       a.source_sentence,
       a.source_start,
       a.source_end,
       a.fingerprint,
       a.answered_at,
       a.voided_at,
       a.writer_type,
       a.writer_id,
       a.run_id,
       a.group_id,
       p.term,
       (a.voided_at IS NULL AND (p.reset_at IS NULL OR a.answered_at > p.reset_at)) AS counts_toward_mastery
{_FROM}
ORDER BY a.answered_at DESC, a.id DESC
LIMIT :row_limit OFFSET :row_offset
""".strip()

_COUNT = f"SELECT COUNT(*) AS total\n{_FROM}"


def _timestamp(value: datetime | str | None) -> datetime | None:
    if value is None:
        return None
    stamp = value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace(" ", "T"))
    return stamp.replace(tzinfo=UTC) if stamp.tzinfo is None else stamp.astimezone(UTC)


@dataclass(frozen=True)
class LoggedAnswer:
    """One answer of a live knowledge point, with the term it belongs to and whether it counts."""

    record: AnswerRecord
    term: str
    counts_toward_mastery: bool


def _logged_answer(row: dict[str, Any]) -> LoggedAnswer:
    record = AnswerRecord(
        id=str(row["id"]),
        point_id=str(row["point_id"]),
        clerk_user_id=str(row["clerk_user_id"]),
        question_type=QuestionType(row["question_type"]),
        stem=str(row["stem"]),
        expected_answer=str(row["expected_answer"]),
        user_answer=str(row["user_answer"]),
        correct=bool(row["correct"]),
        grade=Grade(row["grade"]),
        error_cause=ErrorCause(row["error_cause"]) if row["error_cause"] else None,
        task_id=row["task_id"],
        source_sentence=row["source_sentence"],
        source_start=None if row["source_start"] is None else int(row["source_start"]),
        source_end=None if row["source_end"] is None else int(row["source_end"]),
        fingerprint=str(row["fingerprint"]),
        answered_at=_timestamp(row["answered_at"]),  # type: ignore[arg-type]
        voided_at=_timestamp(row.get("voided_at")),
        writer=stored_writer(row.get("writer_type"), row.get("writer_id"), row.get("run_id"), row.get("group_id")),
    )
    return LoggedAnswer(
        record=record,
        term=str(row["term"]),
        counts_toward_mastery=bool(row["counts_toward_mastery"]),
    )


class AnswerLog:
    def __init__(self, transaction: Callable[[], AbstractContextManager[Transaction]]) -> None:
        self._transaction = transaction

    def search(
        self,
        user: str,
        *,
        point_id: str | None,
        wrong_only: bool,
        limit: int,
        offset: int,
    ) -> tuple[list[LoggedAnswer], int]:
        """Answers of the user's live points, newest first, with the total matching count."""
        if not 1 <= limit <= MAX_PAGE:
            raise ValueError(f"limit must be between 1 and {MAX_PAGE}")
        if offset < 0:
            raise ValueError("offset must not be negative")
        parameters = {
            "owner": user,
            "point_id": point_id,
            "wrong_only": wrong_only,
            "row_limit": limit,
            "row_offset": offset,
        }
        with self._transaction() as tx:
            counted = tx.query(_COUNT, parameters)
            rows = tx.query(_SELECT, parameters)
        total = int(counted[0]["total"])
        return [_logged_answer(row) for row in rows], total
