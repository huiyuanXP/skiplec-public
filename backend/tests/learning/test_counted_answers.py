"""The counted-answer definition and its bulk reads on both persistence backends."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest

from app.learning.models import AnswerRecord, Grade, MasterySource, QuestionType
from app.learning.sqlalchemy_store import SqlAlchemyKnowledgeStore
from app.learning.store import PointState
from app.persistence.knowledge_points import _COUNTED_ANSWER_BATCH, DataApiKnowledgeStore

NOW = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)


def make_point(store, user: str, term: str):
    point, _ = store.create_point(user, term=term, term_key=term.lower(), kind=None, definition=None)
    return point


def make_answer(
    point_id: str,
    user: str,
    *,
    answered_at: datetime = NOW,
    correct: bool = True,
) -> AnswerRecord:
    return AnswerRecord(
        id=str(uuid.uuid4()),
        point_id=point_id,
        clerk_user_id=user,
        question_type=QuestionType.CHOICE,
        stem="What does gradient descent minimize?",
        expected_answer="B",
        user_answer="B" if correct else "C",
        correct=correct,
        grade=Grade.GOOD if correct else Grade.AGAIN,
        error_cause=None,
        task_id="task-1",
        source_sentence="Gradient descent minimizes the loss.",
        source_start=10,
        source_end=47,
        fingerprint=uuid.uuid4().hex * 2,
        answered_at=answered_at,
    )


def state_keeping_reset(point) -> PointState:
    return PointState(
        mastery=point.mastery,
        mastery_source=point.mastery_source,
        reset_at=point.reset_at,
        review_step=point.review_step,
        next_review_at=point.next_review_at,
    )


def record(store, user: str, answer: AnswerRecord):
    return store.record_answer(
        user,
        answer.point_id,
        answer.fingerprint,
        lambda point, history: (answer, state_keeping_reset(point)),
    )


def void(store, user: str, point_id: str, answer_id: str, when: datetime):
    return store.void_answer(
        user,
        point_id,
        answer_id,
        when,
        lambda point, history: state_keeping_reset(point),
    )


def test_points_with_no_answers_or_only_self_reviews_have_no_counted_answer(store, users):
    user = users[0]
    unanswered = make_point(store, user, "Unanswered")
    reviewed = make_point(store, user, "Reviewed")
    store.record_review(
        user,
        reviewed.id,
        str(uuid.uuid4()),
        Grade.GOOD,
        NOW,
        lambda point: PointState(
            mastery=0,
            mastery_source=MasterySource.COMPUTED,
            reset_at=None,
            review_step=0,
            next_review_at=NOW + timedelta(days=1),
        ),
    )

    ids = [unanswered.id, reviewed.id]

    assert store.answered_points(user, ids) == set()
    assert store.counted_answers(user, ids, 5) == {}
    assert store.answered_points(user, []) == set()
    assert store.counted_answers(user, [], 5) == {}


def test_voiding_removes_a_point_from_counted_and_a_new_answer_brings_it_back(store, users):
    user = users[0]
    point = make_point(store, user, "Gradient descent")
    first = make_answer(point.id, user)
    record(store, user, first)
    assert store.answered_points(user, [point.id]) == {point.id}

    void(store, user, point.id, first.id, NOW + timedelta(hours=1))
    assert store.answered_points(user, [point.id]) == set()
    assert store.counted_answers(user, [point.id], 5) == {}

    second = make_answer(point.id, user, answered_at=NOW + timedelta(hours=2))
    record(store, user, second)
    assert store.answered_points(user, [point.id]) == {point.id}
    assert [answer.id for answer in store.counted_answers(user, [point.id], 5)[point.id]] == [second.id]


def test_only_answers_after_the_point_reset_count(store, users):
    user = users[0]
    point = make_point(store, user, "Gradient descent")
    before = make_answer(point.id, user, answered_at=NOW)
    record(store, user, before)
    store.change_state(
        user,
        point.id,
        lambda current: PointState(
            mastery=0,
            mastery_source=MasterySource.COMPUTED,
            reset_at=NOW + timedelta(hours=1),
            review_step=-1,
            next_review_at=None,
        ),
    )
    assert store.answered_points(user, [point.id]) == set()
    assert store.counted_answers(user, [point.id], 5) == {}

    after = make_answer(point.id, user, answered_at=NOW + timedelta(hours=2))
    record(store, user, after)

    assert store.answered_points(user, [point.id]) == {point.id}
    assert [answer.id for answer in store.counted_answers(user, [point.id], 5)[point.id]] == [after.id]


def test_counted_answers_skips_voided_rows_before_limiting_and_returns_oldest_first(store, users):
    user = users[0]
    point = make_point(store, user, "Gradient descent")
    answers = [make_answer(point.id, user, answered_at=NOW + timedelta(days=day)) for day in range(4)]
    for answer in answers:
        record(store, user, answer)
    for answer in answers[2:]:
        void(store, user, point.id, answer.id, NOW + timedelta(days=5))

    assert store.answered_points(user, [point.id]) == {point.id}
    counted = store.counted_answers(user, [point.id], 2)

    assert [answer.id for answer in counted[point.id]] == [answers[0].id, answers[1].id]


def test_each_point_is_limited_separately_and_foreign_points_are_invisible(store, users):
    user, other = users
    first = make_point(store, user, "First")
    second = make_point(store, user, "Second")
    foreign = make_point(store, other, "Foreign")
    first_answers = [make_answer(first.id, user, answered_at=NOW + timedelta(days=day)) for day in range(3)]
    for answer in first_answers:
        record(store, user, answer)
    second_answer = make_answer(second.id, user)
    record(store, user, second_answer)
    record(store, other, make_answer(foreign.id, other))

    counted = store.counted_answers(user, [first.id, second.id, foreign.id], 2)

    assert set(counted) == {first.id, second.id}
    assert [answer.id for answer in counted[first.id]] == [first_answers[1].id, first_answers[2].id]
    assert [answer.id for answer in counted[second.id]] == [second_answer.id]
    assert store.answered_points(user, [first.id, second.id, foreign.id]) == {first.id, second.id}
    assert store.answered_points(user, [foreign.id]) == set()
    assert store.counted_answers(user, [foreign.id], 5) == {}


def test_empty_point_ids_return_empty_without_touching_the_database():
    def refuse(*args, **kwargs):
        raise AssertionError("database opened")

    class RefusingDatabase:
        def transaction(self) -> None:
            raise AssertionError("database opened")

    stores = [
        SqlAlchemyKnowledgeStore(refuse),
        DataApiKnowledgeStore(RefusingDatabase()),  # type: ignore[arg-type]
    ]
    for store in stores:
        assert store.answered_points("user", []) == set()
        assert store.counted_answers("user", [], 5) == {}


# SQLAlchemy reads in one query; the Data API splits the ids into batches.
@pytest.mark.parametrize("store", ["data_api"], indirect=True)
def test_counted_answers_are_complete_across_batches(store, users):
    user = users[0]
    points = [make_point(store, user, f"Point {index}") for index in range(_COUNTED_ANSWER_BATCH + 2)]
    answers = {}
    for index, point in enumerate(points):
        answer = make_answer(point.id, user, answered_at=NOW + timedelta(minutes=index))
        record(store, user, answer)
        answers[point.id] = answer

    ids = [point.id for point in points]

    assert store.answered_points(user, ids) == set(ids)
    counted = store.counted_answers(user, ids, 1)
    assert set(counted) == set(ids)
    assert all([answer.id for answer in counted[point.id]] == [answers[point.id].id] for point in points)
