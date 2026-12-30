"""Completion model: reading, mastery and quiz components, forgetting decay, verification, aggregation."""

from datetime import datetime, timedelta, timezone

import pytest

from app.learning.completion import (
    DONE_AT,
    READ_DONE_AT,
    UNVERIFIED_CAP,
    PointInput,
    ProgressStatus,
    QuizResult,
    ReviewStatus,
    aggregate,
    assess_point,
    chapter_completion,
    effective_mastery,
    read_status,
    review_status,
)
from app.learning.models import KnowledgeKind, MasterySource

NOW = datetime(2026, 12, 10, 9, 0, tzinfo=timezone.utc)


def days(count: float) -> datetime:
    return NOW + timedelta(days=count)


def point(
    mastery: int = 0,
    *,
    source: MasterySource = MasterySource.COMPUTED,
    step: int = -1,
    due: datetime | None = None,
    answered: bool = False,
    kind: KnowledgeKind = KnowledgeKind.CONCEPT,
    id: str = "p",
) -> PointInput:
    return PointInput(id, id, kind, mastery, source, step, due, answered=answered)


def assessed(*points: PointInput):
    return [assess_point(p, NOW) for p in points]


def test_an_unread_chapter_without_points_is_unread_and_to_verify():
    result = chapter_completion(0.0, [])

    assert result.completion == 0
    assert result.status is ProgressStatus.UNREAD
    assert result.to_verify is True
    assert result.mastery_score is None and result.quiz_score is None


def test_a_partly_read_chapter_without_points_scores_its_reading_and_stays_in_progress():
    result = chapter_completion(0.45, [])

    assert result.completion == pytest.approx(0.5)  # 0.45 / 0.9
    assert result.status is ProgressStatus.IN_PROGRESS


def test_reading_alone_never_passes_the_unverified_cap():
    result = chapter_completion(1.0, [])

    assert result.read_score == 1.0
    assert result.completion == UNVERIFIED_CAP
    assert result.to_verify is True
    assert result.status is ProgressStatus.IN_PROGRESS


def test_read_status_names_the_reading_state_of_a_chapter():
    assert read_status(0.0) is ProgressStatus.UNREAD
    assert read_status(0.01) is ProgressStatus.IN_PROGRESS
    assert read_status(READ_DONE_AT - 0.001) is ProgressStatus.IN_PROGRESS
    assert read_status(READ_DONE_AT) is ProgressStatus.DONE
    assert read_status(1.0) is ProgressStatus.DONE


def test_the_read_threshold_counts_as_fully_read():
    assert chapter_completion(READ_DONE_AT, []).read_score == 1.0
    assert chapter_completion(READ_DONE_AT / 2, []).read_score == pytest.approx(0.5)


def test_unanswered_points_keep_the_chapter_to_verify_even_when_fully_read():
    result = chapter_completion(1.0, assessed(point(0), point(0, id="q")))

    assert result.to_verify is True
    assert result.mastery_score == 0
    assert result.completion == UNVERIFIED_CAP
    assert result.status is ProgressStatus.IN_PROGRESS


def test_a_manual_mastered_mark_is_not_evidence():
    manual = point(100, source=MasterySource.MANUAL, step=2, due=days(10), answered=True)

    result = chapter_completion(1.0, assessed(manual))

    assert result.to_verify is True
    assert result.completion == UNVERIFIED_CAP


def test_answered_points_verify_and_mix_reading_with_mastery():
    answered = [
        point(80, step=1, due=days(10), answered=True),
        point(40, step=0, due=days(10), answered=True, id="q"),
    ]

    result = chapter_completion(0.9, assessed(*answered))

    assert result.to_verify is False
    assert result.mastery_score == pytest.approx(0.6)
    # Equal weights on reading (1.0) and mastery (0.6).
    assert result.completion == pytest.approx(0.8)
    assert result.status is ProgressStatus.DONE


def test_a_fully_mastered_fully_read_chapter_is_complete_without_a_quiz():
    result = chapter_completion(1.0, assessed(point(100, step=3, due=days(30), answered=True)))

    assert result.completion == pytest.approx(1.0)
    assert result.status is ProgressStatus.DONE


def test_answered_mastery_without_reading_counts_but_stays_in_progress():
    result = chapter_completion(0.0, assessed(point(100, step=3, due=days(30), answered=True)))

    assert result.completion == pytest.approx(0.5)
    assert result.status is ProgressStatus.IN_PROGRESS


def test_quiz_results_join_the_mean_and_verify_the_chapter():
    result = chapter_completion(1.0, [], QuizResult(correct=1, total=2))

    assert result.to_verify is False
    assert result.quiz_score == 0.5
    # reading 1.0 (w 0.4) and quiz 0.5 (w 0.2), renormalised.
    assert result.completion == pytest.approx((0.4 * 1.0 + 0.2 * 0.5) / 0.6)


def test_a_quiz_with_no_answers_is_absent():
    result = chapter_completion(1.0, [], QuizResult(correct=0, total=0))

    assert result.quiz_score is None
    assert result.to_verify is True


def test_all_three_components_use_their_weights():
    result = chapter_completion(1.0, assessed(point(50, step=1, due=days(10), answered=True)), QuizResult(2, 2))

    assert result.completion == pytest.approx(0.4 * 1.0 + 0.4 * 0.5 + 0.2 * 1.0)


def test_review_status_separates_due_at_risk_and_on_track():
    assert review_status(None, NOW) is ReviewStatus.NONE
    assert review_status(NOW - timedelta(minutes=1), NOW) is ReviewStatus.DUE
    assert review_status(NOW, NOW) is ReviewStatus.DUE
    assert review_status(days(2), NOW) is ReviewStatus.AT_RISK
    assert review_status(days(3), NOW) is ReviewStatus.AT_RISK
    assert review_status(days(3.5), NOW) is ReviewStatus.ON_TRACK


def test_mastery_is_untouched_until_the_review_is_overdue():
    assert effective_mastery(point(80, step=1, due=days(1)), NOW) == 80
    assert effective_mastery(point(80, step=1, due=NOW), NOW) == 80


def test_overdue_mastery_decays_linearly_up_to_half_over_one_interval():
    # Concept step 1 is a 7 day interval.
    half_interval = point(80, step=1, due=days(-3.5))
    full_interval = point(80, step=1, due=days(-7))
    much_later = point(80, step=1, due=days(-70))

    assert effective_mastery(half_interval, NOW) == 60
    assert effective_mastery(full_interval, NOW) == 40
    assert effective_mastery(much_later, NOW) == 40


def test_a_memory_point_with_a_zero_day_interval_still_decays_over_a_day():
    overdue = point(100, step=0, due=days(-0.5), kind=KnowledgeKind.MEMORY)

    assert effective_mastery(overdue, NOW) == 75


def test_decay_lowers_the_chapter_mastery_and_the_due_points_are_flagged():
    stale = point(80, step=1, due=days(-7))
    soon = point(80, step=1, due=days(2), id="soon")
    fresh = point(80, step=1, due=days(20), id="fresh")

    result = chapter_completion(1.0, assessed(stale, soon, fresh))

    assert result.mastery_score == pytest.approx((40 + 80 + 80) / 300)
    assert result.due_count == 1
    assert result.at_risk_count == 1


def test_assess_point_reports_evidence_and_review_state():
    answered = assess_point(point(70, step=0, due=days(-1), answered=True), NOW)
    unanswered = assess_point(point(0), NOW)
    scheduled = assess_point(point(70, step=2, due=days(10)), NOW)

    assert answered.verified is True and answered.review is ReviewStatus.DUE
    assert unanswered.verified is False and unanswered.review is ReviewStatus.NONE
    assert scheduled.verified is False


def chapter(read: float, *points: PointInput):
    return chapter_completion(read, assessed(*points))


def test_aggregate_is_the_mean_of_children():
    done = chapter(1.0, point(100, step=3, due=days(30), answered=True))
    started = chapter(0.45)
    untouched = chapter(0.0)

    result = aggregate([done, started, untouched])

    assert result.completion == pytest.approx((1.0 + 0.5 + 0.0) / 3)
    assert (result.total, result.done, result.started, result.to_verify_count) == (3, 1, 2, 2)
    assert result.to_verify is False
    assert result.status is ProgressStatus.IN_PROGRESS


def test_aggregate_of_unread_children_is_unread_and_to_verify():
    result = aggregate([chapter(0.0), chapter(0.0)])

    assert result.status is ProgressStatus.UNREAD
    assert result.to_verify is True and result.started == 0


def test_aggregate_of_nothing_is_zero_and_unread():
    result = aggregate([])

    assert (result.completion, result.total, result.done) == (0.0, 0, 0)
    assert result.status is ProgressStatus.UNREAD and result.to_verify is True


def test_aggregates_nest_from_notes_into_a_course():
    complete = aggregate([chapter(1.0, point(100, step=3, due=days(30), answered=True))])
    empty = aggregate([])

    course = aggregate([complete, empty])

    assert course.completion == pytest.approx(0.5)
    assert (course.total, course.done, course.started) == (2, 1, 1)


def test_the_done_threshold_is_inclusive():
    boundary = chapter_completion(0.9, assessed(point(60, step=1, due=days(10), answered=True)))  # (1.0 + 0.6) / 2

    assert boundary.completion == pytest.approx(DONE_AT)
    assert aggregate([boundary]).done == 1


def test_a_manual_completion_overrides_completion_and_status_while_to_verify_stays_evidence_based():
    manual = chapter_completion(0.1, assessed(point(0)), manual_complete=True)
    verified = chapter_completion(
        0.1, assessed(point(100, step=3, due=days(30), answered=True), point(0, id="q")), manual_complete=True
    )
    unmarked = chapter_completion(0.1, assessed(point(0)))

    assert manual.manual_complete is True
    assert (manual.completion, manual.status) == (1.0, ProgressStatus.DONE)
    assert manual.to_verify is True
    assert unmarked.completion <= UNVERIFIED_CAP and unmarked.status is not ProgressStatus.DONE
    assert verified.manual_complete is True and verified.status is ProgressStatus.DONE
