"""Review scheduling: per-kind intervals, SM-2 style grades, consolidation window."""

from datetime import datetime, timedelta, timezone

import pytest

from app.learning.models import Grade, KnowledgeKind
from app.learning.scheduling import INTERVAL_DAYS, ReviewState, advance, after_answer, needs_attention

NOW = datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc)


def days(count: int) -> datetime:
    return NOW + timedelta(days=count)


def test_intervals_per_kind():
    assert INTERVAL_DAYS[KnowledgeKind.MEMORY] == (0, 1, 3, 7, 14, 30, 60)
    assert INTERVAL_DAYS[KnowledgeKind.CONCEPT] == (3, 7, 14, 30)
    assert INTERVAL_DAYS[KnowledgeKind.PROCEDURE] == (3, 7, 14)
    assert set(INTERVAL_DAYS) == set(KnowledgeKind)


def test_first_good_review_uses_the_first_interval():
    state = advance(ReviewState(), KnowledgeKind.CONCEPT, Grade.GOOD, NOW)

    assert state == ReviewState(step=0, next_review_at=days(3))


def test_good_reviews_walk_the_intervals_and_stay_on_the_last_one():
    state = ReviewState()
    scheduled = []
    for _ in range(6):
        state = advance(state, KnowledgeKind.CONCEPT, Grade.GOOD, NOW)
        scheduled.append(state.next_review_at)

    assert scheduled == [days(3), days(7), days(14), days(30), days(30), days(30)]


def test_memory_walks_its_longer_ladder():
    state = ReviewState()
    scheduled = []
    for _ in range(8):
        state = advance(state, KnowledgeKind.MEMORY, Grade.GOOD, NOW)
        scheduled.append(state.next_review_at)

    assert scheduled == [days(0), days(1), days(3), days(7), days(14), days(30), days(60), days(60)]


def test_procedure_stops_at_fourteen_days():
    state = ReviewState()
    for _ in range(5):
        state = advance(state, KnowledgeKind.PROCEDURE, Grade.GOOD, NOW)

    assert state.next_review_at == days(14)


def test_easy_skips_one_interval():
    from_start = advance(ReviewState(), KnowledgeKind.CONCEPT, Grade.EASY, NOW)
    from_first = advance(ReviewState(step=0, next_review_at=days(3)), KnowledgeKind.CONCEPT, Grade.EASY, NOW)

    assert from_start == ReviewState(step=1, next_review_at=days(7))
    assert from_first == ReviewState(step=2, next_review_at=days(14))


def test_hard_repeats_the_current_interval():
    repeated = advance(ReviewState(step=1, next_review_at=days(7)), KnowledgeKind.CONCEPT, Grade.HARD, NOW)
    from_start = advance(ReviewState(), KnowledgeKind.CONCEPT, Grade.HARD, NOW)

    assert repeated == ReviewState(step=1, next_review_at=days(7))
    assert from_start == ReviewState(step=0, next_review_at=days(3))


def test_again_restarts_the_ladder():
    state = advance(ReviewState(step=3, next_review_at=days(30)), KnowledgeKind.CONCEPT, Grade.AGAIN, NOW)

    assert state == ReviewState(step=0, next_review_at=days(3))


def test_again_on_memory_is_due_immediately():
    state = advance(ReviewState(step=4), KnowledgeKind.MEMORY, Grade.AGAIN, NOW)

    assert state == ReviewState(step=0, next_review_at=NOW)


def test_repeat_inside_six_hours_leaves_the_schedule_untouched():
    current = ReviewState(step=0, next_review_at=days(3))

    state = after_answer(current, KnowledgeKind.CONCEPT, Grade.GOOD, NOW, NOW - timedelta(hours=5))

    assert state == current


def test_repeat_after_six_hours_advances():
    current = ReviewState(step=0, next_review_at=days(3))

    state = after_answer(current, KnowledgeKind.CONCEPT, Grade.GOOD, NOW, NOW - timedelta(hours=6))

    assert state == ReviewState(step=1, next_review_at=days(7))


def test_first_ever_answer_advances():
    state = after_answer(ReviewState(), KnowledgeKind.CONCEPT, Grade.GOOD, NOW, None)

    assert state == ReviewState(step=0, next_review_at=days(3))


def test_a_miss_inside_six_hours_still_restarts_the_ladder():
    current = ReviewState(step=2, next_review_at=days(14))

    state = after_answer(current, KnowledgeKind.CONCEPT, Grade.AGAIN, NOW, NOW - timedelta(minutes=10))

    assert state == ReviewState(step=0, next_review_at=days(3))


@pytest.mark.parametrize(
    ("mastery", "next_review_at", "expected"),
    [
        (0, None, True),
        (99, days(30), True),
        (100, None, False),
        (100, days(1), False),
        (100, NOW - timedelta(seconds=1), True),
        (100, NOW, True),
    ],
)
def test_needs_attention_while_unmastered_or_due(mastery, next_review_at, expected):
    state = ReviewState(step=0, next_review_at=next_review_at)

    assert needs_attention(mastery, state, NOW) is expected
