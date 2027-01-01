"""RDS Data API implementation of `KnowledgeStore`."""

from __future__ import annotations

import json
import os
from collections.abc import Collection, Mapping, Sequence
from datetime import UTC, date, datetime, timedelta
from functools import cache, partial
from typing import Any
from uuid import uuid4

import boto3  # type: ignore[import-untyped]

from app.kernel import plugin_events
from app.kernel.artifacts import OpContext
from app.kernel.retention import RETENTION_DAYS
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
from app.learning.quiz_store import QuestionSettledError, Settlement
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
from app.persistence.data_api import DataApiDatabase, DataApiResponseTooLargeError, DataApiTransaction
from app.persistence.knowledge_relations import apply_relation_change, lock_relations

_WRITER_COLUMNS = "writer_type, writer_id, run_id, group_id"
# The Data API binds UUID-shaped identifiers as UUIDs even for text columns.
_WRITER_VALUES = "CAST(:writer_type AS TEXT), CAST(:writer_id AS TEXT), CAST(:run_id AS TEXT), CAST(:group_id AS TEXT)"

_POINT_COLUMNS = f"""
id,
clerk_user_id,
term,
term_key,
kind,
definition,
aliases,
source_url,
definition_source,
source_task_id,
explanation_key,
course_id,
tags,
mastery,
mastery_source,
reset_at,
review_step,
next_review_at,
created_at,
updated_at,
{_WRITER_COLUMNS}
""".strip()

_REVIEW_COLUMNS = """
id,
point_id,
clerk_user_id,
grade,
reviewed_at,
review_step,
next_review_at,
was_new
""".strip()

_ANSWER_COLUMNS = f"""
id,
point_id,
clerk_user_id,
question_type,
stem,
expected_answer,
user_answer,
correct,
grade,
error_cause,
task_id,
source_sentence,
source_start,
source_end,
fingerprint,
answered_at,
voided_at,
{_WRITER_COLUMNS}
""".strip()

# The term key is unique per owner. Alias-heavy vocabularies can exceed one Data API response.
_LIST_POINTS_SQL = """
SELECT {columns}
FROM knowledge_points
WHERE clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
  AND (CAST(:after_key AS TEXT) IS NULL OR term_key > CAST(:after_key AS TEXT))
ORDER BY term_key, id
LIMIT :row_limit
""".strip()

# Column and direction come from this table only, never from request text.
_SORT_COLUMNS = {
    PointSort.TERM: "term_key",
    PointSort.MASTERY: "mastery",
    PointSort.NEXT_REVIEW: "next_review_at",
    PointSort.LAST_ANSWERED: "last_answered_at",
}

_SEARCH_SELECT_SQL = f"""
SELECT id,
       term,
       kind,
       left(definition, {DEFINITION_EXCERPT_CHARS}) AS definition_excerpt,
       mastery,
       mastery_source,
       review_step,
       next_review_at,
       course_id,
       (SELECT MAX(a.answered_at) FROM knowledge_answers a WHERE a.point_id = knowledge_points.id) AS last_answered_at,
       updated_at
FROM knowledge_points
WHERE clerk_user_id = :clerk_user_id
""".strip()

_SEARCH_COUNT_SQL = """
SELECT COUNT(*) AS total
FROM knowledge_points
WHERE clerk_user_id = :clerk_user_id
""".strip()

_MATCH_COLUMNS = "id, term, term_key, kind, mastery, review_step, next_review_at, mastery_source, aliases"

_GET_POINT_SQL = f"""
SELECT {_POINT_COLUMNS}
FROM knowledge_points
WHERE id = :id
  AND clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
""".strip()

_GET_TRASHED_POINT_SQL = f"""
SELECT {_POINT_COLUMNS}
FROM knowledge_points
WHERE id = :id
  AND clerk_user_id = :clerk_user_id
  AND deleted_at IS NOT NULL
""".strip()

# Trashed points included: the unique constraint on the term covers them.
_TERM_HOLDERS_SQL = f"""
SELECT {_POINT_COLUMNS}, deleted_at IS NOT NULL AS trashed
FROM knowledge_points
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND term_key IN ({{placeholders}})
""".strip()

# The import transaction locks the holders of its terms, trash included.
_LOCK_TERM_HOLDERS_SQL = f"{_TERM_HOLDERS_SQL}\nORDER BY term_key\nFOR UPDATE"

_COUNT_LIVE_POINTS_SQL = f"{_SEARCH_COUNT_SQL}\n  AND deleted_at IS NULL"

# No conflict target: a taken term and a taken id both come back as no row.
_INSERT_POINT_SQL = f"""
INSERT INTO knowledge_points (
    id, clerk_user_id, term, term_key, kind, definition, aliases, source_url, definition_source,
    source_task_id, course_id, tags, {_WRITER_COLUMNS}
)
VALUES (
    :id, CAST(:clerk_user_id AS TEXT), CAST(:term AS TEXT), CAST(:term_key AS TEXT),
    COALESCE(CAST(:kind AS TEXT), 'concept'), COALESCE(CAST(:definition AS TEXT), ''),
    :aliases, CAST(:source_url AS TEXT), CAST(:definition_source AS TEXT),
    CAST(:source_task_id AS TEXT), CAST(:course_id AS TEXT), COALESCE(CAST(:tags AS TEXT), ''), {_WRITER_VALUES}
)
ON CONFLICT DO NOTHING
RETURNING {_POINT_COLUMNS}
""".strip()


_IMPORT_POINTS_SQL = f"""
WITH incoming AS (
    SELECT *
    FROM jsonb_to_recordset(CAST(:points AS JSONB)) AS r(
        id TEXT,
        term TEXT,
        term_key TEXT,
        kind TEXT,
        definition TEXT,
        course_id TEXT,
        sets_course BOOLEAN,
        tags TEXT,
        created_at TEXT
    )
),
updated AS (
    UPDATE knowledge_points AS kp
    SET kind = COALESCE(incoming.kind, kp.kind),
        definition = COALESCE(incoming.definition, kp.definition),
        definition_source = CASE WHEN incoming.definition <> kp.definition THEN 'user' ELSE kp.definition_source END,
        course_id = CASE WHEN incoming.sets_course THEN incoming.course_id ELSE kp.course_id END,
        tags = COALESCE(incoming.tags, kp.tags),
        ({_WRITER_COLUMNS}) = ({_WRITER_VALUES}),
        deleted_at = NULL,
        updated_at = CURRENT_TIMESTAMP
    FROM incoming
    WHERE kp.clerk_user_id = CAST(:clerk_user_id AS TEXT)
      AND kp.term_key = incoming.term_key
    RETURNING 1
),
inserted AS (
    INSERT INTO knowledge_points (
        id, clerk_user_id, term, term_key, kind, definition, course_id, tags, created_at, {_WRITER_COLUMNS}
    )
    SELECT
        CAST(incoming.id AS UUID),
        CAST(:clerk_user_id AS TEXT),
        incoming.term,
        incoming.term_key,
        COALESCE(incoming.kind, 'concept'),
        COALESCE(incoming.definition, ''),
        incoming.course_id,
        COALESCE(incoming.tags, ''),
        CAST(incoming.created_at AS TIMESTAMPTZ),
        {_WRITER_VALUES}
    FROM incoming
    WHERE NOT EXISTS (
        SELECT 1
        FROM knowledge_points AS kp
        WHERE kp.clerk_user_id = CAST(:clerk_user_id AS TEXT)
          AND kp.term_key = incoming.term_key
    )
    ON CONFLICT (clerk_user_id, term_key) DO NOTHING
    RETURNING 1
)
SELECT (SELECT count(*) FROM updated) AS updated, (SELECT count(*) FROM inserted) AS inserted
""".strip()

_GET_IMPORT_RECEIPT_SQL = """
SELECT import_id, request_digest, result, created_at
FROM knowledge_imports
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND import_id = CAST(:import_id AS TEXT)
""".strip()

_DELETE_OLD_IMPORT_RECEIPTS_SQL = """
DELETE FROM knowledge_imports
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND created_at < CAST(:cutoff AS TIMESTAMPTZ)
""".strip()

_INSERT_IMPORT_RECEIPT_SQL = """
INSERT INTO knowledge_imports (clerk_user_id, import_id, request_digest, result, created_at)
VALUES (
    CAST(:clerk_user_id AS TEXT),
    CAST(:import_id AS TEXT),
    CAST(:request_digest AS TEXT),
    CAST(:result AS TEXT),
    CAST(:created_at AS TIMESTAMPTZ)
)
ON CONFLICT (clerk_user_id, import_id) DO NOTHING
RETURNING import_id
""".strip()

_LIST_DUE_POINTS_SQL = f"""
SELECT {_POINT_COLUMNS}
FROM knowledge_points
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND deleted_at IS NULL
  AND next_review_at IS NOT NULL
  AND next_review_at <= CAST(:now AS TIMESTAMPTZ)
"""

_LIST_NEW_POINTS_SQL = f"""
SELECT {_POINT_COLUMNS}
FROM knowledge_points
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND deleted_at IS NULL
  AND next_review_at IS NULL
"""

_GET_REVIEW_SQL = f"""
SELECT {_REVIEW_COLUMNS}
FROM knowledge_reviews
WHERE id = CAST(:id AS TEXT)
""".strip()

_INSERT_REVIEW_SQL = """
INSERT INTO knowledge_reviews (
    id, point_id, clerk_user_id, grade, reviewed_at, review_step, next_review_at, was_new
)
VALUES (
    CAST(:id AS TEXT), :point_id, CAST(:clerk_user_id AS TEXT), CAST(:grade AS TEXT),
    CAST(:reviewed_at AS TIMESTAMPTZ), :review_step, CAST(:next_review_at AS TIMESTAMPTZ),
    CAST(:was_new AS BOOLEAN)
)
""".strip()

_REVIEW_DAYS_SQL = """
SELECT (reviewed_at AT TIME ZONE CAST(:tz AS TEXT))::date AS day, COUNT(*) AS count
FROM knowledge_reviews
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND reviewed_at >= CAST(:since AS TIMESTAMPTZ)
GROUP BY 1
ORDER BY 1
""".strip()

_NEW_CARDS_INTRODUCED_SQL = """
SELECT COUNT(*) AS count
FROM knowledge_reviews
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND was_new
  AND reviewed_at >= CAST(:since AS TIMESTAMPTZ)
  AND reviewed_at < CAST(:until AS TIMESTAMPTZ)
""".strip()

_MOVE_REVIEWS_SQL = """
UPDATE knowledge_reviews
SET point_id = :target_id
WHERE point_id = :source_id
  AND clerk_user_id = CAST(:clerk_user_id AS TEXT)
""".strip()

_MOVE_QUESTIONS_SQL = """
UPDATE quiz_questions
SET point_id = CAST(:target_id AS uuid)
WHERE point_id = CAST(:source_id AS uuid)
  AND clerk_user_id = CAST(:clerk_user_id AS TEXT)
""".strip()

# Settles a quiz question once: a question already answered or revealed matches no row.
_CLOSE_QUESTION_SQL = """
UPDATE quiz_questions
SET answered_at = CAST(:answered_at AS TIMESTAMPTZ),
    revealed_at = CAST(:revealed_at AS TIMESTAMPTZ),
    user_answer = CAST(:user_answer AS TEXT),
    correct = CAST(:correct AS BOOLEAN),
    reason = CAST(:reason AS TEXT),
    error_cause = CAST(:error_cause AS TEXT),
    feedback = CAST(:feedback AS TEXT),
    answer_id = CAST(:answer_id AS uuid)
WHERE id = CAST(:id AS uuid)
  AND clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND answered_at IS NULL
  AND revealed_at IS NULL
RETURNING id
""".strip()

_DELETE_POINT_SQL = """
DELETE FROM knowledge_points
WHERE id = :id
  AND clerk_user_id = :clerk_user_id
RETURNING id
""".strip()

# Deleting a point moves it to the trash: the row, its answers and its edges stay for a restore.
# One statement covers the whole id list, so a batch costs one Data API call and one response.
_PLACE_IDS = "SELECT CAST(ids.value AS uuid) FROM jsonb_array_elements_text(CAST(:ids AS jsonb)) AS ids(value)"

_DELETE_POINTS_SQL = f"""
UPDATE knowledge_points
SET deleted_at = CURRENT_TIMESTAMP
WHERE id IN ({_PLACE_IDS})
  AND clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND deleted_at IS NULL
RETURNING id
""".strip()

# Only points trashed within the retention window can come back; an older trash row stays for the purge.
_RESTORE_POINTS_SQL = f"""
UPDATE knowledge_points
SET deleted_at = NULL
WHERE id IN ({_PLACE_IDS})
  AND clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND deleted_at IS NOT NULL
  AND deleted_at > CURRENT_TIMESTAMP - INTERVAL '{RETENTION_DAYS} days'
RETURNING id
""".strip()

_GET_POINTS_SQL = f"""
SELECT {_POINT_COLUMNS}
FROM knowledge_points
WHERE id IN ({_PLACE_IDS})
  AND clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND deleted_at IS NULL
""".strip()

_GET_TRASHED_POINTS_SQL = f"""
SELECT {_POINT_COLUMNS}
FROM knowledge_points
WHERE id IN ({_PLACE_IDS})
  AND clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND deleted_at IS NOT NULL
""".strip()

_VISIBLE_ANSWERS_SQL = f"""
SELECT {_ANSWER_COLUMNS}
FROM knowledge_answers
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND EXISTS (
      SELECT 1 FROM knowledge_points k
      WHERE k.id = knowledge_answers.point_id
        AND k.clerk_user_id = knowledge_answers.clerk_user_id
        AND k.deleted_at IS NULL
  )
""".strip()

_GET_ANSWER_SQL = f"{_VISIBLE_ANSWERS_SQL} AND id = CAST(:id AS UUID)"

# Newest first and one row beyond the page, so the caller can tell that older answers exist.
_LIST_ANSWERS_SQL = f"""
{_VISIBLE_ANSWERS_SQL} AND point_id = :point_id
ORDER BY answered_at DESC, id DESC
LIMIT :row_limit
""".strip()

# An answer counts once it is not voided and lies after its point's reset;
# both answer reads and the history behind mastery use this condition.
_COUNTED_ANSWER = (
    "a.voided_at IS NULL\n"
    "      AND (p.reset_at IS NULL OR a.answered_at > p.reset_at)\n"
    "      AND a.clerk_user_id = CAST(:clerk_user_id AS TEXT)\n"
    "      AND p.clerk_user_id = CAST(:clerk_user_id AS TEXT)"
)

_HISTORY_SQL = f"""
SELECT answered_at, correct
FROM (
    SELECT a.answered_at, a.correct, a.id
    FROM knowledge_answers a
    JOIN knowledge_points p ON p.id = a.point_id
    WHERE a.point_id = :point_id
      AND {_COUNTED_ANSWER}
    ORDER BY a.answered_at DESC, a.id DESC
    LIMIT :row_limit
) AS recent
ORDER BY answered_at, id
""".strip()

_RESTATED_SQL = f"""
SELECT EXISTS (
    SELECT 1
    FROM knowledge_answers a
    JOIN knowledge_points p ON p.id = a.point_id
    WHERE a.point_id = :point_id
      AND a.correct
      AND a.fingerprint = :fingerprint
      AND {_COUNTED_ANSWER}
) AS restated
""".strip()

_ANSWER_COLUMNS_A = ", ".join(f"a.{column.strip()}" for column in _ANSWER_COLUMNS.split(","))

# Each bulk response stays well below the Data API's 1 MiB limit: a batch of point ids is
# tiny, and five points of counted answers fit comfortably at ANSWER_PAGE_LIMIT answers each.
_ANSWERED_POINT_BATCH = 500
_COUNTED_ANSWER_BATCH = 5

_ANSWERED_POINTS_SQL = f"""
SELECT DISTINCT a.point_id
FROM knowledge_answers a
JOIN knowledge_points p ON p.id = a.point_id
WHERE p.id IN ({{placeholders}})
  AND {_COUNTED_ANSWER}
""".strip()

_COUNTED_ANSWERS_SQL = f"""
SELECT {_ANSWER_COLUMNS}
FROM (
    SELECT {_ANSWER_COLUMNS_A},
           ROW_NUMBER() OVER (
               PARTITION BY a.point_id
               ORDER BY a.answered_at DESC, a.id DESC
           ) AS answer_rank
    FROM knowledge_answers a
    JOIN knowledge_points p ON p.id = a.point_id
    WHERE p.id IN ({{placeholders}})
      AND {_COUNTED_ANSWER}
) AS ranked
WHERE answer_rank <= :row_limit
ORDER BY point_id, answered_at, id
""".strip()

_INSERT_ANSWER_SQL = f"""
INSERT INTO knowledge_answers (
    id, point_id, clerk_user_id, question_type, stem, expected_answer, user_answer,
    correct, grade, error_cause, task_id, source_sentence, source_start, source_end,
    fingerprint, answered_at, {_WRITER_COLUMNS}
)
VALUES (
    :id, :point_id, :clerk_user_id, :question_type, :stem, :expected_answer, :user_answer,
    :correct, :grade, :error_cause, :task_id, :source_sentence, :source_start, :source_end,
    :fingerprint, CAST(:answered_at AS TIMESTAMPTZ), {_WRITER_VALUES}
)
""".strip()

_GET_ANSWER_FOR_VOID_SQL = """
SELECT id, voided_at
FROM knowledge_answers
WHERE id = CAST(:id AS uuid)
  AND point_id = :point_id
  AND clerk_user_id = :clerk_user_id
""".strip()

_VOID_ANSWER_SQL = """
UPDATE knowledge_answers
SET voided_at = CAST(:now AS TIMESTAMPTZ)
WHERE id = CAST(:id AS uuid)
  AND point_id = :point_id
  AND clerk_user_id = :clerk_user_id
  AND voided_at IS NULL
RETURNING id
""".strip()

_UNVOID_ANSWER_SQL = """
UPDATE knowledge_answers
SET voided_at = NULL
WHERE id = CAST(:id AS uuid)
  AND point_id = :point_id
  AND clerk_user_id = :clerk_user_id
  AND voided_at IS NOT NULL
RETURNING id
""".strip()

_UPDATE_POINT_SQL = f"""
UPDATE knowledge_points
SET term = COALESCE(CAST(:term AS TEXT), term),
    term_key = COALESCE(CAST(:term_key AS TEXT), term_key),
    kind = COALESCE(CAST(:kind AS TEXT), kind),
    definition = COALESCE(CAST(:definition AS TEXT), definition),
    definition_source = CASE WHEN CAST(:definition AS TEXT) <> definition THEN 'user' ELSE definition_source END,
    course_id = CASE WHEN CAST(:set_course AS BOOLEAN) THEN CAST(:course_id AS TEXT) ELSE course_id END,
    ({_WRITER_COLUMNS}) = ({_WRITER_VALUES}),
    updated_at = CURRENT_TIMESTAMP
WHERE id = :id
  AND clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
RETURNING {_POINT_COLUMNS}
""".strip()

_MOVE_ANSWERS_SQL = """
UPDATE knowledge_answers
SET point_id = :target_id
WHERE point_id = :source_id
  AND clerk_user_id = :clerk_user_id
""".strip()

# One page of the source point's answers, keyed by id: a merge rebases every fingerprint, and a
# page keeps each Data API response well under its 1 MiB limit.
_MOVED_ANSWER_KEYS_SQL = """
SELECT id, task_id, source_sentence, stem, expected_answer
FROM knowledge_answers
WHERE point_id = :point_id
  AND clerk_user_id = :clerk_user_id
  AND (CAST(:after_id AS uuid) IS NULL OR id > CAST(:after_id AS uuid))
ORDER BY id
LIMIT :row_limit
""".strip()

_REBASE_FINGERPRINTS_SQL = """
UPDATE knowledge_answers AS a
SET fingerprint = rebases.fingerprint
FROM jsonb_to_recordset(CAST(:rebases AS jsonb)) AS rebases(id text, fingerprint text)
WHERE a.id = CAST(rebases.id AS uuid)
  AND a.clerk_user_id = :clerk_user_id
""".strip()

_FINGERPRINT_BATCH_SIZE = 100

_MERGE_NAMES_SQL = """
SELECT id, term, aliases FROM knowledge_points
WHERE id IN (:target_id, :source_id) AND clerk_user_id = CAST(:clerk_user_id AS TEXT)
""".strip()

_MERGE_TARGET_SQL = f"""
UPDATE knowledge_points
SET aliases = :aliases,
    source_task_id = COALESCE(source_task_id, (
        SELECT source_task_id FROM knowledge_points WHERE id = :source_id AND clerk_user_id = :clerk_user_id
    )),
    explanation_key = CASE WHEN CAST(:adopt_explanation AS BOOLEAN) THEN (
        SELECT explanation_key FROM knowledge_points WHERE id = :source_id AND clerk_user_id = :clerk_user_id
    ) ELSE explanation_key END,
    updated_at = CURRENT_TIMESTAMP
WHERE id = :target_id
  AND clerk_user_id = :clerk_user_id
RETURNING {_POINT_COLUMNS}
""".strip()

_EXPLANATION_PAGE_SIZE = 1000
_LIST_EXPLANATION_KEYS_SQL = f"""
SELECT id, explanation_key
FROM knowledge_points
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND (CAST(:after_id AS UUID) IS NULL OR id > CAST(:after_id AS UUID))
ORDER BY id
LIMIT {_EXPLANATION_PAGE_SIZE}
""".strip()

_EXPLANATION_KEY_SQL = """
SELECT explanation_key
FROM knowledge_points
WHERE id = :id
  AND clerk_user_id = CAST(:clerk_user_id AS TEXT)
""".strip()

_LOCK_POINT_SQL = f"""
SELECT {_POINT_COLUMNS}
FROM knowledge_points
WHERE id = :id
  AND clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
FOR UPDATE
""".strip()

_UPDATE_STATE_SQL = f"""
UPDATE knowledge_points
SET mastery = :mastery,
    mastery_source = :mastery_source,
    reset_at = CAST(:reset_at AS TIMESTAMPTZ),
    review_step = :review_step,
    next_review_at = CAST(:next_review_at AS TIMESTAMPTZ),
    updated_at = CURRENT_TIMESTAMP
WHERE id = :id
  AND clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
RETURNING {_POINT_COLUMNS}
""".strip()

def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise KnowledgeStoreError(f"{name} is required")
    return value


@cache
def default_database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


def _timestamp(value: Any) -> datetime | None:
    """Data API returns timestamps as 'YYYY-MM-DD HH:MM:SS[.ffffff]' strings in UTC."""
    if value is None:
        return None
    parsed = value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace(" ", "T"))
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)


def _iso(value: datetime | None) -> str | None:
    return None if value is None else value.astimezone(UTC).isoformat()


def _point(row: dict[str, Any]) -> KnowledgePoint:
    try:
        return KnowledgePoint(
            id=str(row["id"]),
            clerk_user_id=str(row["clerk_user_id"]),
            term=str(row["term"]),
            term_key=str(row["term_key"]),
            kind=KnowledgeKind(row["kind"]),
            definition=str(row["definition"]),
            aliases=tuple(json.loads(row["aliases"])),
            source_url=row["source_url"],
            definition_source=row["definition_source"],
            mastery=int(row["mastery"]),
            mastery_source=MasterySource(row["mastery_source"]),
            reset_at=_timestamp(row["reset_at"]),
            review_step=int(row["review_step"]),
            next_review_at=_timestamp(row["next_review_at"]),
            created_at=_timestamp(row["created_at"]),  # type: ignore[arg-type]
            updated_at=_timestamp(row["updated_at"]),  # type: ignore[arg-type]
            source_task_id=row.get("source_task_id"),
            explanation_key=str(row["explanation_key"]),
            course_id=row.get("course_id"),
            tags=str(row.get("tags") or ""),
            writer=stored_writer(row.get("writer_type"), row.get("writer_id"), row.get("run_id"), row.get("group_id")),
        )
    except (KeyError, TypeError, ValueError):
        raise KnowledgeStoreError("RDS Data API returned an invalid knowledge point") from None


def _import_receipt(row: dict[str, Any]) -> ImportReceipt:
    try:
        return ImportReceipt(
            import_id=str(row["import_id"]),
            request_digest=str(row["request_digest"]),
            result=str(row["result"]),
            created_at=_timestamp(row["created_at"]),  # type: ignore[arg-type]
        )
    except (KeyError, TypeError, ValueError):
        raise KnowledgeStoreError("RDS Data API returned an invalid import receipt") from None


def _review(row: dict[str, Any]) -> ReviewRecord:
    try:
        point_id = row["point_id"]
        return ReviewRecord(
            id=str(row["id"]),
            point_id=None if point_id is None else str(point_id),
            clerk_user_id=str(row["clerk_user_id"]),
            grade=Grade(row["grade"]),
            reviewed_at=_timestamp(row["reviewed_at"]),  # type: ignore[arg-type]
            review_step=int(row["review_step"]),
            next_review_at=_timestamp(row["next_review_at"]),
            was_new=bool(row.get("was_new", False)),
        )
    except (KeyError, TypeError, ValueError):
        raise KnowledgeStoreError("RDS Data API returned an invalid knowledge review") from None


def _day(value: Any) -> date:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    return date.fromisoformat(str(value)[:10])


def _answer(row: dict[str, Any]) -> AnswerRecord:
    try:
        return AnswerRecord(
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
    except (KeyError, TypeError, ValueError):
        raise KnowledgeStoreError("RDS Data API returned an invalid knowledge answer") from None


def _summary(row: dict[str, Any]) -> AnswerSummary:
    try:
        return AnswerSummary(answered_at=_timestamp(row["answered_at"]), correct=bool(row["correct"]))  # type: ignore[arg-type]
    except (KeyError, TypeError, ValueError):
        raise KnowledgeStoreError("RDS Data API returned an invalid answer summary") from None


def _summary_row(row: dict[str, Any]) -> PointSummary:
    try:
        return PointSummary(
            id=str(row["id"]),
            term=str(row["term"]),
            kind=KnowledgeKind(row["kind"]),
            definition_excerpt=str(row["definition_excerpt"]),
            mastery=int(row["mastery"]),
            mastery_source=MasterySource(row["mastery_source"]),
            review_step=int(row["review_step"]),
            next_review_at=_timestamp(row["next_review_at"]),
            course_id=row.get("course_id"),
            last_answered_at=_timestamp(row["last_answered_at"]),
            updated_at=_timestamp(row["updated_at"]),  # type: ignore[arg-type]
        )
    except (KeyError, TypeError, ValueError):
        raise KnowledgeStoreError("RDS Data API returned an invalid knowledge point") from None


def _search_filters(clerk_user_id: str, query: PointQuery) -> tuple[str, dict[str, Any]]:
    """The WHERE fragments and parameters of `query`; fragments are constants, values are parameters."""
    parameters: dict[str, Any] = {"clerk_user_id": clerk_user_id}
    sql = "\n  AND deleted_at IS NULL"
    if query.text:
        sql += "\n  AND (term ILIKE :pattern ESCAPE '\\' OR definition ILIKE :pattern ESCAPE '\\')"
        parameters["pattern"] = like_pattern(query.text)
    if query.kind is not None:
        sql += "\n  AND kind = :kind"
        parameters["kind"] = query.kind.value
    if query.min_mastery is not None:
        sql += "\n  AND mastery >= :min_mastery"
        parameters["min_mastery"] = query.min_mastery
    if query.max_mastery is not None:
        sql += "\n  AND mastery <= :max_mastery"
        parameters["max_mastery"] = query.max_mastery
    if query.due_by is not None:
        sql += "\n  AND next_review_at <= CAST(:due_by AS TIMESTAMPTZ)"
        parameters["due_by"] = _iso(query.due_by)
    if query.updated_after is not None:
        sql += "\n  AND updated_at >= CAST(:updated_after AS TIMESTAMPTZ)"
        parameters["updated_after"] = _iso(query.updated_after)
    if query.updated_before is not None:
        sql += "\n  AND updated_at < CAST(:updated_before AS TIMESTAMPTZ)"
        parameters["updated_before"] = _iso(query.updated_before)
    if query.course_id is not None:
        sql += "\n  AND course_id = CAST(:course_id AS TEXT)"
        parameters["course_id"] = query.course_id
    if query.outside_courses is not None:
        sql += (
            "\n  AND (course_id IS NULL OR course_id NOT IN "
            "(SELECT jsonb_array_elements_text(CAST(:outside_courses AS jsonb))))"
        )
        parameters["outside_courses"] = json.dumps(list(query.outside_courses))
    return sql, parameters


def _edited_fields(current: KnowledgePoint, written: KnowledgePoint) -> tuple[dict[str, str | None], dict[str, str | None]]:
    """The fields an edit changed, as undo records store them."""
    before: dict[str, str | None] = {}
    after: dict[str, str | None] = {}
    if written.term != current.term:
        before["term"], after["term"] = current.term, written.term
    if written.term_key != current.term_key:
        before["term_key"], after["term_key"] = current.term_key, written.term_key
    if written.kind != current.kind:
        before["kind"], after["kind"] = current.kind.value, written.kind.value
    if written.definition != current.definition:
        before["definition"], after["definition"] = current.definition, written.definition
        before["definition_source"], after["definition_source"] = current.definition_source, written.definition_source
    if written.course_id != current.course_id:
        before["course_id"], after["course_id"] = current.course_id, written.course_id
    return before, after


def _ordered_hits(requested: Sequence[str], rows: Sequence[Mapping[str, Any]]) -> list[str]:
    """The ids a batch statement wrote, in first-seen input order; missing and skipped ids drop out."""
    written = {str(row["id"]) for row in rows}
    return [point_id for point_id in dict.fromkeys(requested) if point_id in written]


def _match_point(row: dict[str, Any]) -> MatchPoint:
    try:
        return MatchPoint(
            id=str(row["id"]),
            term=str(row["term"]),
            term_key=str(row["term_key"]),
            kind=KnowledgeKind(row["kind"]),
            aliases=tuple(json.loads(row["aliases"])),
            mastery=int(row["mastery"]),
            review_step=int(row["review_step"]),
            next_review_at=_timestamp(row["next_review_at"]),
            mastery_source=MasterySource(row["mastery_source"]),
        )
    except (KeyError, TypeError, ValueError):
        raise KnowledgeStoreError("RDS Data API returned an invalid knowledge point") from None


def _failure(operation: str, exc: Exception) -> KnowledgeStoreError:
    """The store error for a failed database call; an oversized response says so."""
    if isinstance(exc, DataApiResponseTooLargeError):
        return KnowledgeStoreError(f"{operation}: the result was too large for the Data API")
    return KnowledgeStoreError(operation)


class _DecisionFailed(Exception):
    """Carries an exception from a caller's callback through the transaction's rollback."""

    def __init__(self, original: Exception) -> None:
        super().__init__(str(original))
        self.original = original


def _answer_parameters(clerk_user_id: str, answer: AnswerRecord) -> dict[str, Any]:
    return {
        "id": answer.id,
        "point_id": answer.point_id,
        "clerk_user_id": clerk_user_id,
        "question_type": answer.question_type.value,
        "stem": answer.stem,
        "expected_answer": answer.expected_answer,
        "user_answer": answer.user_answer,
        "correct": answer.correct,
        "grade": answer.grade.value,
        "error_cause": answer.error_cause.value if answer.error_cause else None,
        "task_id": answer.task_id,
        "source_sentence": answer.source_sentence,
        "source_start": answer.source_start,
        "source_end": answer.source_end,
        "fingerprint": answer.fingerprint,
        "answered_at": _iso(answer.answered_at),
        **writer_columns(answer.writer),
    }


def _state_parameters(point_id: str, clerk_user_id: str, state: PointState) -> dict[str, Any]:
    return {
        "id": point_id,
        "clerk_user_id": clerk_user_id,
        "mastery": state.mastery,
        "mastery_source": state.mastery_source.value,
        "reset_at": _iso(state.reset_at),
        "review_step": state.review_step,
        "next_review_at": _iso(state.next_review_at),
    }


def close_question(
    transaction: Any,
    clerk_user_id: str,
    question_id: str,
    settlement: Settlement,
    answer_id: str | None = None,
) -> bool:
    """Settle an open quiz question inside the caller's transaction; False when it is closed or not the user's."""
    return bool(
        transaction.query(
            _CLOSE_QUESTION_SQL,
            {
                "id": question_id,
                "clerk_user_id": clerk_user_id,
                "answered_at": _iso(settlement.answered_at),
                "revealed_at": _iso(settlement.revealed_at),
                "user_answer": settlement.user_answer,
                "correct": settlement.correct,
                "reason": settlement.reason,
                "error_cause": settlement.error_cause.value if settlement.error_cause else None,
                "feedback": settlement.feedback,
                "answer_id": answer_id,
            },
        )
    )


class DataApiKnowledgeStore:
    def __init__(self, database: DataApiDatabase | None = None) -> None:
        self._explicit_database = database

    @property
    def _database(self) -> DataApiDatabase:
        return self._explicit_database or default_database()

    def _list_rows(self, clerk_user_id: str, columns: str) -> list[dict[str, Any]]:
        sql = _LIST_POINTS_SQL.format(columns=columns)
        rows: list[dict[str, Any]] = []
        limit = 256
        try:
            with self._database.transaction() as transaction:
                while True:
                    after_key = rows[-1]["term_key"] if rows else None
                    try:
                        page = transaction.query(
                            sql, {"clerk_user_id": clerk_user_id, "after_key": after_key, "row_limit": limit}
                        )
                    except DataApiResponseTooLargeError:
                        if limit == 1:
                            raise
                        limit //= 2
                        continue
                    rows.extend(page)
                    if len(page) < limit:
                        return rows
        except Exception as exc:
            raise _failure("Knowledge point listing failed", exc) from exc

    def list_points(self, clerk_user_id: str) -> list[KnowledgePoint]:
        return [_point(row) for row in self._list_rows(clerk_user_id, _POINT_COLUMNS)]

    def search_points(self, clerk_user_id: str, query: PointQuery) -> PointPage:
        filters, parameters = _search_filters(clerk_user_id, query)
        direction = "DESC" if query.descending else "ASC"
        page_sql = (
            f"{_SEARCH_SELECT_SQL}{filters}\n"
            f"ORDER BY {_SORT_COLUMNS[query.sort]} {direction} NULLS LAST, term_key, id\n"
            "LIMIT :row_limit OFFSET :row_offset"
        )
        try:
            with self._database.transaction() as transaction:
                counted = transaction.query(f"{_SEARCH_COUNT_SQL}{filters}", parameters)
                rows = transaction.query(page_sql, {**parameters, "row_limit": query.limit, "row_offset": query.offset})
        except Exception as exc:
            raise _failure("Knowledge point search failed", exc) from exc
        try:
            total = int(counted[0]["total"])
        except (IndexError, KeyError, TypeError, ValueError):
            raise KnowledgeStoreError("RDS Data API returned an invalid knowledge point count") from None
        return PointPage([_summary_row(row) for row in rows], total)

    def list_match_points(self, clerk_user_id: str) -> list[MatchPoint]:
        return [_match_point(row) for row in self._list_rows(clerk_user_id, _MATCH_COLUMNS)]

    def get_point(self, clerk_user_id: str, point_id: str) -> KnowledgePoint | None:
        try:
            with self._database.transaction() as transaction:
                rows = transaction.query(_GET_POINT_SQL, {"id": point_id, "clerk_user_id": clerk_user_id})
        except Exception as exc:
            raise _failure("Knowledge point lookup failed", exc) from exc
        return _point(rows[0]) if rows else None

    def get_points(
        self, clerk_user_id: str, point_ids: Sequence[str], trashed: bool = False
    ) -> list[KnowledgePoint]:
        ids = list(dict.fromkeys(point_ids))
        if not ids:
            return []
        sql = _GET_TRASHED_POINTS_SQL if trashed else _GET_POINTS_SQL
        found: dict[str, KnowledgePoint] = {}
        try:
            with self._database.transaction() as transaction:
                for start in range(0, len(ids), POINT_READ_BATCH):
                    batch = ids[start : start + POINT_READ_BATCH]
                    rows = transaction.query(sql, {"ids": json.dumps(batch), "clerk_user_id": clerk_user_id})
                    for row in rows:
                        point = _point(row)
                        found[point.id] = point
        except Exception as exc:
            raise _failure("Knowledge point lookup failed", exc) from exc
        return [found[point_id] for point_id in ids if point_id in found]

    def list_due_points(
        self, clerk_user_id: str, now: datetime, course_id: str | None, limit: int
    ) -> list[KnowledgePoint]:
        sql = _LIST_DUE_POINTS_SQL
        parameters: dict[str, Any] = {
            "clerk_user_id": clerk_user_id,
            "now": _iso(now),
            "row_limit": limit,
        }
        if course_id is not None:
            sql += " AND course_id = CAST(:course_id AS TEXT)"
            parameters["course_id"] = course_id
        sql += "\nORDER BY next_review_at ASC, term_key ASC, id ASC\nLIMIT :row_limit"
        try:
            with self._database.transaction() as transaction:
                rows = transaction.query(sql, parameters)
        except Exception as exc:
            raise _failure("Due knowledge point listing failed", exc) from exc
        return [_point(row) for row in rows]

    def list_new_points(
        self, clerk_user_id: str, course_id: str | None, limit: int
    ) -> list[KnowledgePoint]:
        sql = _LIST_NEW_POINTS_SQL
        parameters: dict[str, Any] = {"clerk_user_id": clerk_user_id, "row_limit": limit}
        if course_id is not None:
            sql += " AND course_id = CAST(:course_id AS TEXT)"
            parameters["course_id"] = course_id
        sql += "\nORDER BY created_at ASC, term_key ASC, id ASC\nLIMIT :row_limit"
        try:
            with self._database.transaction() as transaction:
                rows = transaction.query(sql, parameters)
        except Exception as exc:
            raise _failure("New knowledge point listing failed", exc) from exc
        return [_point(row) for row in rows]

    def term_holders(self, clerk_user_id: str, term_keys: Sequence[str]) -> dict[str, TermHolder]:
        keys = list(dict.fromkeys(term_keys))
        if not keys:
            return {}
        try:
            with self._database.transaction() as transaction:
                return self._term_holders(transaction, clerk_user_id, keys)
        except Exception as exc:
            raise _failure("Knowledge point lookup failed", exc) from exc

    @staticmethod
    def _term_holders(
        transaction: Any, clerk_user_id: str, term_keys: Sequence[str], *, lock: bool = False
    ) -> dict[str, TermHolder]:
        names = [f"term_{position}" for position in range(len(term_keys))]
        template = _LOCK_TERM_HOLDERS_SQL if lock else _TERM_HOLDERS_SQL
        sql = template.format(placeholders=", ".join(f"CAST(:{name} AS TEXT)" for name in names))
        parameters: dict[str, Any] = {"clerk_user_id": clerk_user_id, **dict(zip(names, term_keys, strict=True))}
        holders = [TermHolder(_point(row), bool(row["trashed"])) for row in transaction.query(sql, parameters)]
        return {holder.point.term_key: holder for holder in holders}

    @classmethod
    def _term_holder(cls, transaction: Any, clerk_user_id: str, term_key: str) -> TermHolder | None:
        return cls._term_holders(transaction, clerk_user_id, [term_key]).get(term_key)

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
        parameters = {
            "clerk_user_id": clerk_user_id,
            "term": term,
            "term_key": term_key,
            "kind": kind.value if kind else None,
            "definition": definition,
            "aliases": json.dumps(merge_aliases(term, aliases), ensure_ascii=False),
            "source_url": source_url,
            "definition_source": definition_source,
            "source_task_id": source_task_id,
            "course_id": course_id,
            "tags": tags,
            **writer_columns(writer),
        }
        # A second round meets a concurrent creator of the term, or replaces a `point_id` a renamed point owns.
        for new_id in (point_id or str(uuid4()), str(uuid4())):
            try:
                with self._database.transaction() as transaction:
                    held = self._term_holder(transaction, clerk_user_id, term_key)
                    if held:
                        holder, trashed = held
                        if holder.id == point_id and not trashed:
                            return holder, False
                        raise TermTakenError(holder, trashed=trashed)
                    if limit is not None:
                        counted = transaction.query(_COUNT_LIVE_POINTS_SQL, {"clerk_user_id": clerk_user_id})
                        if int(counted[0]["total"]) >= limit:
                            raise PointLimitError(f"A user can hold at most {limit} knowledge points")
                    rows = transaction.query(_INSERT_POINT_SQL, {**parameters, "id": new_id})
            except (TermTakenError, PointLimitError):
                raise
            except Exception as exc:
                raise KnowledgeStoreError("Knowledge point creation failed") from exc
            if rows:
                return _point(rows[0]), True
        raise KnowledgeStoreError("Knowledge point creation lost a concurrent creation race")

    def import_receipt(self, clerk_user_id: str, import_id: str) -> ImportReceipt | None:
        try:
            with self._database.transaction() as transaction:
                rows = transaction.query(
                    _GET_IMPORT_RECEIPT_SQL, {"clerk_user_id": clerk_user_id, "import_id": import_id}
                )
        except Exception as exc:
            raise _failure("Knowledge import receipt lookup failed", exc) from exc
        return _import_receipt(rows[0]) if rows else None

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
        missing = sum(1 for item in rows if item.term_key not in expected)
        base_created_at = datetime.now(UTC)
        batch = [
            {
                "id": item.id,
                "term": item.term,
                "term_key": item.term_key,
                "kind": item.kind.value if item.kind else None,
                "definition": item.definition,
                "course_id": None if isinstance(item.course_id, Unset) else item.course_id,
                "sets_course": not isinstance(item.course_id, Unset),
                "tags": item.tags,
                "created_at": _iso(base_created_at + timedelta(microseconds=position)),
            }
            for position, item in enumerate(rows)
        ]
        parameters = {
            "clerk_user_id": clerk_user_id,
            "points": json.dumps(batch),
            **writer_columns(writer),
        }
        try:
            with self._database.transaction() as transaction:
                holders: dict[str, TermHolder] = {}
                for start in range(0, len(ordered), IMPORT_LOOKUP_BATCH):
                    chunk = ordered[start : start + IMPORT_LOOKUP_BATCH]
                    holders.update(self._term_holders(transaction, clerk_user_id, chunk, lock=True))
                for key in keys:
                    if not same_holder(expected.get(key), holders.get(key)):
                        raise ImportChangedError(key)
                if rows:
                    written = transaction.query(_IMPORT_POINTS_SQL, parameters)
                    counts = ImportCounts(created=int(written[0]["inserted"]), updated=int(written[0]["updated"]))
                    if counts.created != missing:
                        raise ImportChangedError("Knowledge point import lost a concurrent creation race")
                else:
                    counts = ImportCounts(created=0, updated=0)
                if receipt is not None:
                    stored_at = (
                        receipt.created_at
                        if receipt.created_at.tzinfo is not None
                        else receipt.created_at.replace(tzinfo=UTC)
                    )
                    transaction.execute(
                        _DELETE_OLD_IMPORT_RECEIPTS_SQL,
                        {"clerk_user_id": clerk_user_id, "cutoff": _iso(receipt_cutoff(stored_at))},
                    )
                    inserted = transaction.query(
                        _INSERT_IMPORT_RECEIPT_SQL,
                        {
                            "clerk_user_id": clerk_user_id,
                            "import_id": receipt.import_id,
                            "request_digest": receipt.request_digest,
                            "result": receipt.result,
                            "created_at": _iso(stored_at),
                        },
                    )
                    if not inserted:
                        raise ImportChangedError(receipt.import_id)
        except ImportChangedError:
            raise
        except Exception as exc:
            raise KnowledgeStoreError("Knowledge point import failed") from exc
        return counts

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
        owner = {"id": point_id, "clerk_user_id": clerk_user_id}
        sets_course = course_id is not UNSET
        course_value = course_id if sets_course else None
        try:
            with self._database.transaction() as transaction:
                locked = transaction.query(_LOCK_POINT_SQL, owner)
                if not locked:
                    return None
                current = _point(locked[0])
                # A resend after a lost response finds its content stored and gets the same answer.
                if (
                    term in (None, current.term)
                    and term_key in (None, current.term_key)
                    and kind in (None, current.kind)
                    and definition in (None, current.definition)
                    and (not sets_course or course_value == current.course_id)
                ):
                    return PointEdit(current, None)
                if current.version != base_version:
                    raise StalePointError(current)
                if term_key is not None and term_key != current.term_key:
                    held = self._term_holder(transaction, clerk_user_id, term_key)
                    if held:
                        raise TermTakenError(held[0], trashed=held[1])
                rows = transaction.query(
                    _UPDATE_POINT_SQL,
                    {
                        **owner,
                        "term": term,
                        "term_key": term_key,
                        "kind": kind.value if kind else None,
                        "definition": definition,
                        "set_course": sets_course,
                        "course_id": course_value,
                        **writer_columns(writer),
                    },
                )
                if not rows:
                    return None
                written = _point(rows[0])
                before, after = _edited_fields(current, written)
                change_id = (
                    record_edit(
                        transaction,
                        clerk_user_id,
                        [FieldChange(point_id, before, after)],
                        name=written.term,
                        writer=writer,
                    )
                    if after
                    else None
                )
        except (TermTakenError, StalePointError):
            raise
        except Exception as exc:
            failure = KnowledgeStoreError("Knowledge point update failed")
            if term_key is None:
                raise failure from exc
            # The Data API reports a unique violation as a generic failure, so ask who holds the term now.
            try:
                with self._database.transaction() as transaction:
                    held = self._term_holder(transaction, clerk_user_id, term_key)
            except Exception as lookup_error:
                raise failure from lookup_error
            if held and held[0].id != point_id:
                raise TermTakenError(held[0], trashed=held[1]) from None
            raise failure from exc
        return PointEdit(written, change_id)

    def delete_point(self, clerk_user_id: str, point_id: str) -> bool:
        return bool(self.delete_points(clerk_user_id, [point_id]))

    def delete_points(self, clerk_user_id: str, point_ids: Sequence[str]) -> list[str]:
        """Move the listed live points to the trash in one statement; ids absent or already trashed are skipped."""
        if not point_ids:
            return []
        parameters: dict[str, Any] = {"ids": json.dumps(list(point_ids)), "clerk_user_id": clerk_user_id}
        try:
            with self._database.transaction() as transaction:
                rows = transaction.query(_DELETE_POINTS_SQL, parameters)
                deleted = _ordered_hits(point_ids, rows)
                if deleted:
                    plugin_events.publish(transaction, clerk_user_id, "knowledge.deleted", {"point_ids": deleted})
        except Exception as exc:
            raise KnowledgeStoreError("Knowledge point deletion failed") from exc
        return deleted

    def restore_points(self, clerk_user_id: str, point_ids: Sequence[str]) -> list[str]:
        """Bring back the listed points trashed within the retention window, in one statement."""
        if not point_ids:
            return []
        parameters: dict[str, Any] = {"ids": json.dumps(list(point_ids)), "clerk_user_id": clerk_user_id}
        try:
            with self._database.transaction() as transaction:
                rows = transaction.query(_RESTORE_POINTS_SQL, parameters)
        except Exception as exc:
            raise KnowledgeStoreError("Knowledge point restoration failed") from exc
        return _ordered_hits(point_ids, rows)

    def trashed_point(self, clerk_user_id: str, point_id: str) -> KnowledgePoint | None:
        try:
            with self._database.transaction() as transaction:
                rows = transaction.query(
                    _GET_TRASHED_POINT_SQL, {"id": point_id, "clerk_user_id": clerk_user_id}
                )
        except Exception as exc:
            raise _failure("Knowledge point lookup failed", exc) from exc
        return _point(rows[0]) if rows else None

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
        pair = {"target_id": target_id, "source_id": source_id}
        parameters = {
            **pair,
            "clerk_user_id": clerk_user_id,
            "adopt_explanation": adopt_explanation,
        }
        try:
            with self._database.transaction() as transaction:
                locked = lock_relations(transaction, clerk_user_id)
                if target_id not in locked.known or source_id not in locked.known:
                    return None
                try:
                    change = plan(locked)
                except Exception as exc:
                    raise _DecisionFailed(exc) from exc
                change_id = record_merge(
                    transaction,
                    clerk_user_id,
                    target_id,
                    source_id,
                    change,
                    writer=writer,
                    id_type="uuid",
                )
                apply_relation_change(transaction, change)
                self._rebase_answer_fingerprints(transaction, source_id, target_id, clerk_user_id)
                transaction.execute(_MOVE_ANSWERS_SQL, {**pair, "clerk_user_id": clerk_user_id})
                transaction.execute(_MOVE_REVIEWS_SQL, {**pair, "clerk_user_id": clerk_user_id})
                transaction.execute(_MOVE_QUESTIONS_SQL, {**pair, "clerk_user_id": clerk_user_id})
                names = transaction.query(_MERGE_NAMES_SQL, {**pair, "clerk_user_id": clerk_user_id})
                by_id = {str(row["id"]): row for row in names}
                source, target = by_id[source_id], by_id[target_id]
                aliases = merge_aliases(
                    target["term"], json.loads(target["aliases"]), [source["term"]], json.loads(source["aliases"])
                )
                rows = transaction.query(
                    _MERGE_TARGET_SQL,
                    {**parameters, "aliases": json.dumps(aliases, ensure_ascii=False)},
                )
                if len(rows) != 1:
                    raise KnowledgeStoreError("Knowledge point merge returned no point")
                repoint_meanings(transaction, clerk_user_id, source_id, target_id)
                transaction.execute(_DELETE_POINT_SQL, {"id": source_id, "clerk_user_id": clerk_user_id})
                plugin_events.publish(transaction, clerk_user_id, "knowledge.merged", pair)
        except _DecisionFailed as failure:
            raise failure.original from None
        except Exception as exc:
            raise KnowledgeStoreError("Knowledge point merge failed") from exc
        return PointEdit(_point(rows[0]), change_id)

    def list_explanation_keys(self, clerk_user_id: str) -> dict[str, str]:
        # Include trashed rows and bound each response below the Data API's 1 MiB limit.
        keys: dict[str, str] = {}
        try:
            with self._database.transaction() as transaction:
                after = None
                while True:
                    rows = transaction.query(
                        _LIST_EXPLANATION_KEYS_SQL, {"clerk_user_id": clerk_user_id, "after_id": after}
                    )
                    keys.update((str(row["id"]), str(row["explanation_key"])) for row in rows)
                    if len(rows) < _EXPLANATION_PAGE_SIZE:
                        return keys
                    after = str(rows[-1]["id"])
        except Exception as exc:
            raise _failure("Knowledge point explanation listing failed", exc) from exc

    def explanation_key(self, clerk_user_id: str, point_id: str) -> str | None:
        try:
            with self._database.transaction() as transaction:
                rows = transaction.query(
                    _EXPLANATION_KEY_SQL, {"id": point_id, "clerk_user_id": clerk_user_id}
                )
        except Exception as exc:
            raise KnowledgeStoreError("Knowledge point explanation key lookup failed") from exc
        return str(rows[0]["explanation_key"]) if rows else None

    def get_answer(self, clerk_user_id: str, answer_id: str) -> AnswerRecord | None:
        try:
            with self._database.transaction() as transaction:
                rows = transaction.query(_GET_ANSWER_SQL, {"id": answer_id, "clerk_user_id": clerk_user_id})
        except Exception as exc:
            raise _failure("Knowledge answer lookup failed", exc) from exc
        return _answer(rows[0]) if rows else None

    def list_answers(self, clerk_user_id: str, point_id: str, limit: int) -> AnswerPage:
        parameters = {"point_id": point_id, "clerk_user_id": clerk_user_id, "row_limit": limit + 1}
        try:
            with self._database.transaction() as transaction:
                rows = transaction.query(_LIST_ANSWERS_SQL, parameters)
        except Exception as exc:
            raise _failure("Knowledge answer listing failed", exc) from exc
        return AnswerPage([_answer(row) for row in reversed(rows[:limit])], truncated=len(rows) > limit)

    def answered_points(self, clerk_user_id: str, point_ids: Collection[str]) -> set[str]:
        ids = list(dict.fromkeys(point_ids))
        if not ids:
            return set()
        found: set[str] = set()
        try:
            with self._database.transaction() as transaction:
                for start in range(0, len(ids), _ANSWERED_POINT_BATCH):
                    batch = ids[start : start + _ANSWERED_POINT_BATCH]
                    names = [f"point_{position}" for position in range(len(batch))]
                    sql = _ANSWERED_POINTS_SQL.format(
                        placeholders=", ".join(f"CAST(:{name} AS UUID)" for name in names)
                    )
                    parameters = {"clerk_user_id": clerk_user_id, **dict(zip(names, batch, strict=True))}
                    found.update(str(row["point_id"]) for row in transaction.query(sql, parameters))
        except Exception as exc:
            raise _failure("Knowledge answered point lookup failed", exc) from exc
        return found

    def counted_answers(
        self, clerk_user_id: str, point_ids: Collection[str], limit: int
    ) -> dict[str, list[AnswerRecord]]:
        ids = list(dict.fromkeys(point_ids))
        if not ids:
            return {}
        grouped: dict[str, list[AnswerRecord]] = {}
        try:
            with self._database.transaction() as transaction:
                for start in range(0, len(ids), _COUNTED_ANSWER_BATCH):
                    batch = ids[start : start + _COUNTED_ANSWER_BATCH]
                    names = [f"point_{position}" for position in range(len(batch))]
                    sql = _COUNTED_ANSWERS_SQL.format(
                        placeholders=", ".join(f"CAST(:{name} AS UUID)" for name in names)
                    )
                    parameters = {
                        "clerk_user_id": clerk_user_id,
                        "row_limit": limit,
                        **dict(zip(names, batch, strict=True)),
                    }
                    for row in transaction.query(sql, parameters):
                        record = _answer(row)
                        grouped.setdefault(record.point_id, []).append(record)
        except Exception as exc:
            raise _failure("Knowledge counted answer lookup failed", exc) from exc
        return grouped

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
        owner = {"id": point_id, "clerk_user_id": clerk_user_id}
        try:
            with self._database.transaction() as transaction:
                locked = transaction.query(_LOCK_POINT_SQL, owner)
                if not locked:
                    return None
                point = _point(locked[0])
                counting = {"point_id": point_id, "clerk_user_id": clerk_user_id}
                summaries = transaction.query(_HISTORY_SQL, {**counting, "row_limit": history_limit})
                restated = transaction.query(_RESTATED_SQL, {**counting, "fingerprint": fingerprint})
                history = AnswerHistory(
                    summaries=[_summary(row) for row in summaries],
                    restated=bool(restated and restated[0]["restated"]),
                )
                try:
                    answer, state = decide(point, history)
                except Exception as exc:
                    raise _DecisionFailed(exc) from exc
                rows = transaction.query(_UPDATE_STATE_SQL, _state_parameters(point_id, clerk_user_id, state))
                transaction.execute(_INSERT_ANSWER_SQL, _answer_parameters(clerk_user_id, answer))
                if close is not None and not close_question(
                    transaction, clerk_user_id, close.question_id, close.settlement, answer.id
                ):
                    raise QuestionSettledError(close.question_id)
        except _DecisionFailed as failure:
            raise failure.original from None
        except QuestionSettledError:
            raise
        except Exception as exc:
            raise _failure("Knowledge answer recording failed", exc) from exc
        if len(rows) != 1:
            raise KnowledgeStoreError("Knowledge answer recording returned no point")
        return _point(rows[0])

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
        owner = {"id": point_id, "clerk_user_id": clerk_user_id}
        try:
            with self._database.transaction() as transaction:
                locked = transaction.query(_LOCK_POINT_SQL, owner)
                if not locked:
                    return None
                point = _point(locked[0])
                answers = transaction.query(
                    _GET_ANSWER_FOR_VOID_SQL,
                    {"id": answer_id, "point_id": point_id, "clerk_user_id": clerk_user_id},
                )
                if not answers:
                    raise AnswerNotFoundError(answer_id)
                if (answers[0].get("voided_at") is not None) == voided:
                    return point, False
                if voided:
                    transaction.execute(
                        f"""
                        WITH voided AS ({_VOID_ANSWER_SQL})
                        UPDATE quiz_questions
                        SET voided_at = CAST(:now AS TIMESTAMPTZ)
                        WHERE answer_id IN (SELECT id FROM voided)
                          AND clerk_user_id = :clerk_user_id
                        """,
                        {
                            "id": answer_id,
                            "point_id": point_id,
                            "clerk_user_id": clerk_user_id,
                            "now": _iso(now),
                        },
                    )
                else:
                    transaction.execute(
                        f"""
                        WITH restored AS ({_UNVOID_ANSWER_SQL})
                        UPDATE quiz_questions
                        SET voided_at = NULL
                        WHERE answer_id IN (SELECT id FROM restored)
                          AND clerk_user_id = :clerk_user_id
                        """,
                        {"id": answer_id, "point_id": point_id, "clerk_user_id": clerk_user_id},
                    )
                counting = {
                    "point_id": point_id,
                    "clerk_user_id": clerk_user_id,
                }
                summaries = transaction.query(_HISTORY_SQL, {**counting, "row_limit": history_limit})
                history = AnswerHistory(
                    summaries=[_summary(row) for row in summaries],
                    restated=False,
                )
                try:
                    state = decide(point, history)
                except Exception as exc:
                    raise _DecisionFailed(exc) from exc
                rows = transaction.query(_UPDATE_STATE_SQL, _state_parameters(point_id, clerk_user_id, state))
        except AnswerNotFoundError:
            raise
        except _DecisionFailed as failure:
            raise failure.original from None
        except Exception as exc:
            raise _failure("Knowledge answer voiding failed", exc) from exc
        if len(rows) != 1:
            raise KnowledgeStoreError("Knowledge answer voiding returned no point")
        return _point(rows[0]), True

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
        owner = {"id": point_id, "clerk_user_id": clerk_user_id}
        for attempt in range(2):
            try:
                with self._database.transaction() as transaction:
                    locked = transaction.query(_LOCK_POINT_SQL, owner)
                    if not locked:
                        return None
                    point = _point(locked[0])
                    existing = transaction.query(_GET_REVIEW_SQL, {"id": review_id})
                    if existing:
                        return self._resolve_existing_review(
                            point, existing[0], clerk_user_id, point_id, grade
                        )
                    was_new = point.next_review_at is None
                    state = decide(point)
                    if was_new:
                        quota.check(transaction, clerk_user_id, now, partial(self._new_cards_introduced, transaction))
                    transaction.execute(
                        _INSERT_REVIEW_SQL,
                        {
                            "id": review_id,
                            "point_id": point_id,
                            "clerk_user_id": clerk_user_id,
                            "grade": grade.value,
                            "reviewed_at": _iso(now),
                            "review_step": state.review_step,
                            "next_review_at": _iso(state.next_review_at),
                            "was_new": was_new,
                        },
                    )
                    rows = transaction.query(_UPDATE_STATE_SQL, _state_parameters(point_id, clerk_user_id, state))
                    if len(rows) != 1:
                        raise KnowledgeStoreError("Knowledge review update returned no point")
                    review = ReviewRecord(
                        id=review_id,
                        point_id=point_id,
                        clerk_user_id=clerk_user_id,
                        grade=grade,
                        reviewed_at=now,
                        review_step=state.review_step,
                        next_review_at=state.next_review_at,
                        was_new=was_new,
                    )
                    return ReviewResult(_point(rows[0]), review, True)
            except (ReviewConflictError, ReviewNotOwnedError, KnowledgeStoreError):
                raise
            except Exception as exc:
                if attempt == 0:
                    continue
                raise _failure("Knowledge review recording failed", exc) from exc
        raise KnowledgeStoreError("Knowledge review recording lost a concurrency race")

    @staticmethod
    def _resolve_existing_review(
        point: KnowledgePoint,
        row: dict[str, Any],
        clerk_user_id: str,
        point_id: str,
        grade: Grade,
    ) -> ReviewResult:
        existing = _review(row)
        if existing.clerk_user_id != clerk_user_id:
            raise ReviewNotOwnedError(existing.id)
        if existing.point_id != point_id or existing.grade != grade:
            raise ReviewConflictError(existing.id)
        return ReviewResult(point, existing, False)

    def review_days(self, clerk_user_id: str, since: datetime, tz: str) -> dict[date, int]:
        try:
            with self._database.transaction() as transaction:
                rows = transaction.query(
                    _REVIEW_DAYS_SQL,
                    {"clerk_user_id": clerk_user_id, "since": _iso(since), "tz": tz},
                )
        except Exception as exc:
            raise _failure("Knowledge review statistics failed", exc) from exc
        days: dict[date, int] = {}
        for row in rows:
            try:
                days[_day(row["day"])] = int(row["count"])
            except (KeyError, TypeError, ValueError):
                raise KnowledgeStoreError("RDS Data API returned an invalid review day") from None
        return days

    def new_cards_introduced(self, clerk_user_id: str, since: datetime, until: datetime) -> int:
        try:
            with self._database.transaction() as transaction:
                return self._new_cards_introduced(transaction, clerk_user_id, since, until)
        except KnowledgeStoreError:
            raise
        except Exception as exc:
            raise _failure("Knowledge review statistics failed", exc) from exc

    @staticmethod
    def _new_cards_introduced(
        transaction: DataApiTransaction, clerk_user_id: str, since: datetime, until: datetime
    ) -> int:
        rows = transaction.query(
            _NEW_CARDS_INTRODUCED_SQL,
            {"clerk_user_id": clerk_user_id, "since": _iso(since), "until": _iso(until)},
        )
        try:
            return int(rows[0]["count"])
        except (IndexError, KeyError, TypeError, ValueError):
            raise KnowledgeStoreError("RDS Data API returned an invalid new card count") from None

    def change_state(
        self, clerk_user_id: str, point_id: str, decide: ReviewDecision
    ) -> KnowledgePoint | None:
        try:
            with self._database.transaction() as transaction:
                locked = transaction.query(_LOCK_POINT_SQL, {"id": point_id, "clerk_user_id": clerk_user_id})
                if not locked:
                    return None
                point = _point(locked[0])
                try:
                    state = decide(point)
                except Exception as exc:
                    raise _DecisionFailed(exc) from exc
                rows = transaction.query(_UPDATE_STATE_SQL, _state_parameters(point_id, clerk_user_id, state))
                return _point(rows[0])
        except _DecisionFailed as failure:
            raise failure.original from None
        except Exception as exc:
            raise KnowledgeStoreError("Knowledge point state update failed") from exc

    @staticmethod
    def _rebase_answer_fingerprints(transaction: Any, source_id: str, target_id: str, clerk_user_id: str) -> None:
        """Recompute every source answer's question fingerprint for its new point, one page at a time."""
        after_id: str | None = None
        while True:
            rows = transaction.query(
                _MOVED_ANSWER_KEYS_SQL,
                {
                    "point_id": source_id,
                    "clerk_user_id": clerk_user_id,
                    "after_id": after_id,
                    "row_limit": _FINGERPRINT_BATCH_SIZE,
                },
            )
            if not rows:
                return
            rebases = json.dumps(
                [
                    {
                        "id": str(row["id"]),
                        "fingerprint": question_fingerprint(
                            point_id=target_id,
                            task_id=row["task_id"],
                            source_sentence=row["source_sentence"],
                            stem=row["stem"],
                            expected_answer=row["expected_answer"],
                        ),
                    }
                    for row in rows
                ]
            )
            transaction.execute(_REBASE_FINGERPRINTS_SQL, {"rebases": rebases, "clerk_user_id": clerk_user_id})
            if len(rows) < _FINGERPRINT_BATCH_SIZE:
                return
            after_id = str(rows[-1]["id"])
