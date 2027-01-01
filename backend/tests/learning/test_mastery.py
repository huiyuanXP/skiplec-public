"""Mastery: recency-weighted accuracy, evidence caps and the 6-hour consolidation window."""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import pytest

from app.learning.mastery import (
    RECENCY_WEIGHTS,
    MasteryLevel,
    compute_mastery,
    consolidated_times,
    mastery_level,
)

T0 = datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc)


@dataclass(frozen=True)
class Answer:
    answered_at: datetime
    correct: bool


def spaced(*outcomes: bool, gap: timedelta = timedelta(hours=7)) -> list[Answer]:
    """Answers far enough apart that each one is new long-term evidence."""
    return [Answer(T0 + gap * index, outcome) for index, outcome in enumerate(outcomes)]


def test_recency_weights_follow_the_documented_sequence():
    assert RECENCY_WEIGHTS == (0.5, 0.7, 0.85, 0.95, 1.0)


def test_no_answers_means_zero_mastery():
    assert compute_mastery([]) == 0


def test_one_correct_answer_is_capped_at_fifty_percent():
    assert compute_mastery(spaced(True)) == 50


def test_two_correct_answers_are_capped_at_eighty_percent():
    assert compute_mastery(spaced(True, True)) == 80


def test_three_correct_answers_reach_one_hundred_percent():
    assert compute_mastery(spaced(True, True, True)) == 100


def test_wrong_answers_never_raise_the_score():
    assert compute_mastery(spaced(False)) == 0
    assert compute_mastery(spaced(False, False, False)) == 0


def test_recent_answers_weigh_more_than_old_ones():
    old_miss = compute_mastery(spaced(False, True, True, True))
    recent_miss = compute_mastery(spaced(True, True, True, False))

    assert old_miss > recent_miss


def test_weighted_score_uses_the_recency_weights():
    answers = spaced(False, True, True, True, True)

    # (0.7 + 0.85 + 0.95 + 1.0) / (0.5 + 0.7 + 0.85 + 0.95 + 1.0) = 0.875
    assert compute_mastery(answers) == 88


def test_only_the_last_five_answers_count():
    answers = spaced(False, False, True, True, True, True, True)

    assert compute_mastery(answers) == 100


def test_fewer_than_five_answers_use_the_most_recent_weights():
    # Two answers: weights 0.95 (wrong) and 1.0 (right) -> 1.0 / 1.95, under the 80% cap.
    assert compute_mastery(spaced(False, True)) == 51


def test_answers_inside_six_hours_do_not_add_evidence():
    burst = [Answer(T0 + timedelta(minutes=minute), True) for minute in (0, 10, 20, 30)]

    assert len(consolidated_times(burst)) == 1
    assert compute_mastery(burst) == 50


def test_six_hours_after_the_last_counted_answer_counts_again():
    answers = [
        Answer(T0, True),
        Answer(T0 + timedelta(hours=5, minutes=59), True),
        Answer(T0 + timedelta(hours=6), True),
        Answer(T0 + timedelta(hours=12), True),
    ]

    assert consolidated_times(answers) == [T0, T0 + timedelta(hours=6), T0 + timedelta(hours=12)]
    assert compute_mastery(answers) == 100


def test_window_runs_from_the_last_counted_answer_not_the_last_answer():
    answers = [
        Answer(T0, True),
        Answer(T0 + timedelta(hours=4), True),
        Answer(T0 + timedelta(hours=8), True),
    ]

    # The 4h answer is skipped, so the 8h answer is 8h after the counted one at T0.
    assert consolidated_times(answers) == [T0, T0 + timedelta(hours=8)]


def test_answers_are_ordered_by_time_before_scoring():
    shuffled = list(reversed(spaced(False, True, True, True)))

    assert compute_mastery(shuffled) == compute_mastery(spaced(False, True, True, True))


@pytest.mark.parametrize(
    ("mastery", "expected"),
    [
        (0, MasteryLevel.LOW),
        (59, MasteryLevel.LOW),
        (60, MasteryLevel.PARTIAL),
        (99, MasteryLevel.PARTIAL),
        (100, MasteryLevel.MASTERED),
    ],
)
def test_mastery_level_buckets_the_score(mastery, expected):
    assert mastery_level(mastery) is expected
