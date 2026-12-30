"""Storage seam of the end-of-chapter quiz (Quick Check).

Both persistence backends (SQLAlchemy and the Aurora Data API) implement `QuizStore`. A
chapter keeps its newest set and the set contributing its score. Every method is scoped
to one `clerk_user_id`.

A question is settled once: `answered_at` or `revealed_at` is set by one conditional write
(`answered_at IS NULL AND revealed_at IS NULL`). When the question belongs to a knowledge
point, `KnowledgeStore.record_answer` does that write in the transaction that records the
evidence. Voiding the evidence stamps the question in the same transaction so the
decision survives a permanent deletion of the point.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from enum import StrEnum
from typing import NamedTuple, Protocol

from app.learning.completion import QuizResult
from app.learning.models import ErrorCause, QuestionType


class QuizStoreError(RuntimeError):
    """A quiz persistence operation failed."""


class QuestionSettledError(ValueError):
    """The question was already answered or its answer already shown."""


class QuizStage(StrEnum):
    # The worked example's structure with one key step left to fill in.
    COMPLETION = "completion"
    # The same idea under changed conditions.
    VARIATION = "variation"


@dataclass(frozen=True)
class ChoiceOption:
    label: str
    text: str


@dataclass(frozen=True)
class ExampleStep:
    step: str
    reason: str


@dataclass(frozen=True)
class WorkedExample:
    stem: str
    steps: tuple[ExampleStep, ...]
    answer: str
    source_sentence: str


@dataclass(frozen=True)
class Settlement:
    """How a question was closed: an answer with its verdict, or the answer shown on request."""

    answered_at: datetime | None = None
    revealed_at: datetime | None = None
    user_answer: str | None = None
    correct: bool | None = None
    # The deterministic grader's reason (`Verdict.reason`), e.g. `unit_mismatch`.
    reason: str | None = None
    error_cause: ErrorCause | None = None
    feedback: str = ""


@dataclass(frozen=True)
class QuizQuestion:
    id: str
    set_id: str
    task_id: str
    position: int
    stage: QuizStage
    question_type: QuestionType
    stem: str
    options: tuple[ChoiceOption, ...]
    # Choice: comma-separated labels. Numeric: the number and its unit. Open: a model answer.
    expected_answer: str
    decimals: int | None
    tolerance: Decimal | None
    explanation: str
    # What an open answer must contain; empty for the other types.
    key_points: tuple[str, ...]
    source_sentence: str
    # UTF-16 offsets of the sentence in the chapter text the set was written from.
    source_start: int
    source_end: int
    # None when the question trains no knowledge point, or its point was purged.
    point_id: str | None
    settlement: Settlement | None = None
    # The knowledge answer this question produced, when it counted as evidence.
    answer_id: str | None = None
    # True when the knowledge answer was voided; the question no longer counts toward the score.
    voided: bool = False


class ChapterMark(NamedTuple):
    """One chapter in an outline, by a short hash of its title and the digest of its text."""

    title: str
    digest: str


# A note's chapters in order; after the last listed one, a mark without a title for the text of the others.
Outline = tuple[ChapterMark, ...]


@dataclass(frozen=True)
class ChapterPlace:
    """The chapter a set belongs to now; when `index` is None, the last one it was in."""

    index: int | None
    title: str
    digest: str
    # Every chapter of the note when the set was placed, this one included.
    outline: Outline


@dataclass(frozen=True)
class QuizSet:
    id: str
    task_id: str
    # None while the note has no chapter the set belongs to; such a set is neither shown nor scored.
    chapter_index: int | None
    chapter_title: str
    chapter_digest: str
    # The chapter the set was last placed in, as in `ChapterPlace`; `chapter_title` and
    # `chapter_digest` stay what the questions were written from.
    placed_title: str
    placed_digest: str
    placed_outline: Outline
    example: WorkedExample | None
    # Questions the model wrote that failed the checks and were left out.
    dropped: int
    model: str
    created_at: datetime
    questions: tuple[QuizQuestion, ...]


class QuizStore(Protocol):
    def list_sets(self, clerk_user_id: str, task_id: str) -> list[QuizSet]:
        """Every stored set of the note with its questions in order, newest set first."""
        ...

    def get_question(self, clerk_user_id: str, question_id: str) -> QuizQuestion | None: ...

    def add_set(self, clerk_user_id: str, quiz_set: QuizSet) -> QuizSet:
        """Store a set and drop the chapter's superseded ones, in one transaction; returns what was stored.

        A question keeps its `point_id` only while the user has that point's row (live or in the
        trash). The rows are locked until the commit, so a concurrent merge or purge runs after the
        insert and carries the new questions along. Of the older sets with the same `chapter_index`
        only the one contributing the score stays. Inside a `named_lock` the write
        joins the lock's transaction.
        """
        ...

    def place_sets(self, clerk_user_id: str, places: Mapping[str, ChapterPlace]) -> None:
        """Set the chapter, title, digest and outline a set is last placed at (set id -> place)."""
        ...

    def settle(self, clerk_user_id: str, question_id: str, settlement: Settlement) -> bool:
        """Close an open question without evidence on a knowledge point; False when it was closed already."""
        ...

    def chapter_results(
        self, clerk_user_id: str, task_ids: Collection[str]
    ) -> dict[str, dict[int, QuizResult]]:
        """Per note and chapter, the result of the newest set with a scoring question.

        A question counts when answered and its own `voided_at` is null.
        """
        ...

    def delete_note(self, clerk_user_id: str, task_id: str) -> None:
        """Remove every set and question of the note."""
        ...
