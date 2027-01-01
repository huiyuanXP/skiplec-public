"""Review scheduling: spaced-repetition ladders per knowledge kind.

`ReviewState.step` is the ladder index that produced `next_review_at`; -1 means
the point has not been scheduled yet. Grades follow SM-2 vocabulary: again
restarts the ladder, hard repeats the current interval, good moves one step up
and easy skips one.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta

from app.learning.mastery import CONSOLIDATION_WINDOW, MASTERED_AT
from app.learning.models import Grade, KnowledgeKind

INTERVAL_DAYS: dict[KnowledgeKind, tuple[int, ...]] = {
    KnowledgeKind.MEMORY: (0, 1, 3, 7, 14, 30, 60),
    KnowledgeKind.CONCEPT: (3, 7, 14, 30),
    KnowledgeKind.PROCEDURE: (3, 7, 14),
    KnowledgeKind.DESIGN: (3, 7, 14, 30),
}

_STEP_DELTA = {Grade.AGAIN: None, Grade.HARD: 0, Grade.GOOD: 1, Grade.EASY: 2}


@dataclass(frozen=True)
class ReviewState:
    step: int = -1
    next_review_at: datetime | None = None


def advance(state: ReviewState, kind: KnowledgeKind, grade: Grade, now: datetime) -> ReviewState:
    """Schedule the next review after a graded review taken at `now`."""
    ladder = INTERVAL_DAYS[kind]
    delta = _STEP_DELTA[grade]
    step = 0 if delta is None else max(state.step + delta, 0)
    step = min(step, len(ladder) - 1)
    return ReviewState(step=step, next_review_at=now + timedelta(days=ladder[step]))


def after_answer(
    state: ReviewState,
    kind: KnowledgeKind,
    grade: Grade,
    now: datetime,
    last_consolidated_at: datetime | None,
) -> ReviewState:
    """Apply an answer: a successful repeat within the consolidation window changes nothing."""
    repeated = last_consolidated_at is not None and now - last_consolidated_at < CONSOLIDATION_WINDOW
    if repeated and grade is not Grade.AGAIN:
        return state
    return advance(state, kind, grade, now)


def needs_attention(mastery: int, state: ReviewState, now: datetime) -> bool:
    """True while the point is unmastered or its review is due."""
    if mastery < MASTERED_AT:
        return True
    return state.next_review_at is not None and state.next_review_at <= now
