"""Deterministic cheat-sheet planning from knowledge-point mastery and answer evidence.

The planner decides, per knowledge point, how much detail the sheet gives it, which
writing style fits its recorded error cause, and which wrong answers the writer sees.
It never calls a model: weaknesses come from recorded answers only.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Collection, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from enum import StrEnum
from typing import Protocol

from app.learning.mastery import WEAK_BELOW
from app.learning.models import AnswerRecord, ErrorCause, KnowledgeKind, KnowledgePoint, MasterySource
from app.learning.store import ANSWER_PAGE_LIMIT

# Mastery below the shared WEAK_BELOW is written in detail; from RECALL_AT_LEAST on a trigger line is enough.
RECALL_AT_LEAST = 90
# A review due within this window counts as "at risk": the point is about to decay.
AT_RISK_WINDOW = timedelta(days=3)
EVIDENCE_PER_POINT = 3
EVIDENCE_FIELD_CHARS = 400
DEFINITION_CHARS = 300
# One sheet is one LLM call; this keeps the prompt and the answer inside one response.
MAX_PLAN_POINTS = 80


class DetailTier(StrEnum):
    DETAILED = "detailed"
    STANDARD = "standard"
    RECALL = "recall"


class Standing(StrEnum):
    """What the answer history says about the point right now."""

    UNTESTED = "untested"
    DUE = "due"
    AT_RISK = "at_risk"
    TESTED = "tested"


class WritingStyle(StrEnum):
    """How the writer explains a point, chosen by the dominant recorded error cause."""

    PLAIN = "plain"
    CONTRAST_TABLE = "contrast_table"
    STEP_CHECKLIST = "step_checklist"
    FRAMEWORK_COMPLETION = "framework_completion"
    SELF_CHECK = "self_check"


_STYLE_BY_CAUSE = {
    ErrorCause.MISUNDERSTANDING: WritingStyle.CONTRAST_TABLE,
    ErrorCause.APPLICATION_ERROR: WritingStyle.STEP_CHECKLIST,
    ErrorCause.STRUCTURAL_GAP: WritingStyle.FRAMEWORK_COMPLETION,
    ErrorCause.METACOGNITIVE_ERROR: WritingStyle.SELF_CHECK,
}

_TIER_ORDER = {DetailTier.DETAILED: 0, DetailTier.STANDARD: 1, DetailTier.RECALL: 2}


@dataclass(frozen=True)
class PointEvidence:
    """A knowledge point with its newest counted answers, oldest first as the store returns them."""

    point: KnowledgePoint
    answers: Sequence[AnswerRecord]


@dataclass(frozen=True)
class EvidenceSnippet:
    stem: str
    user_answer: str
    expected_answer: str
    error_cause: ErrorCause | None


@dataclass(frozen=True)
class PointPlan:
    point_id: str
    term: str
    kind: KnowledgeKind
    definition: str
    mastery: int
    standing: Standing
    tier: DetailTier
    style: WritingStyle
    dominant_cause: ErrorCause | None
    evidence: tuple[EvidenceSnippet, ...]


@dataclass(frozen=True)
class CheatSheetPlan:
    # Neediest first: weak, then standard, then recall-only; ties by term.
    points: tuple[PointPlan, ...]
    # Points left out because the sheet holds at most MAX_PLAN_POINTS.
    omitted: int


class AnswerReader(Protocol):
    def counted_answers(
        self, clerk_user_id: str, point_ids: Collection[str], limit: int
    ) -> dict[str, list[AnswerRecord]]: ...


def load_evidence(store: AnswerReader, clerk_user_id: str, points: Sequence[KnowledgePoint]) -> list[PointEvidence]:
    """Read the counted answers of every point in one bulk store read.

    Each point gets its newest counted answers (not voided, later than the point's
    last reset), oldest first. Points without a counted answer get an empty list.
    """
    counted = store.counted_answers(clerk_user_id, [point.id for point in points], ANSWER_PAGE_LIMIT)
    return [PointEvidence(point, counted.get(point.id, [])) for point in points]


def _shorten(text: str) -> str:
    if len(text) <= EVIDENCE_FIELD_CHARS:
        return text
    return text[: EVIDENCE_FIELD_CHARS - 1] + "…"


def _dominant_cause(wrong: Sequence[AnswerRecord]) -> ErrorCause | None:
    """Most frequent recorded cause among wrong answers; a tie goes to the latest answer."""
    caused = [answer for answer in wrong if answer.error_cause is not None]
    if not caused:
        return None
    counts = Counter(answer.error_cause for answer in caused)
    best = max(counts.values())
    leaders = {cause for cause, count in counts.items() if count == best}
    return max((answer for answer in caused if answer.error_cause in leaders), key=lambda a: a.answered_at).error_cause


def _standing(item: PointEvidence, now: datetime) -> Standing:
    point = item.point
    if not item.answers and point.mastery_source is MasterySource.COMPUTED:
        return Standing.UNTESTED
    due = point.next_review_at
    if due is not None and due <= now:
        return Standing.DUE
    if due is not None and due <= now + AT_RISK_WINDOW:
        return Standing.AT_RISK
    return Standing.TESTED


def _tier(mastery: int, standing: Standing) -> DetailTier:
    if standing is Standing.UNTESTED:
        return DetailTier.STANDARD
    if mastery < WEAK_BELOW:
        return DetailTier.DETAILED
    if mastery < RECALL_AT_LEAST or standing in (Standing.DUE, Standing.AT_RISK):
        return DetailTier.STANDARD
    return DetailTier.RECALL


def _plan_point(item: PointEvidence, now: datetime) -> PointPlan:
    point = item.point
    wrong = sorted((answer for answer in item.answers if not answer.correct), key=lambda a: a.answered_at, reverse=True)
    standing = _standing(item, now)
    cause = _dominant_cause(wrong)
    return PointPlan(
        point_id=point.id,
        term=point.term,
        kind=point.kind,
        definition=point.definition[:DEFINITION_CHARS],
        mastery=point.mastery,
        standing=standing,
        tier=_tier(point.mastery, standing),
        style=WritingStyle.PLAIN if cause is None else _STYLE_BY_CAUSE[cause],
        dominant_cause=cause,
        evidence=tuple(
            EvidenceSnippet(
                stem=_shorten(answer.stem),
                user_answer=_shorten(answer.user_answer),
                expected_answer=_shorten(answer.expected_answer),
                error_cause=answer.error_cause,
            )
            for answer in wrong[:EVIDENCE_PER_POINT]
        ),
    )


def build_plan(items: Sequence[PointEvidence], now: datetime) -> CheatSheetPlan:
    plans = sorted(
        (_plan_point(item, now) for item in items),
        # Untested mastery is unknown, not low: tested points of a tier come first.
        key=lambda plan: (_TIER_ORDER[plan.tier], plan.standing is Standing.UNTESTED, plan.mastery, plan.term.casefold()),
    )
    return CheatSheetPlan(points=tuple(plans[:MAX_PLAN_POINTS]), omitted=max(0, len(plans) - MAX_PLAN_POINTS))
