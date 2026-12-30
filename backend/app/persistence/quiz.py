"""RDS Data API implementation of `QuizStore` (`quiz_sets`, `quiz_questions`).

The column codec of both tables lives here too and serves the SQLAlchemy store: rows of either
backend are mappings with the same column names.

Reads stay below the Data API's 1 MiB response limit: sets come in pages, their questions in
batches of a few sets, and chapter results select counts only, for a batch of notes at a time.
"""

from __future__ import annotations

import json
from collections.abc import Collection, Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import asdict, replace
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

from app.learning.completion import QuizResult
from app.learning.legacy_digests import UpgradedOrigin
from app.learning.models import ErrorCause, QuestionType
from app.learning.quiz_store import (
    ChapterMark,
    ChapterPlace,
    ChoiceOption,
    ExampleStep,
    QuizQuestion,
    QuizSet,
    QuizStage,
    QuizStoreError,
    Settlement,
    WorkedExample,
)
from app.persistence.data_api import _UUID_STRING, DataApiDatabase, DataApiResponseTooLargeError
from app.persistence.knowledge_points import close_question, default_database
from app.persistence.locking import active_transaction

SET_COLUMNS = (
    "id",
    "task_id",
    "chapter_index",
    "chapter_title",
    "chapter_digest",
    "placed_title",
    "placed_digest",
    "placed_outline",
    "example",
    "dropped",
    "model",
    "created_at",
)
QUESTION_COLUMNS = (
    "id",
    "set_id",
    "task_id",
    "position",
    "stage",
    "question_type",
    "stem",
    "options",
    "expected_answer",
    "decimals",
    "tolerance",
    "explanation",
    "key_points",
    "source_sentence",
    "source_start",
    "source_end",
    "point_id",
    "answered_at",
    "revealed_at",
    "user_answer",
    "correct",
    "reason",
    "error_cause",
    "feedback",
    "answer_id",
    "voided_at",
)

SET_PAGE_SIZE = 50
QUESTION_SET_BATCH = 8
RESULT_TASK_BATCH = 20


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


def encode_outline(outline: Sequence[ChapterMark]) -> str:
    """The outline as stored JSON text: `[[title, digest], ...]`."""
    return _json([[mark.title, mark.digest] for mark in outline])


def set_values(quiz_set: QuizSet) -> dict[str, Any]:
    """Column values of a set; `created_at` stays a datetime for the backend to convert."""
    return {
        "id": quiz_set.id,
        "task_id": quiz_set.task_id,
        "chapter_index": quiz_set.chapter_index,
        "chapter_title": quiz_set.chapter_title,
        "chapter_digest": quiz_set.chapter_digest,
        "placed_title": quiz_set.placed_title,
        "placed_digest": quiz_set.placed_digest,
        "placed_outline": encode_outline(quiz_set.placed_outline),
        "example": None if quiz_set.example is None else _json(asdict(quiz_set.example)),
        "dropped": quiz_set.dropped,
        "model": quiz_set.model,
        "created_at": quiz_set.created_at,
    }


def question_values(question: QuizQuestion) -> dict[str, Any]:
    """Column values of a question; the two settlement times stay datetimes for the backend to convert."""
    settlement = question.settlement or Settlement()
    return {
        "id": question.id,
        "set_id": question.set_id,
        "task_id": question.task_id,
        "position": question.position,
        "stage": question.stage.value,
        "question_type": question.question_type.value,
        "stem": question.stem,
        "options": _json([asdict(option) for option in question.options]),
        "expected_answer": question.expected_answer,
        "decimals": question.decimals,
        "tolerance": None if question.tolerance is None else str(question.tolerance),
        "explanation": question.explanation,
        "key_points": _json(list(question.key_points)),
        "source_sentence": question.source_sentence,
        "source_start": question.source_start,
        "source_end": question.source_end,
        "point_id": question.point_id,
        "answered_at": settlement.answered_at,
        "revealed_at": settlement.revealed_at,
        "user_answer": settlement.user_answer,
        "correct": settlement.correct,
        "reason": settlement.reason,
        "error_cause": None if settlement.error_cause is None else settlement.error_cause.value,
        "feedback": settlement.feedback,
        "answer_id": question.answer_id,
        "voided_at": None,
    }


def _timestamp(value: Any) -> datetime | None:
    """Stored times are UTC: a naive datetime from SQLAlchemy, a string from the Data API."""
    if value is None:
        return None
    parsed = value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace(" ", "T"))
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)


def _optional_int(value: Any) -> int | None:
    return None if value is None else int(value)


def _optional_str(value: Any) -> str | None:
    return None if value is None else str(value)


def _settlement(row: Mapping[str, Any]) -> Settlement | None:
    answered_at = _timestamp(row["answered_at"])
    revealed_at = _timestamp(row["revealed_at"])
    if answered_at is None and revealed_at is None:
        return None
    return Settlement(
        answered_at=answered_at,
        revealed_at=revealed_at,
        user_answer=row["user_answer"],
        correct=None if row["correct"] is None else bool(row["correct"]),
        reason=row["reason"],
        error_cause=ErrorCause(row["error_cause"]) if row["error_cause"] else None,
        feedback=str(row["feedback"]),
    )


def question_from_row(row: Mapping[str, Any]) -> QuizQuestion:
    try:
        return QuizQuestion(
            id=str(row["id"]),
            set_id=str(row["set_id"]),
            task_id=str(row["task_id"]),
            position=int(row["position"]),
            stage=QuizStage(row["stage"]),
            question_type=QuestionType(row["question_type"]),
            stem=str(row["stem"]),
            options=tuple(ChoiceOption(**option) for option in json.loads(row["options"])),
            expected_answer=str(row["expected_answer"]),
            decimals=_optional_int(row["decimals"]),
            tolerance=None if row["tolerance"] is None else Decimal(row["tolerance"]),
            explanation=str(row["explanation"]),
            key_points=tuple(json.loads(row["key_points"])),
            source_sentence=str(row["source_sentence"]),
            source_start=int(row["source_start"]),
            source_end=int(row["source_end"]),
            point_id=_optional_str(row["point_id"]),
            settlement=_settlement(row),
            answer_id=_optional_str(row["answer_id"]),
            voided=row["voided_at"] is not None,
        )
    except (ArithmeticError, KeyError, TypeError, ValueError):
        raise QuizStoreError("A stored quiz question is invalid") from None


def point_ids(quiz_set: QuizSet) -> list[str]:
    return sorted({question.point_id for question in quiz_set.questions if question.point_id is not None})


def with_points(quiz_set: QuizSet, existing: Collection[str]) -> QuizSet:
    """The set with `point_id` cleared on questions whose point is not in `existing`."""
    questions = tuple(
        question if question.point_id is None or question.point_id in existing else replace(question, point_id=None)
        for question in quiz_set.questions
    )
    return replace(quiz_set, questions=questions)


def set_from_row(row: Mapping[str, Any], questions: Iterable[QuizQuestion]) -> QuizSet:
    try:
        example = None if row["example"] is None else json.loads(row["example"])
        return QuizSet(
            id=str(row["id"]),
            task_id=str(row["task_id"]),
            chapter_index=_optional_int(row["chapter_index"]),
            chapter_title=str(row["chapter_title"]),
            chapter_digest=str(row["chapter_digest"]),
            placed_title=str(row["placed_title"]),
            placed_digest=str(row["placed_digest"]),
            placed_outline=tuple(ChapterMark(*mark) for mark in json.loads(row["placed_outline"])),
            example=None
            if example is None
            else WorkedExample(
                stem=example["stem"],
                steps=tuple(ExampleStep(**step) for step in example["steps"]),
                answer=example["answer"],
                source_sentence=example["source_sentence"],
            ),
            dropped=int(row["dropped"]),
            model=str(row["model"]),
            created_at=_timestamp(row["created_at"]),  # type: ignore[arg-type]
            questions=tuple(questions),
        )
    except (KeyError, TypeError, ValueError):
        raise QuizStoreError("A stored quiz set is invalid") from None


_INSERT_SET_SQL = """
INSERT INTO quiz_sets (
    id, clerk_user_id, task_id, chapter_index, chapter_title, chapter_digest, placed_title, placed_digest,
    placed_outline, example, dropped, model, created_at
)
VALUES (
    CAST(:id AS uuid), CAST(:clerk_user_id AS TEXT), CAST(:task_id AS TEXT), CAST(:chapter_index AS INTEGER),
    CAST(:chapter_title AS TEXT), CAST(:chapter_digest AS TEXT), CAST(:placed_title AS TEXT),
    CAST(:placed_digest AS TEXT), CAST(:placed_outline AS TEXT), CAST(:example AS TEXT), :dropped,
    CAST(:model AS TEXT), CAST(:created_at AS TIMESTAMPTZ)
)
""".strip()

# The questions of one set travel as a JSON document, so a set costs one call whatever its length.
_INSERT_QUESTIONS_SQL = f"""
INSERT INTO quiz_questions (clerk_user_id, {", ".join(QUESTION_COLUMNS)})
SELECT CAST(:clerk_user_id AS TEXT), {", ".join(f"q.{column}" for column in QUESTION_COLUMNS)}
FROM jsonb_to_recordset(CAST(:questions AS JSONB)) AS q(
    id UUID, set_id UUID, task_id TEXT, position INTEGER, stage TEXT, question_type TEXT, stem TEXT,
    options TEXT, expected_answer TEXT, decimals INTEGER, tolerance TEXT, explanation TEXT,
    key_points TEXT, source_sentence TEXT, source_start INTEGER, source_end INTEGER, point_id UUID,
    answered_at TIMESTAMPTZ, revealed_at TIMESTAMPTZ, user_answer TEXT, correct BOOLEAN, reason TEXT,
    error_cause TEXT, feedback TEXT, answer_id UUID, voided_at TIMESTAMPTZ
)
""".strip()

_SCORING_QUESTION = "q.answered_at IS NOT NULL AND q.voided_at IS NULL"

_DELETE_SUPERSEDED_SQL = f"""
DELETE FROM quiz_sets
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND task_id = CAST(:task_id AS TEXT)
  AND chapter_index = :chapter_index
  AND id <> CAST(:id AS uuid)
  AND id IS DISTINCT FROM (
      SELECT s.id
      FROM quiz_sets s
      WHERE s.clerk_user_id = CAST(:clerk_user_id AS TEXT)
        AND s.task_id = CAST(:task_id AS TEXT)
        AND s.chapter_index = :chapter_index
        AND s.id <> CAST(:id AS uuid)
        AND EXISTS (SELECT 1 FROM quiz_questions q WHERE q.set_id = s.id AND {_SCORING_QUESTION})
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT 1
  )
""".strip()

_LIST_SETS_SQL = f"""
SELECT {", ".join(SET_COLUMNS)}
FROM quiz_sets
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND task_id = CAST(:task_id AS TEXT)
ORDER BY created_at DESC, id DESC
LIMIT :row_limit OFFSET :row_offset
""".strip()

_GET_QUESTION_SQL = f"""
SELECT {", ".join(QUESTION_COLUMNS)}
FROM quiz_questions
WHERE id = CAST(:id AS uuid)
  AND clerk_user_id = CAST(:clerk_user_id AS TEXT)
""".strip()

_PLACE_SETS_SQL = """
UPDATE quiz_sets AS s
SET chapter_index = p.i, placed_title = p.title, placed_digest = p.digest, placed_outline = p.outline,
    chapter_digest = COALESCE(p.origin, s.chapter_digest)
FROM jsonb_to_recordset(CAST(:placements AS JSONB)) AS p(
    id UUID, i INTEGER, title TEXT, digest TEXT, outline TEXT, origin TEXT
)
WHERE s.id = p.id
  AND s.clerk_user_id = CAST(:clerk_user_id AS TEXT)
""".strip()

_DELETE_NOTE_SQL = """
DELETE FROM quiz_sets
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND task_id = CAST(:task_id AS TEXT)
""".strip()


def _placeholders(prefix: str, sql_type: str, values: Sequence[str]) -> tuple[str, dict[str, Any]]:
    names = [f"{prefix}_{position}" for position in range(len(values))]
    return ", ".join(f"CAST(:{name} AS {sql_type})" for name in names), dict(zip(names, values, strict=True))


def _lock_points_sql(placeholders: str) -> str:
    return f"""
SELECT id
FROM knowledge_points
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND id IN ({placeholders})
FOR KEY SHARE
""".strip()


def _questions_sql(placeholders: str) -> str:
    return f"""
SELECT {", ".join(QUESTION_COLUMNS)}
FROM quiz_questions
WHERE clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND set_id IN ({placeholders})
ORDER BY set_id, position, id
""".strip()


def _results_sql(placeholders: str) -> str:
    return f"""
SELECT s.task_id, s.chapter_index,
       SUM(CASE WHEN q.correct THEN 1 ELSE 0 END) AS correct,
       COUNT(*) AS total
FROM quiz_sets s
JOIN quiz_questions q ON q.set_id = s.id
WHERE s.clerk_user_id = CAST(:clerk_user_id AS TEXT)
  AND s.task_id IN ({placeholders})
  AND s.chapter_index IS NOT NULL
  AND {_SCORING_QUESTION}
GROUP BY s.id
ORDER BY s.created_at DESC, s.id DESC
""".strip()


def _iso(value: datetime | None) -> str | None:
    return None if value is None else value.astimezone(UTC).isoformat()


@contextmanager
def _failures(operation: str) -> Iterator[None]:
    try:
        yield
    except QuizStoreError:
        raise
    except DataApiResponseTooLargeError as exc:
        raise QuizStoreError(f"{operation}: the result was too large for the Data API") from exc
    except Exception as exc:
        raise QuizStoreError(operation) from exc


class DataApiQuizStore:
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

    def list_sets(self, clerk_user_id: str, task_id: str) -> list[QuizSet]:
        owner = {"clerk_user_id": clerk_user_id, "task_id": task_id}
        with _failures("Quiz listing failed"), self._joined() as transaction:
            set_rows: list[dict[str, Any]] = []
            while True:
                page = transaction.query(
                    _LIST_SETS_SQL, {**owner, "row_limit": SET_PAGE_SIZE, "row_offset": len(set_rows)}
                )
                set_rows.extend(page)
                if len(page) < SET_PAGE_SIZE:
                    break
            questions: dict[str, list[QuizQuestion]] = {}
            set_ids = [str(row["id"]) for row in set_rows]
            for start in range(0, len(set_ids), QUESTION_SET_BATCH):
                placeholders, names = _placeholders("set", "uuid", set_ids[start : start + QUESTION_SET_BATCH])
                for row in transaction.query(
                    _questions_sql(placeholders), {"clerk_user_id": clerk_user_id, **names}
                ):
                    question = question_from_row(row)
                    questions.setdefault(question.set_id, []).append(question)
            return [set_from_row(row, questions.get(str(row["id"]), ())) for row in set_rows]

    def get_question(self, clerk_user_id: str, question_id: str) -> QuizQuestion | None:
        # A string that is no UUID names no question; the `uuid` column would refuse it.
        if not _UUID_STRING.fullmatch(question_id):
            return None
        with _failures("Quiz question lookup failed"), self._database.transaction() as transaction:
            rows = transaction.query(_GET_QUESTION_SQL, {"id": question_id, "clerk_user_id": clerk_user_id})
            return question_from_row(rows[0]) if rows else None

    def add_set(self, clerk_user_id: str, quiz_set: QuizSet) -> QuizSet:
        with _failures("Quiz set could not be saved"), self._joined() as transaction:
            if wanted := point_ids(quiz_set):
                placeholders, names = _placeholders("point", "uuid", wanted)
                rows = transaction.query(_lock_points_sql(placeholders), {"clerk_user_id": clerk_user_id, **names})
                quiz_set = with_points(quiz_set, {str(row["id"]) for row in rows})
            values = set_values(quiz_set)
            questions = [question_values(question) for question in quiz_set.questions]
            for question in questions:
                question["answered_at"] = _iso(question["answered_at"])
                question["revealed_at"] = _iso(question["revealed_at"])
            transaction.execute(
                _INSERT_SET_SQL,
                {**values, "created_at": _iso(quiz_set.created_at), "clerk_user_id": clerk_user_id},
            )
            if questions:
                transaction.execute(
                    _INSERT_QUESTIONS_SQL, {"clerk_user_id": clerk_user_id, "questions": json.dumps(questions)}
                )
            if quiz_set.chapter_index is not None:
                transaction.execute(
                    _DELETE_SUPERSEDED_SQL,
                    {
                        "clerk_user_id": clerk_user_id,
                        "task_id": quiz_set.task_id,
                        "chapter_index": quiz_set.chapter_index,
                        "id": quiz_set.id,
                    },
                )
        return quiz_set

    def place_sets(self, clerk_user_id: str, places: Mapping[str, ChapterPlace]) -> None:
        if not places:
            return
        document = json.dumps(
            [
                {
                    "id": set_id,
                    "i": place.index,
                    "origin": place.digest if isinstance(place, UpgradedOrigin) else None,
                    "title": place.title,
                    "digest": place.digest,
                    "outline": encode_outline(place.outline),
                }
                for set_id, place in places.items()
            ]
        )
        with _failures("Quiz sets could not be placed"), self._joined() as transaction:
            transaction.execute(_PLACE_SETS_SQL, {"clerk_user_id": clerk_user_id, "placements": document})

    def settle(self, clerk_user_id: str, question_id: str, settlement: Settlement) -> bool:
        if not _UUID_STRING.fullmatch(question_id):
            return False
        with _failures("Quiz question could not be closed"), self._database.transaction() as transaction:
            return close_question(transaction, clerk_user_id, question_id, settlement)

    def chapter_results(
        self, clerk_user_id: str, task_ids: Collection[str]
    ) -> dict[str, dict[int, QuizResult]]:
        ordered = list(dict.fromkeys(task_ids))
        results: dict[str, dict[int, QuizResult]] = {}
        for start in range(0, len(ordered), RESULT_TASK_BATCH):
            placeholders, names = _placeholders("task", "TEXT", ordered[start : start + RESULT_TASK_BATCH])
            with _failures("Quiz results lookup failed"), self._database.transaction() as transaction:
                rows = transaction.query(_results_sql(placeholders), {"clerk_user_id": clerk_user_id, **names})
                for row in rows:
                    # Newest first: the first set of a chapter is the one that counts.
                    results.setdefault(str(row["task_id"]), {}).setdefault(
                        int(row["chapter_index"]), QuizResult(int(row["correct"]), int(row["total"]))
                    )
        return results

    def delete_note(self, clerk_user_id: str, task_id: str) -> None:
        with _failures("Quiz sets could not be deleted"), self._database.transaction() as transaction:
            # The questions cascade with their sets.
            transaction.execute(_DELETE_NOTE_SQL, {"clerk_user_id": clerk_user_id, "task_id": task_id})
