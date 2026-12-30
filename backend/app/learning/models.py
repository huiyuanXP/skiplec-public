"""Vocabulary shared by the learning domain: kinds, grades, causes, records."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from datetime import datetime
from enum import StrEnum
from uuid import uuid4

from app.kernel.artifacts import OpContext


def writer_columns(writer: OpContext | None) -> dict[str, str | None]:
    return {
        "writer_type": writer.writer_type if writer else None,
        "writer_id": writer.writer_id if writer else None,
        "run_id": writer.run_id if writer else None,
        "group_id": writer.group_id if writer else None,
    }


def stored_writer(
    writer_type: str | None, writer_id: str | None, run_id: str | None, group_id: str | None
) -> OpContext | None:
    if not group_id:
        return None
    if writer_type is None or writer_id is None:
        raise ValueError("A knowledge write group requires a writer")
    return OpContext(writer_type, writer_id, run_id, group_id)


class KnowledgeKind(StrEnum):
    """What the learner has to do with the knowledge point; picks the review rhythm."""

    MEMORY = "memory"
    CONCEPT = "concept"
    PROCEDURE = "procedure"
    DESIGN = "design"


class Grade(StrEnum):
    """Self-assessed recall quality of one review, SM-2 style."""

    AGAIN = "again"
    HARD = "hard"
    GOOD = "good"
    EASY = "easy"


class ErrorCause(StrEnum):
    """Evidenced reason behind a wrong answer."""

    STRUCTURAL_GAP = "structural_gap"
    MISUNDERSTANDING = "misunderstanding"
    APPLICATION_ERROR = "application_error"
    METACOGNITIVE_ERROR = "metacognitive_error"


class QuestionType(StrEnum):
    CHOICE = "choice"
    NUMERIC = "numeric"
    OPEN = "open"


class MasterySource(StrEnum):
    """Whether the stored mastery comes from answers or from a manual mark."""

    COMPUTED = "computed"
    MANUAL = "manual"


@dataclass(frozen=True)
class KnowledgePoint:
    id: str
    clerk_user_id: str
    term: str
    term_key: str
    kind: KnowledgeKind
    definition: str
    mastery: int
    mastery_source: MasterySource
    reset_at: datetime | None
    review_step: int
    next_review_at: datetime | None
    created_at: datetime
    updated_at: datetime
    course_id: str | None = None
    tags: str = ""
    writer: OpContext | None = None
    aliases: tuple[str, ...] = ()
    source_url: str | None = None
    definition_source: str = "user"
    source_task_id: str | None = None
    # Point ids can recur when the same term is submitted after a merge.
    explanation_key: str = field(default_factory=lambda: str(uuid4()))

    @property
    def content_version(self) -> str:
        """Identifies the term, kind and definition that explanations and review cards track."""
        content = json.dumps([self.term, self.kind.value, self.definition], ensure_ascii=False)
        return hashlib.sha256(content.encode()).hexdigest()[:32]

    @property
    def version(self) -> str:
        """Identifies the content the user can edit, course included; answering and reviewing keep it unchanged."""
        content = json.dumps([self.term, self.kind.value, self.definition, self.course_id], ensure_ascii=False)
        return hashlib.sha256(content.encode()).hexdigest()[:32]


@dataclass(frozen=True)
class AnswerRecord:
    id: str
    point_id: str
    clerk_user_id: str
    question_type: QuestionType
    stem: str
    expected_answer: str
    user_answer: str
    correct: bool
    grade: Grade
    error_cause: ErrorCause | None
    task_id: str | None
    source_sentence: str | None
    source_start: int | None
    source_end: int | None
    fingerprint: str
    answered_at: datetime
    voided_at: datetime | None = None
    writer: OpContext | None = None


@dataclass(frozen=True)
class MatchPoint:
    """The columns note matching needs; the definition stays in the database."""

    id: str
    term: str
    term_key: str
    kind: KnowledgeKind
    mastery: int
    review_step: int
    next_review_at: datetime | None
    mastery_source: MasterySource = MasterySource.COMPUTED
    aliases: tuple[str, ...] = ()
