"""The planner turns mastery, review state and wrong-answer evidence into a per-point writing plan."""

from __future__ import annotations

from collections.abc import Collection
from datetime import datetime, timedelta, timezone

import pytest

from app.cheatsheet.planner import (
    EVIDENCE_FIELD_CHARS,
    EVIDENCE_PER_POINT,
    MAX_PLAN_POINTS,
    DetailTier,
    PointEvidence,
    Standing,
    WritingStyle,
    build_plan,
    load_evidence,
)
from app.learning.models import (
    AnswerRecord,
    ErrorCause,
    Grade,
    KnowledgeKind,
    KnowledgePoint,
    MasterySource,
    QuestionType,
)
from app.learning.store import ANSWER_PAGE_LIMIT

NOW = datetime(2026, 12, 10, 9, 0, tzinfo=timezone.utc)


def point(
    term: str = "TLB",
    *,
    mastery: int = 0,
    step: int = -1,
    due: datetime | None = None,
    source: MasterySource = MasterySource.COMPUTED,
    reset_at: datetime | None = None,
    kind: KnowledgeKind = KnowledgeKind.CONCEPT,
) -> KnowledgePoint:
    return KnowledgePoint(
        id=f"id-{term}",
        clerk_user_id="user",
        term=term,
        term_key=term.lower(),
        kind=kind,
        definition="",
        mastery=mastery,
        mastery_source=source,
        reset_at=reset_at,
        review_step=step,
        next_review_at=due,
        created_at=NOW,
        updated_at=NOW,
    )


def answer(
    point_id: str,
    *,
    correct: bool,
    cause: ErrorCause | None = None,
    minutes_ago: int = 10,
    stem: str = "Which structure caches translations?",
    user_answer: str = "A",
    expected: str = "B",
) -> AnswerRecord:
    return AnswerRecord(
        id=f"a-{minutes_ago}-{user_answer}",
        point_id=point_id,
        clerk_user_id="user",
        question_type=QuestionType.CHOICE,
        stem=stem,
        expected_answer=expected,
        user_answer=user_answer,
        correct=correct,
        grade=Grade.GOOD if correct else Grade.AGAIN,
        error_cause=None if correct else cause,
        task_id=None,
        source_sentence=None,
        source_start=None,
        source_end=None,
        fingerprint="f",
        answered_at=NOW - timedelta(minutes=minutes_ago),
    )


def plan_of(*items: PointEvidence):
    return build_plan(list(items), NOW)


def only(item: PointEvidence):
    return plan_of(item).points[0]


# --- tiers ---------------------------------------------------------------------


@pytest.mark.parametrize(
    ("mastery", "tier"),
    [
        (0, DetailTier.DETAILED),
        (59, DetailTier.DETAILED),
        (60, DetailTier.STANDARD),
        (89, DetailTier.STANDARD),
        (90, DetailTier.RECALL),
        (100, DetailTier.RECALL),
    ],
)
def test_tier_follows_mastery_thresholds(mastery, tier):
    p = point(mastery=mastery, step=1, due=NOW + timedelta(days=30))

    planned = only(PointEvidence(p, [answer(p.id, correct=True)]))

    assert planned.tier is tier
    assert planned.standing is Standing.TESTED


def test_point_without_answers_is_untested_and_gets_standard_detail():
    planned = only(PointEvidence(point(), []))

    assert (planned.standing, planned.tier) == (Standing.UNTESTED, DetailTier.STANDARD)
    assert planned.evidence == ()
    assert planned.style is WritingStyle.PLAIN


def test_manually_mastered_point_without_answers_is_recall_only():
    p = point(mastery=100, step=2, due=NOW + timedelta(days=30), source=MasterySource.MANUAL)

    planned = only(PointEvidence(p, []))

    assert (planned.standing, planned.tier) == (Standing.TESTED, DetailTier.RECALL)


# --- forgetting decay ----------------------------------------------------------


def test_mastered_point_whose_review_is_due_returns_at_standard_detail():
    p = point(mastery=100, step=2, due=NOW - timedelta(days=1))

    planned = only(PointEvidence(p, [answer(p.id, correct=True)]))

    assert (planned.standing, planned.tier) == (Standing.DUE, DetailTier.STANDARD)


def test_mastered_point_close_to_its_review_is_at_risk_and_returns_at_standard_detail():
    p = point(mastery=100, step=2, due=NOW + timedelta(days=2))

    planned = only(PointEvidence(p, [answer(p.id, correct=True)]))

    assert (planned.standing, planned.tier) == (Standing.AT_RISK, DetailTier.STANDARD)


def test_decay_never_lowers_the_detail_of_a_weak_point():
    p = point(mastery=20, step=0, due=NOW - timedelta(days=1))

    planned = only(PointEvidence(p, [answer(p.id, correct=False)]))

    assert (planned.standing, planned.tier) == (Standing.DUE, DetailTier.DETAILED)


# --- error cause -> style ------------------------------------------------------


@pytest.mark.parametrize(
    ("cause", "style"),
    [
        (ErrorCause.MISUNDERSTANDING, WritingStyle.CONTRAST_TABLE),
        (ErrorCause.APPLICATION_ERROR, WritingStyle.STEP_CHECKLIST),
        (ErrorCause.STRUCTURAL_GAP, WritingStyle.FRAMEWORK_COMPLETION),
        (ErrorCause.METACOGNITIVE_ERROR, WritingStyle.SELF_CHECK),
    ],
)
def test_error_cause_selects_the_writing_style(cause, style):
    p = point(mastery=30, step=0, due=NOW + timedelta(days=9))

    planned = only(PointEvidence(p, [answer(p.id, correct=False, cause=cause)]))

    assert planned.style is style
    assert planned.dominant_cause is cause


def test_most_frequent_cause_wins_and_a_tie_goes_to_the_latest_answer():
    p = point(mastery=30, step=0, due=NOW + timedelta(days=9))
    frequent = [
        answer(p.id, correct=False, cause=ErrorCause.APPLICATION_ERROR, minutes_ago=50, user_answer="x1"),
        answer(p.id, correct=False, cause=ErrorCause.APPLICATION_ERROR, minutes_ago=40, user_answer="x2"),
        answer(p.id, correct=False, cause=ErrorCause.MISUNDERSTANDING, minutes_ago=5, user_answer="x3"),
    ]
    tied = [
        answer(p.id, correct=False, cause=ErrorCause.APPLICATION_ERROR, minutes_ago=50, user_answer="y1"),
        answer(p.id, correct=False, cause=ErrorCause.MISUNDERSTANDING, minutes_ago=5, user_answer="y2"),
    ]

    assert only(PointEvidence(p, frequent)).dominant_cause is ErrorCause.APPLICATION_ERROR
    assert only(PointEvidence(p, tied)).dominant_cause is ErrorCause.MISUNDERSTANDING


def test_wrong_answers_without_a_cause_keep_the_plain_style():
    p = point(mastery=30, step=0, due=NOW + timedelta(days=9))

    planned = only(PointEvidence(p, [answer(p.id, correct=False, cause=None)]))

    assert planned.style is WritingStyle.PLAIN
    assert planned.dominant_cause is None
    assert len(planned.evidence) == 1


# --- evidence ------------------------------------------------------------------


def test_evidence_is_the_newest_wrong_answers_up_to_the_limit():
    p = point(mastery=30, step=0, due=NOW + timedelta(days=9))
    answers = [answer(p.id, correct=False, minutes_ago=m, user_answer=f"ans{m}") for m in (90, 80, 70, 60, 5)]
    answers.append(answer(p.id, correct=True, minutes_ago=1, user_answer="right"))

    planned = only(PointEvidence(p, answers))

    assert len(planned.evidence) == EVIDENCE_PER_POINT
    assert [snippet.user_answer for snippet in planned.evidence] == ["ans5", "ans60", "ans70"]


def test_long_evidence_fields_are_truncated():
    p = point(mastery=30, step=0, due=NOW + timedelta(days=9))
    long = "q" * (EVIDENCE_FIELD_CHARS * 3)

    planned = only(PointEvidence(p, [answer(p.id, correct=False, stem=long, user_answer=long, expected=long)]))

    snippet = planned.evidence[0]
    for field in (snippet.stem, snippet.user_answer, snippet.expected_answer):
        assert len(field) == EVIDENCE_FIELD_CHARS
        assert field.endswith("…")


def test_a_point_without_counted_answers_after_a_reset_is_untested():
    reset = NOW - timedelta(minutes=30)
    p = point(mastery=0, step=-1, reset_at=reset)

    planned = only(PointEvidence(p, []))

    assert planned.standing is Standing.UNTESTED
    assert planned.evidence == ()
    assert planned.dominant_cause is None


def test_planner_uses_the_counted_answers_after_a_reset():
    reset = NOW - timedelta(minutes=30)
    p = point(mastery=0, step=-1, reset_at=reset)
    after = answer(p.id, correct=False, cause=ErrorCause.MISUNDERSTANDING, minutes_ago=10)

    planned = only(PointEvidence(p, [after]))

    assert len(planned.evidence) == 1
    assert planned.dominant_cause is ErrorCause.MISUNDERSTANDING


# --- ordering and size ---------------------------------------------------------


def test_plan_lists_weak_points_first_then_standard_then_recall():
    weak = point("weak", mastery=10, step=0, due=NOW + timedelta(days=9))
    mid = point("mid", mastery=70, step=1, due=NOW + timedelta(days=9))
    untested = point("untested")
    strong = point("strong", mastery=100, step=3, due=NOW + timedelta(days=20))

    plan = plan_of(
        PointEvidence(strong, [answer(strong.id, correct=True)]),
        PointEvidence(untested, []),
        PointEvidence(mid, [answer(mid.id, correct=True)]),
        PointEvidence(weak, [answer(weak.id, correct=False)]),
    )

    assert [p.term for p in plan.points] == ["weak", "mid", "untested", "strong"]
    assert plan.omitted == 0


def test_plan_keeps_the_neediest_points_when_the_scope_is_too_large():
    strong = [point(f"s{i:03d}", mastery=100, step=3, due=NOW + timedelta(days=20)) for i in range(MAX_PLAN_POINTS)]
    weak = point("weak", mastery=5, step=0, due=NOW + timedelta(days=9))
    items = [PointEvidence(p, [answer(p.id, correct=True)]) for p in strong]
    items.append(PointEvidence(weak, [answer(weak.id, correct=False)]))

    plan = plan_of(*items)

    assert len(plan.points) == MAX_PLAN_POINTS
    assert plan.points[0].term == "weak"
    assert plan.omitted == 1


def test_empty_scope_gives_an_empty_plan():
    plan = plan_of()

    assert plan.points == ()
    assert plan.omitted == 0


# --- loading evidence ----------------------------------------------------------


class SpyStore:
    def __init__(self, counted: dict[str, list[AnswerRecord]]) -> None:
        self._counted = counted
        self.reads: list[tuple[str, list[str], int]] = []

    def counted_answers(
        self, clerk_user_id: str, point_ids: Collection[str], limit: int
    ) -> dict[str, list[AnswerRecord]]:
        ids = list(point_ids)
        self.reads.append((clerk_user_id, ids, limit))
        return {point_id: self._counted[point_id] for point_id in ids if point_id in self._counted}


def test_load_evidence_reads_counted_answers_of_every_point_in_one_call():
    answered = point("answered", mastery=40, step=0, due=NOW + timedelta(days=3))
    fresh = point("fresh")
    store = SpyStore({answered.id: [answer(answered.id, correct=False)]})

    evidence = load_evidence(store, "user", [answered, fresh])

    assert store.reads == [("user", [answered.id, fresh.id], ANSWER_PAGE_LIMIT)]
    assert [len(item.answers) for item in evidence] == [1, 0]
