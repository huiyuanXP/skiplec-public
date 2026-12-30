"""Review sessions: due cards, idempotent grading, course filter, timezone streaks and stats."""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy import text

from app.core.db import engine
from app.learning.models import Grade, KnowledgeKind, MasterySource
from app.learning.review_stats import summarize_reviews
from app.learning.service import (
    KnowledgeService,
    PointNotFoundError,
    ReviewCard,
    ReviewOutcome,
)
from app.learning.sqlalchemy_store import SqlAlchemyKnowledgeStore
from app.learning.store import (
    CardChangedError,
    DailyLimitReachedError,
    KnowledgeStore,
    PointState,
    ReviewConflictError,
    ReviewNotOwnedError,
)
from app.persistence.knowledge_points import DataApiKnowledgeStore
from tests.learning.conftest import commit_import

START = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)
COURSE = "c0000000-0000-4000-8000-000000000001"


def both_backends(test):
    test.both_backends = True
    return test


def pytest_generate_tests(metafunc):
    """`@both_backends` covers due, grading, limit and day-count SQL; other rules run on SQLAlchemy."""
    if "store" in metafunc.fixturenames:
        backends = ["sqlalchemy", "data_api"] if getattr(metafunc.function, "both_backends", False) else ["sqlalchemy"]
        metafunc.definition.add_marker(pytest.mark.parametrize("store", backends, indirect=True))


class Clock:
    def __init__(self) -> None:
        self.now = START

    def __call__(self) -> datetime:
        return self.now

    def set(self, value: datetime) -> None:
        self.now = value


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def service(store, clock) -> KnowledgeService:
    return KnowledgeService(store, clock)


@pytest.fixture
def user(users) -> str:
    return users[0]


@pytest.fixture
def other_user(users) -> str:
    return users[1]


def hard_delete_point(store, point_id: str) -> None:
    """Delete the point row itself, as the trash purge does after its retention window."""
    if isinstance(store, DataApiKnowledgeStore):
        with store._database.transaction() as transaction:
            transaction.query("DELETE FROM knowledge_points WHERE id = :id", {"id": point_id})
    elif isinstance(store, SqlAlchemyKnowledgeStore):
        with engine.begin() as connection:
            connection.execute(text("DELETE FROM knowledge_points WHERE id = :id"), {"id": point_id})
    else:
        raise AssertionError(f"Unknown store: {type(store).__name__}")


def due_point(store, user: str, term: str, *, course_id: str | None = None, due_at: datetime | None = None) -> str:
    point, _ = store.create_point(
        user,
        term=term,
        term_key=term.casefold(),
        kind=None,
        definition=f"Definition of {term}",
        course_id=course_id,
        tags="",
    )
    store.change_state(
        user,
        point.id,
        lambda _: PointState(
            mastery=0,
            mastery_source=MasterySource.COMPUTED,
            reset_at=None,
            review_step=0,
            next_review_at=due_at or START - timedelta(days=1),
        ),
    )
    return point.id


def grade_card(
    service: KnowledgeService, user: str, card: ReviewCard, grade: Grade = Grade.GOOD, tz_name: str = "UTC"
) -> ReviewOutcome:
    return service.grade_review(user, card.review_id, card.point.id, grade, card.card_version, tz_name)


@both_backends
def test_due_cards_list_only_the_users_due_points_oldest_first_by_course_and_limit(service, store, user, other_user):
    later = due_point(store, user, "Backpropagation", course_id=COURSE, due_at=START - timedelta(hours=1))
    earlier = due_point(store, user, "Softmax", due_at=START - timedelta(days=2))
    future_point = store.create_point(user, term="Future", term_key="future", kind=None, definition="d")[0].id
    store.change_state(
        user,
        future_point,
        lambda _: PointState(0, MasterySource.COMPUTED, None, 0, START + timedelta(days=1)),
    )
    due_point(store, other_user, "Foreign")

    cards = service.due_reviews(user)

    assert [card.point.id for card in cards] == [earlier, later]
    assert len({card.review_id for card in cards}) == 2
    assert [card.point.id for card in service.due_reviews(user, course_id=COURSE)] == [later]
    assert [card.point.id for card in service.due_reviews(user, limit=1)] == [earlier]
    assert service.due_reviews(other_user)[0].point.term == "Foreign"


@both_backends
def test_grading_records_the_review_and_advances_the_schedule(service, store, user):
    point_id = due_point(store, user, "Gradient descent")

    outcome = grade_card(service, user, service.due_reviews(user)[0])

    assert outcome.created is True
    assert outcome.review.grade is Grade.GOOD
    assert outcome.review.point_id == outcome.view.point.id == point_id
    assert (outcome.review.review_step, outcome.review.next_review_at) == (1, START + timedelta(days=7))
    assert (outcome.view.point.review_step, outcome.view.point.next_review_at) == (1, START + timedelta(days=7))


@both_backends
def test_repeating_a_review_id_returns_the_stored_result_without_rescheduling(service, store, user, clock):
    point_id = due_point(store, user, "Gradient descent")
    [card] = service.due_reviews(user)
    first = grade_card(service, user, card)

    clock.now = START + timedelta(minutes=10)
    service.update_point(user, point_id, base_version=card.point.version, term="Renamed")
    repeated = grade_card(service, user, card)

    assert repeated.created is False
    assert repeated.review == first.review
    assert repeated.view.point.next_review_at == first.view.point.next_review_at
    assert service.review_stats(user, "UTC").summary.total_reviews == 1


@both_backends
def test_a_review_id_or_point_that_is_taken_or_foreign_is_rejected(service, store, user, other_user):
    point_id = due_point(store, user, "Gradient descent")
    other_point = due_point(store, user, "Softmax")
    foreign_point = due_point(store, other_user, "Softmax")
    version = {card.point.id: card for card in service.due_reviews(user)}[point_id].card_version
    service.grade_review(user, "review-1", point_id, Grade.GOOD, version, "UTC")

    with pytest.raises(ReviewConflictError, match="review-1"):
        service.grade_review(user, "review-1", point_id, Grade.EASY, version, "UTC")
    with pytest.raises(ReviewConflictError, match="review-1"):
        service.grade_review(user, "review-1", other_point, Grade.GOOD, version, "UTC")
    with pytest.raises(ReviewNotOwnedError):
        service.grade_review(other_user, "review-1", foreign_point, Grade.GOOD, version, "UTC")
    with pytest.raises(PointNotFoundError):
        service.grade_review(other_user, "review-2", point_id, Grade.GOOD, version, "UTC")
    assert service.review_stats(other_user, "UTC").summary.total_reviews == 0


@both_backends
def test_stats_count_reviews_by_the_users_local_day(service, store, user, clock):
    for term in ("Gradient descent", "Softmax", "Loss"):
        due_point(store, user, term)
    first, second, third = service.due_reviews(user)
    clock.set(datetime(2026, 12, 1, 15, 30, tzinfo=UTC))  # 23:30 in Shanghai
    grade_card(service, user, first)
    clock.set(datetime(2026, 12, 1, 16, 30, tzinfo=UTC))  # 00:30 next day in Shanghai
    grade_card(service, user, second)
    clock.set(datetime(2026, 12, 2, 17, 0, tzinfo=UTC))  # 01:00 next day in Shanghai
    grade_card(service, user, third)
    clock.set(datetime(2026, 12, 3, 12, 0, tzinfo=UTC))

    shanghai = service.review_stats(user, "Asia/Shanghai").summary
    utc = service.review_stats(user, "UTC").summary

    counts = {day.day: day.count for day in shanghai.days if day.count}
    assert counts == {date(2026, 12, 1): 1, date(2026, 12, 2): 1, date(2026, 12, 3): 1}
    assert (shanghai.today, shanghai.current_streak, shanghai.longest_streak, shanghai.total_reviews) == (
        date(2026, 12, 3),
        3,
        3,
        3,
    )
    utc_counts = {day.day: day.count for day in utc.days if day.count}
    assert utc_counts == {date(2026, 12, 1): 2, date(2026, 12, 2): 1}
    assert (utc.current_streak, utc.longest_streak) == (2, 2)


def test_stats_window_covers_365_days():
    today = date(2026, 12, 17)

    summary = summarize_reviews({}, today)

    assert len(summary.days) == 365
    assert (summary.days[0].day, summary.days[-1].day) == (date(2025, 12, 18), today)
    assert (summary.current_streak, summary.longest_streak, summary.total_reviews) == (0, 0, 0)


def test_current_streak_survives_a_day_that_has_not_started_and_resets_after_a_gap():
    today = date(2026, 12, 17)
    counts = {today - timedelta(days=offset): 2 for offset in (1, 2, 3)}

    grace = summarize_reviews(counts, today)
    with_today = summarize_reviews({**counts, today: 1}, today)
    broken = summarize_reviews({date(2026, 12, 17): 1, date(2026, 12, 15): 1}, today)

    assert (grace.current_streak, grace.longest_streak) == (3, 3)
    assert (with_today.current_streak, with_today.longest_streak, with_today.total_reviews) == (4, 4, 7)
    assert (broken.current_streak, broken.longest_streak) == (1, 1)


@both_backends
def test_new_cards_follow_the_course_filter(service, store, user):
    commit_import(service, user, COURSE, b"In course,Definition\n")
    store.create_point(user, term="Unfiled", term_key="unfiled", kind=None, definition="Definition")

    filtered = service.due_reviews(user, course_id=COURSE)
    everything = service.due_reviews(user)

    assert [card.point.term for card in filtered] == ["In course"]
    assert filtered[0].is_new is True
    assert {card.point.term for card in everything} == {"In course", "Unfiled"}
    assert all(card.is_new for card in everything)


@both_backends
def test_two_presentations_of_a_new_card_advance_only_once(
    service: KnowledgeService, store: KnowledgeStore, user: str
) -> None:
    commit_import(service, user, COURSE, b"Gradient descent,Steepest descent\n")
    [first] = service.due_reviews(user)
    [second] = service.due_reviews(user)
    assert first.review_id != second.review_id

    result = grade_card(service, user, first)
    with pytest.raises(CardChangedError):
        grade_card(service, user, second)

    assert result.review.review_step == 0
    assert store.get_point(user, first.point.id) == result.view.point
    assert service.review_stats(user, "UTC").summary.total_reviews == 1


def test_grading_requires_the_presented_content(
    service: KnowledgeService, store: KnowledgeStore, user: str
) -> None:
    commit_import(service, user, COURSE, b"Element,Definition\n")
    [card] = service.due_reviews(user)
    point = card.point
    service.update_point(user, point.id, base_version=point.version, definition="New definition")
    [updated] = service.due_reviews(user)
    assert updated.card_version != card.card_version
    with pytest.raises(CardChangedError):
        grade_card(service, user, card)

    assert store.get_point(user, point.id) == updated.point
    assert service.review_stats(user, "UTC").summary.total_reviews == 0
    assert grade_card(service, user, updated).created


def test_day_zero_memory_card_can_be_reviewed_again_at_the_limit(
    service: KnowledgeService, store: KnowledgeStore, user: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("app.learning.service.NEW_CARDS_PER_DAY", 1)
    store.create_point(user, term="Word", term_key="word", kind=KnowledgeKind.MEMORY, definition="Definition")
    [fresh] = service.due_reviews(user)
    assert grade_card(service, user, fresh).review.next_review_at == START

    [due] = service.due_reviews(user)
    assert due.card_version != fresh.card_version
    assert not due.is_new
    review = grade_card(service, user, due).review
    assert not review.was_new
    assert review.next_review_at == START + timedelta(days=1)
    assert store.new_cards_introduced(user, START, START + timedelta(days=1)) == 1


@both_backends
def test_grading_enforces_one_local_daily_limit_across_preloaded_courses(
    service: KnowledgeService, store: KnowledgeStore, user: str, clock: Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("app.learning.service.NEW_CARDS_PER_DAY", 2)
    tz = "Asia/Shanghai"
    other_course = str(uuid.uuid4())
    for course, prefix in ((COURSE, "First"), (other_course, "Second")):
        content = "".join(f"{prefix} {i},Definition\n" for i in range(2)).encode()
        commit_import(service, user, course, content)
    first = service.due_reviews(user, course_id=COURSE, tz_name=tz)
    second = service.due_reviews(user, course_id=other_course, tz_name=tz)
    assert len(first) == len(second) == 2
    clock.set(datetime(2026, 12, 1, 15, 59, 59, tzinfo=UTC))
    reviews = [grade_card(service, user, card, tz_name=tz) for card in first]
    with pytest.raises(DailyLimitReachedError):
        grade_card(service, user, second[0], tz_name=tz)
    assert store.get_point(user, second[0].point.id) == second[0].point
    repeated = grade_card(service, user, first[0], tz_name=tz)
    assert not repeated.created and repeated.review == reviews[0].review
    assert service.review_stats(user, tz).summary.total_reviews == 2

    clock.set(datetime(2026, 12, 1, 16, 0, tzinfo=UTC))
    with pytest.raises(DailyLimitReachedError):
        grade_card(service, user, second[0], tz_name="UTC")
    assert grade_card(service, user, second[0], tz_name=tz).created
    assert len(service.due_reviews(user, tz_name=tz)) == 1
    assert service.review_stats(user, tz).summary.total_reviews == 3


def test_daily_new_card_limit_resets_on_the_next_local_day(service, store, user, clock, monkeypatch):
    monkeypatch.setattr("app.learning.service.NEW_CARDS_PER_DAY", 1)
    first = store.create_point(user, term="First", term_key="first", kind=None, definition="First definition")[0]
    second = store.create_point(user, term="Second", term_key="second", kind=None, definition="Second definition")[0]
    clock.set(datetime(2026, 12, 1, 15, 30, tzinfo=UTC))  # 23:30 in Shanghai

    [card] = service.due_reviews(user, tz_name="Asia/Shanghai")
    remaining = second.id if card.point.id == first.id else first.id
    assert card.is_new is True
    grade_card(service, user, card, tz_name="Asia/Shanghai")

    assert service.due_reviews(user, tz_name="Asia/Shanghai") == []
    clock.set(datetime(2026, 12, 1, 16, 30, tzinfo=UTC))  # 00:30 next day in Shanghai, same UTC day
    next_cards = service.due_reviews(user, tz_name="Asia/Shanghai")
    assert [item.point.id for item in next_cards] == [remaining]
    assert next_cards[0].is_new is True
    assert service.due_reviews(user, tz_name="UTC") == []


@both_backends
def test_deleting_a_point_keeps_review_history_and_stats(service, store, user):
    point_id = due_point(store, user, "Gradient descent")
    grade_card(service, user, service.due_reviews(user)[0])
    before = service.review_stats(user, "UTC").summary

    hard_delete_point(store, point_id)
    after = service.review_stats(user, "UTC").summary

    assert before.total_reviews == 1
    assert after == before


@pytest.mark.parametrize("change", ["term", "definition", "kind", "reset"])
def test_grading_requires_the_presented_content_and_reset_time(
    service: KnowledgeService, store: KnowledgeStore, user: str, change: str
) -> None:
    commit_import(service, user, COURSE, b"Element,Definition\n")
    [card] = service.due_reviews(user)
    point = card.point
    if change == "reset":
        service.reset(user, point.id)
    else:
        service.update_point(
            user, point.id, base_version=point.version,
            term="Radiation" if change == "term" else None,
            definition="New definition" if change == "definition" else None,
            kind=KnowledgeKind.MEMORY if change == "kind" else None,
        )
    [updated] = service.due_reviews(user)
    assert updated.card_version != card.card_version
    with pytest.raises(CardChangedError):
        grade_card(service, user, card)

    assert store.get_point(user, point.id) == updated.point
    assert service.review_stats(user, "UTC").summary.total_reviews == 0
    assert grade_card(service, user, updated).created
