"""Import transaction contract: stale plans abort, receipts persist, failures write nothing."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from threading import Barrier

import pytest

from app.learning.models import (
    AnswerRecord,
    Grade,
    MasterySource,
    QuestionType,
)
from app.learning.store import (
    ImportChangedError,
    ImportCounts,
    ImportReceipt,
    KnowledgeStoreError,
    PointState,
    PointUpsert,
)

NOW = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)
RECEIPT = ImportReceipt(
    import_id="attempt-1",
    request_digest="digest-1",
    result='{"created": 1, "updated": 0}',
    created_at=NOW,
)


def make_point(store, user, term="Alpha", **overrides):
    fields = {"term": term, "term_key": term.casefold(), "kind": None, "definition": "Original"}
    fields.update(overrides)
    point, _ = store.create_point(user, **fields)
    return point


def answer_for(point_id: str, user: str) -> AnswerRecord:
    return AnswerRecord(
        id=str(uuid.uuid4()),
        point_id=point_id,
        clerk_user_id=user,
        question_type=QuestionType.CHOICE,
        stem="What does gradient descent minimize?",
        expected_answer="B",
        user_answer="B",
        correct=True,
        grade=Grade.GOOD,
        error_cause=None,
        task_id="task-1",
        source_sentence="Gradient descent minimizes the loss.",
        source_start=10,
        source_end=47,
        fingerprint="f" * 64,
        answered_at=NOW,
    )


MUTATIONS = ("definition", "new_term")


@pytest.mark.parametrize("mutation", MUTATIONS)
def test_a_holder_changed_after_planning_aborts_the_import(store, users, mutation):
    user, _ = users
    existing = make_point(store, user, definition="Original", tags="tag-a", course_id="course-a")
    rows = [
        PointUpsert(str(uuid.uuid4()), "Alpha", "alpha", "Imported", course_id="course-a", tags="tag-b"),
        PointUpsert(str(uuid.uuid4()), "Beta", "beta", "New"),
    ]
    expected = store.term_holders(user, ["alpha", "beta"])
    assert set(expected) == {"alpha"}

    if mutation == "definition":
        store.update_point(
            user,
            existing.id,
            base_version=store.get_point(user, existing.id).version,
            term=None,
            term_key=None,
            kind=None,
            definition="Edited",
        )
    else:
        make_point(store, user, term="Beta", definition="Elsewhere")

    before = store.term_holders(user, ["alpha", "beta"])
    with pytest.raises(ImportChangedError):
        store.import_points(user, rows, expected=expected, receipt=RECEIPT)

    assert store.term_holders(user, ["alpha", "beta"]) == before
    assert store.import_receipt(user, RECEIPT.import_id) is None


def test_learning_state_changes_keep_the_plan_valid(store, users):
    user, _ = users
    point = make_point(store, user, definition="Original")
    rows = [PointUpsert(str(uuid.uuid4()), "Alpha", "alpha", "Imported", course_id="course-1", tags="tag")]
    expected = store.term_holders(user, ["alpha"])

    answer = answer_for(point.id, user)
    answer_state = PointState(
        mastery=60,
        mastery_source=MasterySource.COMPUTED,
        reset_at=None,
        review_step=1,
        next_review_at=NOW + timedelta(days=3),
    )
    store.record_answer(user, point.id, answer.fingerprint, lambda _point, _history: (answer, answer_state))
    review_state = PointState(
        mastery=60,
        mastery_source=MasterySource.COMPUTED,
        reset_at=None,
        review_step=2,
        next_review_at=NOW + timedelta(days=10),
    )
    store.record_review(
        user,
        point.id,
        str(uuid.uuid4()),
        Grade.GOOD,
        NOW,
        lambda _point: review_state,
    )
    before = store.get_point(user, point.id)

    counts = store.import_points(user, rows, expected=expected)

    assert counts == ImportCounts(created=0, updated=1)
    after = store.get_point(user, point.id)
    assert after.definition == "Imported"
    assert (after.tags, after.course_id) == ("tag", "course-1")
    assert (
        after.mastery,
        after.mastery_source,
        after.reset_at,
        after.review_step,
        after.next_review_at,
    ) == (
        before.mastery,
        before.mastery_source,
        before.reset_at,
        before.review_step,
        before.next_review_at,
    )


def test_a_receipt_round_trips_and_a_repeated_import_id_is_refused(store, users):
    user, _ = users
    first = PointUpsert(str(uuid.uuid4()), "Alpha", "alpha", "First")
    counts = store.import_points(
        user,
        [first],
        expected=store.term_holders(user, [first.term_key]),
        receipt=RECEIPT,
    )

    assert counts == ImportCounts(created=1, updated=0)
    loaded = store.import_receipt(user, RECEIPT.import_id)
    assert loaded == RECEIPT

    repeated = [
        PointUpsert(str(uuid.uuid4()), "Alpha", "alpha", "Second"),
        PointUpsert(str(uuid.uuid4()), "Beta", "beta", "New"),
    ]
    with pytest.raises(ImportChangedError):
        store.import_points(
            user,
            repeated,
            expected=store.term_holders(user, [item.term_key for item in repeated]),
            receipt=RECEIPT,
        )

    [stored] = store.list_points(user)
    assert (stored.term, stored.definition) == ("Alpha", "First")
    assert store.import_receipt(user, RECEIPT.import_id) == loaded


def test_a_new_receipt_drops_expired_receipts_of_the_same_user(store, users):
    user, other = users
    old = ImportReceipt("old", "digest", "result", NOW - timedelta(days=8))
    kept = ImportReceipt("kept", "digest", "result", NOW - timedelta(days=6))
    elsewhere = ImportReceipt("elsewhere", "digest", "result", NOW - timedelta(days=8))
    for owner, item in ((user, old), (user, kept), (other, elsewhere)):
        store.import_points(owner, [], expected={}, receipt=item)
    fresh = ImportReceipt("fresh", "digest", "result", NOW)

    store.import_points(user, [], expected={}, receipt=fresh)

    assert store.import_receipt(user, "old") is None
    assert store.import_receipt(user, "kept") == kept
    assert store.import_receipt(other, "elsewhere") == elsewhere
    assert store.import_receipt(user, "fresh") == fresh


def test_a_failed_row_leaves_points_and_receipt_unwritten(store, users):
    user, _ = users
    existing = make_point(store, user, definition="Original")
    rows = [
        PointUpsert(str(uuid.uuid4()), "Alpha", "alpha", "Imported"),
        PointUpsert(str(uuid.uuid4()), "Broken", "broken", "Bad", tags="x" * 513),
    ]
    expected = store.term_holders(user, ["alpha", "broken"])

    with pytest.raises(KnowledgeStoreError):
        store.import_points(user, rows, expected=expected, receipt=RECEIPT)

    assert store.get_point(user, existing.id).definition == "Original"
    assert store.term_holders(user, ["broken"]) == {}
    assert store.import_receipt(user, RECEIPT.import_id) is None


def test_concurrent_imports_of_one_new_term_let_exactly_one_win(store, users):
    user, _ = users
    rows = [
        PointUpsert(str(uuid.uuid4()), "Race", "race", "First"),
        PointUpsert(str(uuid.uuid4()), "Race", "race", "Second"),
    ]
    receipts = [
        ImportReceipt("import-a", "digest-a", '{"created": 1}', NOW),
        ImportReceipt("import-b", "digest-b", '{"created": 1}', NOW),
    ]
    expected = store.term_holders(user, ["race"])
    assert expected == {}
    ready = Barrier(2, timeout=20)

    def import_one(index: int) -> bool:
        ready.wait()
        try:
            store.import_points(user, [rows[index]], expected=expected, receipt=receipts[index])
            return True
        except ImportChangedError:
            return False

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(import_one, (0, 1)))

    assert sorted(results) == [False, True]
    winner = results.index(True)
    [stored] = store.list_points(user)
    assert (stored.term, stored.definition) == ("Race", rows[winner].definition)
    stored_receipts = [store.import_receipt(user, item.import_id) for item in receipts]
    assert [item is not None for item in stored_receipts] == [winner == 0, winner == 1]
