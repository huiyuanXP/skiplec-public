"""The answer log contract runs on ORM tables and Data API migrations."""

from __future__ import annotations

from dataclasses import replace
from datetime import timedelta

import pytest

from app.learning.answer_log import AnswerLog
from app.learning.knowledge_backend import get_answer_log
from app.persistence.knowledge_points import DataApiKnowledgeStore
from tests.learning.test_store_contract import NOW, STATE, make_answer, make_point, record


@pytest.fixture
def answer_log(store):
    if isinstance(store, DataApiKnowledgeStore):
        return AnswerLog(store._database.transaction)
    return get_answer_log()


def add_answer(store, user, point, *, correct: bool, answered_at, state=None, **overrides):
    answer = make_answer(point.id, user, correct=correct, answered_at=answered_at, **overrides)
    record(store, user, answer, state=state)
    return answer


def search(log, user, **overrides):
    fields = {"point_id": None, "wrong_only": True, "limit": 20, "offset": 0}
    fields.update(overrides)
    return log.search(user, **fields)


def test_search_returns_wrong_answers_newest_first_with_their_term(store, answer_log, users):
    user, _ = users
    point, _ = make_point(store, user, term="Gradient descent")
    other_point, _ = make_point(store, user, term="Momentum")
    correct_answer = add_answer(store, user, point, correct=True, answered_at=NOW + timedelta(hours=2))
    wrong_answer = add_answer(store, user, point, correct=False, answered_at=NOW + timedelta(hours=3))
    earlier_wrong = add_answer(
        store, user, other_point, correct=False, answered_at=NOW + timedelta(hours=1)
    )

    wrong_items, wrong_total = search(answer_log, user)

    assert wrong_total == 2
    assert [item.record.id for item in wrong_items] == [wrong_answer.id, earlier_wrong.id]
    assert [item.term for item in wrong_items] == ["Gradient descent", "Momentum"]
    assert all(item.counts_toward_mastery for item in wrong_items)
    assert wrong_items[0].record == wrong_answer

    all_items, all_total = search(answer_log, user, wrong_only=False)

    assert all_total == 3
    assert [item.record.id for item in all_items] == [wrong_answer.id, correct_answer.id, earlier_wrong.id]
    assert [item.record.correct for item in all_items] == [False, True, False]


def test_voided_answers_stay_in_the_log_without_counting(store, answer_log, users):
    user, _ = users
    point, _ = make_point(store, user, term="Entropy")
    wrong_answer = add_answer(store, user, point, correct=False, answered_at=NOW)
    correct_answer = add_answer(store, user, point, correct=True, answered_at=NOW + timedelta(minutes=5))
    for answer in (wrong_answer, correct_answer):
        store.void_answer(user, point.id, answer.id, NOW + timedelta(hours=1), lambda _point, _history: STATE)

    wrong_items, wrong_total = search(answer_log, user)

    assert wrong_total == 1
    assert [item.record.id for item in wrong_items] == [wrong_answer.id]
    assert wrong_items[0].record.voided_at is not None
    assert wrong_items[0].counts_toward_mastery is False

    all_items, all_total = search(answer_log, user, wrong_only=False)

    assert all_total == 2
    assert {item.record.id for item in all_items} == {wrong_answer.id, correct_answer.id}
    assert all(item.counts_toward_mastery is False for item in all_items)


def test_answers_before_the_point_reset_do_not_count(store, answer_log, users):
    user, _ = users
    point, _ = make_point(store, user, term="Latency")
    reset_at = NOW + timedelta(hours=1)
    reset_state = replace(STATE, reset_at=reset_at)
    before = add_answer(store, user, point, correct=False, answered_at=NOW, state=reset_state)
    after = add_answer(
        store, user, point, correct=False, answered_at=NOW + timedelta(hours=2), state=reset_state
    )

    items, total = search(answer_log, user)

    assert total == 2
    assert [(item.record.id, item.counts_toward_mastery) for item in items] == [
        (after.id, True),
        (before.id, False),
    ]


def test_point_filter_and_paging_return_each_answer_once(store, answer_log, users):
    user, _ = users
    first, _ = make_point(store, user, term="Cache")
    second, _ = make_point(store, user, term="Queue")
    answers = [
        add_answer(store, user, first, correct=False, answered_at=NOW + timedelta(minutes=2)),
        add_answer(store, user, second, correct=False, answered_at=NOW + timedelta(minutes=2)),
        add_answer(store, user, first, correct=False, answered_at=NOW + timedelta(minutes=1)),
        add_answer(store, user, second, correct=False, answered_at=NOW + timedelta(minutes=4)),
        add_answer(store, user, first, correct=False, answered_at=NOW + timedelta(minutes=3)),
    ]

    filtered, filtered_total = search(answer_log, user, point_id=first.id)

    assert filtered_total == 3
    assert {item.record.point_id for item in filtered} == {first.id}
    assert [item.record.id for item in filtered] == [
        answer.id
        for answer in sorted(answers, key=lambda item: (item.answered_at, item.id), reverse=True)
        if answer.point_id == first.id
    ]

    pages = [search(answer_log, user, limit=2, offset=offset) for offset in (0, 2, 4)]
    paged_ids = [item.record.id for items, _ in pages for item in items]
    expected = [
        answer.id for answer in sorted(answers, key=lambda item: (item.answered_at, item.id), reverse=True)
    ]

    assert all(total == 5 for _, total in pages)
    assert paged_ids == expected
    assert len(set(paged_ids)) == len(answers)


def test_trashed_points_and_other_users_answers_are_left_out(store, answer_log, users):
    user, other = users
    live, _ = make_point(store, user, term="Live")
    trashed, _ = make_point(store, user, term="Trashed")
    foreign, _ = make_point(store, other, term="Foreign")
    live_answer = add_answer(store, user, live, correct=False, answered_at=NOW)
    add_answer(store, user, trashed, correct=False, answered_at=NOW + timedelta(minutes=1))
    foreign_answer = add_answer(store, other, foreign, correct=False, answered_at=NOW + timedelta(minutes=2))
    assert store.delete_point(user, trashed.id) is True

    items, total = search(answer_log, user)

    assert total == 1
    assert [item.record.id for item in items] == [live_answer.id]

    other_items, other_total = search(answer_log, other)

    assert other_total == 1
    assert [item.record.id for item in other_items] == [foreign_answer.id]


def test_search_rejects_pages_above_the_limit(store, answer_log, users):
    user, _ = users
    with pytest.raises(ValueError):
        search(answer_log, user, limit=21)
    with pytest.raises(ValueError):
        search(answer_log, user, limit=0)
    with pytest.raises(ValueError):
        search(answer_log, user, offset=-1)
