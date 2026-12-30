"""Completion model: how much of a chapter, note and course the learner has really done.

Everything here is pure. A chapter's completion combines up to three components,
each scored 0-1:

- reading: the furthest part of the chapter the learner has read, where
  `READ_DONE_AT` (90%) counts as fully read;
- mastery: the mean effective mastery of the knowledge points that appear in the
  chapter; a point's mastery decays once its review is overdue (see
  `effective_mastery`);
- quiz: the share of correct answers on the chapter's Quick Check questions. The
  slot exists; with no questions answered it is absent.

Reading is always available; mastery needs at least one knowledge point in the
chapter, quiz needs at least one answered question. The completion is the weighted
mean of the available components (`WEIGHTS`, renormalised), so a chapter without a
quiz can still reach 100%.

Only real answers verify a chapter. A computed point with a recorded answer, or a
quiz answer, is evidence; reading alone and manual "mastered" marks are not. A
chapter without evidence is marked `to_verify` and its computed completion stays at
or below `UNVERIFIED_CAP` (50%). Marking a chapter manually complete overrides its
completion to 1.0 and status to `done`; `to_verify` still reflects the evidence.

A note's completion is the mean of its chapters' completions and a course's is the
mean of its lessons' (notes never opened count as 0), so large courses move in
small, honest steps.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from enum import StrEnum
from typing import Protocol

from app.learning.models import KnowledgeKind, MasterySource
from app.learning.scheduling import INTERVAL_DAYS

READ_DONE_AT = 0.9
WEIGHTS: dict[str, float] = {"reading": 0.4, "mastery": 0.4, "quiz": 0.2}
UNVERIFIED_CAP = 0.5
DONE_AT = 0.8
AT_RISK_WINDOW = timedelta(days=3)
# An overdue point loses up to half its mastery, reached when it is overdue by one full review interval.
DECAY_FLOOR = 0.5


class ReviewStatus(StrEnum):
    """Where a point stands against its review schedule."""

    NONE = "none"
    ON_TRACK = "on_track"
    AT_RISK = "at_risk"
    DUE = "due"


class ProgressStatus(StrEnum):
    UNREAD = "unread"
    IN_PROGRESS = "in_progress"
    DONE = "done"


@dataclass(frozen=True)
class PointInput:
    """The columns of a knowledge point the completion model reads."""

    id: str
    term: str
    kind: KnowledgeKind
    mastery: int
    mastery_source: MasterySource
    review_step: int
    next_review_at: datetime | None
    answered: bool


@dataclass(frozen=True)
class PointProgress:
    id: str
    term: str
    kind: KnowledgeKind
    mastery: int
    effective_mastery: int
    verified: bool
    mastery_source: MasterySource
    review: ReviewStatus
    next_review_at: datetime | None


@dataclass(frozen=True)
class QuizResult:
    """Answered Quick Check questions of one chapter."""

    correct: int
    total: int


@dataclass(frozen=True)
class ChapterCompletion:
    completion: float
    read_score: float
    mastery_score: float | None
    quiz_score: float | None
    to_verify: bool
    status: ProgressStatus
    due_count: int
    at_risk_count: int
    manual_complete: bool = False


class Scored(Protocol):
    """What a parent reads from a child: a chapter for a note, a note for a course."""

    @property
    def completion(self) -> float: ...

    @property
    def to_verify(self) -> bool: ...

    @property
    def status(self) -> ProgressStatus: ...


@dataclass(frozen=True)
class Aggregate:
    """A parent's completion over its children.

    `to_verify` holds while no child has evidence; `to_verify_count` says how many
    children still lack it.
    """

    completion: float
    to_verify: bool
    status: ProgressStatus
    total: int
    done: int
    started: int
    to_verify_count: int


def review_status(next_review_at: datetime | None, now: datetime) -> ReviewStatus:
    if next_review_at is None:
        return ReviewStatus.NONE
    if next_review_at <= now:
        return ReviewStatus.DUE
    if next_review_at - now <= AT_RISK_WINDOW:
        return ReviewStatus.AT_RISK
    return ReviewStatus.ON_TRACK


def effective_mastery(point: PointInput, now: datetime) -> int:
    """Stored mastery after forgetting: it decays linearly once the review is overdue.

    The interval is the length of the ladder step that scheduled the review (at least a
    day); a point overdue by that long keeps `DECAY_FLOOR` of its mastery.
    """
    if point.next_review_at is None or point.next_review_at > now:
        return point.mastery
    ladder = INTERVAL_DAYS[point.kind]
    step = min(max(point.review_step, 0), len(ladder) - 1)
    interval = timedelta(days=max(ladder[step], 1))
    overdue = min((now - point.next_review_at) / interval, 1.0)
    return int(point.mastery * (1 - (1 - DECAY_FLOOR) * overdue) + 0.5)


def assess_point(point: PointInput, now: datetime) -> PointProgress:
    return PointProgress(
        id=point.id,
        term=point.term,
        kind=point.kind,
        mastery=point.mastery,
        effective_mastery=effective_mastery(point, now),
        verified=point.mastery_source is MasterySource.COMPUTED and point.answered,
        mastery_source=point.mastery_source,
        review=review_status(point.next_review_at, now),
        next_review_at=point.next_review_at,
    )


def read_score(read_fraction: float) -> float:
    """Reading component: the share of the chapter read, full once `READ_DONE_AT` is reached."""
    return min(max(read_fraction, 0.0) / READ_DONE_AT, 1.0)


def read_status(read_fraction: float) -> ProgressStatus:
    """Reading state of a chapter: what the reader's status dot shows (the client mirrors these bounds)."""
    if read_fraction <= 0:
        return ProgressStatus.UNREAD
    return ProgressStatus.DONE if read_fraction >= READ_DONE_AT else ProgressStatus.IN_PROGRESS


def _status(completion: float, read_fraction: float, evidence: bool) -> ProgressStatus:
    if completion >= DONE_AT:
        return ProgressStatus.DONE
    if read_fraction <= 0 and not evidence:
        return ProgressStatus.UNREAD
    return ProgressStatus.IN_PROGRESS


def chapter_completion(
    read_fraction: float,
    points: Sequence[PointProgress],
    quiz: QuizResult | None = None,
    *,
    manual_complete: bool = False,
) -> ChapterCompletion:
    components: dict[str, float] = {"reading": read_score(read_fraction)}
    mastery_score = (
        sum(point.effective_mastery for point in points) / (100 * len(points)) if points else None
    )
    if mastery_score is not None:
        components["mastery"] = mastery_score
    quiz_score = quiz.correct / quiz.total if quiz is not None and quiz.total > 0 else None
    if quiz_score is not None:
        components["quiz"] = quiz_score

    weight = sum(WEIGHTS[name] for name in components)
    # Rounded so a mean that is 0.8 on paper is not 0.7999999 in floating point.
    completion = round(sum(WEIGHTS[name] * score for name, score in components.items()) / weight, 6)
    evidence = quiz_score is not None or any(point.verified for point in points)
    if manual_complete:
        # A manual completion is an explicit learner override: the chapter counts as done
        # while `to_verify` still reports whether real answers back it.
        completion = 1.0
        status = ProgressStatus.DONE
    else:
        if not evidence:
            completion = min(completion, UNVERIFIED_CAP)
        status = _status(completion, read_fraction, evidence)
    return ChapterCompletion(
        completion=completion,
        read_score=components["reading"],
        mastery_score=mastery_score,
        quiz_score=quiz_score,
        to_verify=not evidence,
        status=status,
        due_count=sum(point.review is ReviewStatus.DUE for point in points),
        at_risk_count=sum(point.review is ReviewStatus.AT_RISK for point in points),
        manual_complete=manual_complete,
    )


def aggregate(children: Iterable[Scored]) -> Aggregate:
    """Mean completion of the children; no children means 0 and nothing verified."""
    items = list(children)
    if not items:
        return Aggregate(0.0, True, ProgressStatus.UNREAD, 0, 0, 0, 0)
    completion = round(sum(child.completion for child in items) / len(items), 6)
    started = sum(child.status is not ProgressStatus.UNREAD for child in items)
    unverified = sum(child.to_verify for child in items)
    if completion >= DONE_AT:
        status = ProgressStatus.DONE
    elif started == 0:
        status = ProgressStatus.UNREAD
    else:
        status = ProgressStatus.IN_PROGRESS
    return Aggregate(
        completion=completion,
        to_verify=unverified == len(items),
        status=status,
        total=len(items),
        done=sum(child.status is ProgressStatus.DONE for child in items),
        started=started,
        to_verify_count=unverified,
    )
