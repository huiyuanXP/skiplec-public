"""Contract every KnowledgeStore backend (SQLAlchemy, Data API) must satisfy."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from threading import Barrier

import pytest

from app.kernel.artifacts import OpContext
from app.learning.models import (
    AnswerRecord,
    ErrorCause,
    Grade,
    KnowledgeKind,
    MasterySource,
    QuestionType,
)
from app.learning.relations import RelationChange
from app.learning.service import KnowledgeService, ReviewCard
from app.learning.store import (
    POINT_READ_BATCH,
    AnswerNotFoundError,
    DailyLimitReachedError,
    KnowledgeStore,
    KnowledgeStoreError,
    PointQuery,
    PointState,
    PointUpsert,
    TermTakenError,
)

NOW = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)


def make_point(store, user, term="Gradient descent", **overrides):
    fields = {"term": term, "term_key": term.lower(), "kind": None, "definition": None}
    fields.update(overrides)
    return store.create_point(user, **fields)


def restore_point(store, user, term, definition=""):
    """Bring a trashed point back, as an import that updates existing terms does."""
    row = PointUpsert(str(uuid.uuid4()), term, term.lower(), definition)
    store.import_points(user, [row], expected=store.term_holders(user, [row.term_key]))


def make_answer(point_id, user, **overrides) -> AnswerRecord:
    fields = {
        "id": str(uuid.uuid4()),
        "point_id": point_id,
        "clerk_user_id": user,
        "question_type": QuestionType.CHOICE,
        "stem": "What does gradient descent minimize?",
        "expected_answer": "B",
        "user_answer": "B",
        "correct": True,
        "grade": Grade.GOOD,
        "error_cause": None,
        "task_id": "task-1",
        "source_sentence": "Gradient descent minimizes the loss.",
        "source_start": 10,
        "source_end": 47,
        "fingerprint": "f" * 64,
        "answered_at": NOW,
    }
    fields.update(overrides)
    return AnswerRecord(**fields)


def record(store, user, answer, state=None, **options):
    """Record `answer` through the store's locked decision callback."""
    return store.record_answer(
        user,
        answer.point_id,
        answer.fingerprint,
        lambda point, history: (answer, state or STATE),
        **options,
    )


def answers_of(store, user, point_id):
    return store.list_answers(user, point_id, limit=1000).answers


STATE = PointState(
    mastery=50,
    mastery_source=MasterySource.COMPUTED,
    reset_at=None,
    review_step=0,
    next_review_at=NOW + timedelta(days=3),
)


def test_concurrent_reviews_in_two_courses_share_the_last_new_card_slot(
    store: KnowledgeStore, users: tuple[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("app.learning.service.NEW_CARDS_PER_DAY", 1)
    user, other = users
    service = KnowledgeService(store, lambda: NOW)
    cards = []
    for term in ("First", "Second"):
        course_id = str(uuid.uuid4())
        make_point(store, user, term, course_id=course_id)
        [card] = service.due_reviews(user, course_id=course_id)
        cards.append(card)
    ready = Barrier(2, timeout=20)

    def submit(card: ReviewCard) -> bool:
        ready.wait()
        try:
            return service.grade_review(user, card.review_id, card.point.id, Grade.GOOD, card.card_version, "UTC").created
        except DailyLimitReachedError:
            return False

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(submit, cards))

    assert sorted(results) == [False, True]
    assert store.new_cards_introduced(user, NOW, NOW + timedelta(days=1)) == 1
    assert service.review_stats(user, "UTC").summary.total_reviews == 1
    loser = cards[results.index(False)].point
    assert store.get_point(user, loser.id) == loser
    make_point(store, other, "Independent")
    [separate] = service.due_reviews(other)
    assert service.grade_review(
        other, separate.review_id, separate.point.id, Grade.GOOD, separate.card_version, "UTC"
    ).created


def test_create_adds_a_point_with_defaults(store, users):
    user, _ = users

    point, created = make_point(store, user)

    assert created is True
    assert point.term == "Gradient descent"
    assert point.term_key == "gradient descent"
    assert point.kind is KnowledgeKind.CONCEPT
    assert point.definition == ""
    assert (point.mastery, point.mastery_source) == (0, MasterySource.COMPUTED)
    assert (point.review_step, point.next_review_at, point.reset_at) == (-1, None, None)
    assert point.created_at.tzinfo is not None
    assert uuid.UUID(point.id)


def test_create_preserves_the_source_note(store, users):
    user, _ = users
    task_id = str(uuid.uuid4())

    point, _ = make_point(store, user, source_task_id=task_id)

    assert point.source_task_id == task_id
    assert store.get_point(user, point.id).source_task_id == task_id


def test_create_of_a_held_term_leaves_the_holder_unchanged(store, users):
    user, _ = users
    first, _ = make_point(store, user, kind=KnowledgeKind.MEMORY, definition="A first-order method.")

    with pytest.raises(TermTakenError) as refused:
        make_point(store, user, term="GRADIENT  descent", term_key="gradient descent", definition="Other")

    assert (refused.value.holder, refused.value.trashed) == (first, False)
    assert store.list_points(user) == [first]


def test_point_writer_tracks_the_creation_and_the_latest_edit(store, users):
    user, _ = users
    writer = OpContext("run", str(uuid.uuid4()), str(uuid.uuid4()))
    point, created = make_point(store, user, writer=writer)
    assert created and point.writer == writer
    assert store.get_point(user, point.id).writer == writer

    def edit(current, definition, **options):
        fields = dict(term=None, term_key=None, kind=None, definition=definition)
        return store.update_point(user, current.id, base_version=current.version, **fields, **options).point

    editor = OpContext("user", user)
    changed = edit(point, "Changed", writer=editor)
    assert changed.writer == editor
    assert store.get_point(user, point.id).writer == editor
    edit(changed, "Edited")
    assert store.get_point(user, point.id).writer is None


def test_batch_writer_applies_to_new_and_existing_points(store, users):
    user, _ = users
    make_point(store, user, term="Alpha", writer=OpContext("user", user))
    rows = [
        PointUpsert(str(uuid.uuid4()), "Alpha", "alpha", "First"),
        PointUpsert(str(uuid.uuid4()), "Beta", "beta", "Second"),
    ]
    writer = OpContext("run", str(uuid.uuid4()), str(uuid.uuid4()))

    counts = store.import_points(
        user, rows, expected=store.term_holders(user, [item.term_key for item in rows]), writer=writer
    )

    assert (counts.created, counts.updated) == (1, 1)
    assert [point.writer for point in store.list_points(user)] == [writer, writer]
    store.import_points(user, rows, expected=store.term_holders(user, [item.term_key for item in rows]))
    assert [point.writer for point in store.list_points(user)] == [None, None]


def test_same_term_can_exist_for_two_users(store, users):
    first_user, second_user = users

    first, _ = make_point(store, first_user)
    second, created = make_point(store, second_user)

    assert created is True
    assert first.id != second.id


def test_list_points_is_scoped_to_the_user_and_ordered_by_term(store, users):
    first_user, second_user = users
    make_point(store, first_user, term="Softmax")
    make_point(store, first_user, term="Backpropagation")
    make_point(store, second_user, term="Other user's term")

    assert [point.term for point in store.list_points(first_user)] == ["Backpropagation", "Softmax"]


def test_get_point_of_another_user_is_missing(store, users):
    first_user, second_user = users
    point, _ = make_point(store, first_user)

    assert store.get_point(first_user, point.id).id == point.id
    assert store.get_point(second_user, point.id) is None
    assert store.get_point(first_user, str(uuid.uuid4())) is None


def test_get_points_returns_owned_points_in_input_order(store, users):
    user, other = users
    first, _ = make_point(store, user, term="First")
    second, _ = make_point(store, user, term="Second")
    foreign, _ = make_point(store, other, term="Foreign")
    missing = str(uuid.uuid4())

    points = store.get_points(user, [second.id, missing, foreign.id, first.id, second.id])

    assert [point.id for point in points] == [second.id, first.id]
    assert store.get_points(user, []) == []


def test_get_points_separates_live_and_trashed_points(store, users):
    user, _ = users
    live, _ = make_point(store, user, term="Live")
    trashed, _ = make_point(store, user, term="Trashed")
    store.delete_points(user, [trashed.id])

    assert [point.id for point in store.get_points(user, [trashed.id, live.id])] == [live.id]
    assert [point.id for point in store.get_points(user, [trashed.id, live.id], trashed=True)] == [trashed.id]
    assert store.get_points(user, [live.id], trashed=True) == []


def test_get_points_reads_across_batches_in_input_order(store, users):
    user, _ = users
    rows = [
        PointUpsert(str(uuid.uuid4()), f"Term {index:02d}", f"term {index:02d}", "")
        for index in range(POINT_READ_BATCH + 5)
    ]
    store.import_points(user, rows, expected={})
    ids = [row.id for row in rows][::-1]

    points = store.get_points(user, ids)

    assert [point.id for point in points] == ids


def test_delete_point_hides_it_and_its_answers(store, users):
    user, _ = users
    point, _ = make_point(store, user)
    record(store, user, make_answer(point.id, user))

    assert store.delete_point(user, point.id) is True

    assert store.get_point(user, point.id) is None
    assert answers_of(store, user, point.id) == []
    assert store.delete_point(user, point.id) is False


def test_merge_adopts_the_source_explanation_key_only_when_requested(store, users):
    user, _ = users
    target, _ = make_point(store, user, term="Target")
    source, _ = make_point(store, user, term="Source")

    merged = store.merge_points(
        user, target.id, source.id, lambda _locked: RelationChange(), adopt_explanation=True
    )
    assert merged is not None and merged.change_id is not None
    point = merged.point
    assert point.explanation_key == source.explanation_key
    assert point.version == target.version
    assert store.explanation_key(user, target.id) == source.explanation_key
    store.delete_point(user, target.id)
    assert store.explanation_key(user, target.id) == source.explanation_key

    restore_point(store, user, target.term)
    assert store.get_point(user, target.id).explanation_key == source.explanation_key

    other_target, _ = make_point(store, user, term="Other target")
    other_source, _ = make_point(store, user, term="Other source")
    kept = store.merge_points(
        user, other_target.id, other_source.id, lambda _locked: RelationChange()
    )
    assert kept is not None and kept.point.explanation_key == other_target.explanation_key
    assert store.explanation_key(user, other_target.id) == other_target.explanation_key


def test_explanation_keys_include_trash_and_only_owned_points(store, users):
    user, other = users
    live, _ = make_point(store, user, term="Live")
    trashed, _ = make_point(store, user, term="Deleted")
    make_point(store, other, term="Foreign")
    assert store.delete_point(user, trashed.id)
    assert store.list_explanation_keys(user) == {live.id: live.explanation_key, trashed.id: trashed.explanation_key}


def test_explanation_key_of_an_unknown_or_foreign_point_is_none(store, users):
    user, other = users
    point, _ = make_point(store, other)

    assert store.explanation_key(user, point.id) is None
    assert store.explanation_key(user, str(uuid.uuid4())) is None


def test_delete_point_of_another_user_changes_nothing(store, users):
    first_user, second_user = users
    point, _ = make_point(store, first_user)

    assert store.delete_point(second_user, point.id) is False
    assert store.get_point(first_user, point.id) is not None


def test_record_answer_stores_the_evidence_and_updates_the_state(store, users):
    user, _ = users
    point, _ = make_point(store, user)
    answer = make_answer(
        point.id,
        user,
        question_type=QuestionType.NUMERIC,
        correct=False,
        grade=Grade.AGAIN,
        error_cause=ErrorCause.APPLICATION_ERROR,
        user_answer="9.8",
    )

    updated = record(store, user, answer)

    assert updated is not None
    assert (updated.mastery, updated.review_step) == (50, 0)
    assert updated.next_review_at == STATE.next_review_at
    assert store.get_point(user, point.id) == updated
    assert answers_of(store, user, point.id) == [answer]


def test_answer_lookup_preserves_its_writer_and_requires_an_owned_live_point(store, users):
    user, other = users
    editor = OpContext("user", user)
    point, _ = make_point(store, user, writer=editor)
    writer = OpContext("run", str(uuid.uuid4()), str(uuid.uuid4()))
    answer = make_answer(point.id, user, writer=writer)

    assert store.get_answer(user, answer.id) is None
    record(store, user, answer)
    assert store.get_answer(user, answer.id) == answer
    assert answers_of(store, user, point.id) == [answer]
    assert store.get_point(user, point.id).writer == editor
    assert store.get_answer(other, answer.id) is None
    store.delete_point(user, point.id)
    assert store.get_answer(user, answer.id) is None


def test_answers_without_optional_source_fields_round_trip(store, users):
    user, _ = users
    point, _ = make_point(store, user)
    answer = make_answer(point.id, user, task_id=None, source_sentence=None, source_start=None, source_end=None)

    record(store, user, answer)

    assert answers_of(store, user, point.id) == [answer]


def test_record_answer_for_another_users_point_is_rejected_without_side_effects(store, users):
    first_user, second_user = users
    point, _ = make_point(store, first_user)

    result = record(store, second_user, make_answer(point.id, second_user))

    assert result is None
    assert answers_of(store, first_user, point.id) == []
    assert store.get_point(first_user, point.id).mastery == 0


def test_list_answers_of_another_users_point_is_empty(store, users):
    first_user, second_user = users
    point, _ = make_point(store, first_user)
    record(store, first_user, make_answer(point.id, first_user))

    assert answers_of(store, second_user, point.id) == []


def test_change_state_overwrites_the_state(store, users):
    user, _ = users
    point, _ = make_point(store, user)
    state = PointState(
        mastery=100,
        mastery_source=MasterySource.MANUAL,
        reset_at=NOW,
        review_step=1,
        next_review_at=NOW + timedelta(days=7),
    )

    def decide(current):
        assert current == point
        return state

    saved = store.change_state(user, point.id, decide)

    assert saved is not None
    assert (saved.mastery, saved.mastery_source) == (100, MasterySource.MANUAL)
    assert (saved.reset_at, saved.review_step, saved.next_review_at) == (NOW, 1, NOW + timedelta(days=7))


def test_change_state_for_another_users_point_is_missing(store, users):
    first_user, second_user = users
    point, _ = make_point(store, first_user)

    assert store.change_state(second_user, point.id, lambda _: pytest.fail("Unexpected decision")) is None
    assert store.get_point(first_user, point.id).mastery == 0


def test_change_state_propagates_the_decision_error_and_preserves_the_point(store, users):
    user, _ = users
    point, _ = make_point(store, user)
    error = ValueError("Rejected")

    def reject(current):
        raise error

    with pytest.raises(ValueError) as caught:
        store.change_state(user, point.id, reject)

    assert caught.value is error
    assert store.get_point(user, point.id) == point


def test_an_exception_from_decide_propagates_unchanged_and_stores_nothing(store, users):
    user, _ = users
    point, _ = make_point(store, user)

    class Rejected(Exception):
        pass

    def decide(current, history):
        raise Rejected("no")

    with pytest.raises(Rejected):
        store.record_answer(user, point.id, "f" * 64, decide)

    assert answers_of(store, user, point.id) == []
    assert store.get_point(user, point.id).mastery == 0


def test_decide_is_not_called_for_a_missing_or_foreign_point(store, users):
    first_user, second_user = users
    point, _ = make_point(store, first_user)
    calls = []

    def decide(current, history):
        calls.append(current)
        return make_answer(point.id, second_user), STATE

    assert store.record_answer(second_user, point.id, "f" * 64, decide) is None
    assert store.record_answer(first_user, str(uuid.uuid4()), "f" * 64, decide) is None
    assert calls == []


def history_seen_by_decide(store, user, point_id, fingerprint="f" * 64, **options):
    """The AnswerHistory `decide` receives; the probe answer it returns is one more recorded answer."""
    seen = {}

    def decide(current, history):
        seen["history"] = history
        return make_answer(point_id, user, answered_at=NOW + timedelta(days=30), fingerprint="p" * 64), STATE

    store.record_answer(user, point_id, fingerprint, decide, **options)
    return seen["history"]


def test_history_is_bounded_to_the_most_recent_answers_oldest_first(store, users):
    user, _ = users
    point, _ = make_point(store, user)
    for day in range(6):
        record(store, user, make_answer(point.id, user, answered_at=NOW + timedelta(days=day), correct=day != 3))

    history = history_seen_by_decide(store, user, point.id, history_limit=4)

    assert [(item.answered_at, item.correct) for item in history.summaries] == [
        (NOW + timedelta(days=2), True),
        (NOW + timedelta(days=3), False),
        (NOW + timedelta(days=4), True),
        (NOW + timedelta(days=5), True),
    ]


def test_history_holds_only_answers_after_the_reset(store, users):
    user, _ = users
    point, _ = make_point(store, user)
    for day in range(3):
        record(store, user, make_answer(point.id, user, answered_at=NOW + timedelta(days=day)))
    reset = PointState(0, MasterySource.COMPUTED, NOW + timedelta(days=1), -1, None)
    store.change_state(user, point.id, lambda _: reset)

    history = history_seen_by_decide(store, user, point.id)

    assert [item.answered_at for item in history.summaries] == [NOW + timedelta(days=2)]


def test_history_flags_a_correct_answer_with_the_same_fingerprint(store, users):
    user, _ = users
    point, _ = make_point(store, user)
    record(store, user, make_answer(point.id, user, fingerprint="a" * 64))
    record(store, user, make_answer(point.id, user, fingerprint="b" * 64, correct=False, grade=Grade.AGAIN))

    assert history_seen_by_decide(store, user, point.id, "a" * 64).restated is True
    assert history_seen_by_decide(store, user, point.id, "b" * 64).restated is False
    assert history_seen_by_decide(store, user, point.id, "c" * 64).restated is False


def test_restatement_check_ignores_answers_before_the_reset_and_other_users(store, users):
    first_user, second_user = users
    point, _ = make_point(store, first_user)
    other, _ = make_point(store, second_user)
    record(store, first_user, make_answer(point.id, first_user, fingerprint="a" * 64))
    record(store, second_user, make_answer(other.id, second_user, fingerprint="z" * 64))
    store.change_state(
        first_user, point.id, lambda _: PointState(0, MasterySource.COMPUTED, NOW + timedelta(hours=1), -1, None)
    )

    assert history_seen_by_decide(store, first_user, point.id, "a" * 64).restated is False
    assert history_seen_by_decide(store, first_user, point.id, "z" * 64).restated is False


def test_list_answers_returns_the_newest_page_and_says_when_older_ones_exist(store, users):
    user, _ = users
    point, _ = make_point(store, user)
    answers = [make_answer(point.id, user, answered_at=NOW + timedelta(days=day)) for day in range(5)]
    for answer in answers:
        record(store, user, answer)

    page = store.list_answers(user, point.id, limit=3)

    assert [answer.id for answer in page.answers] == [answer.id for answer in answers[2:]]
    assert page.truncated is True
    whole = store.list_answers(user, point.id, limit=5)
    assert (len(whole.answers), whole.truncated) == (5, False)


def test_list_match_points_is_lean_scoped_and_ordered(store, users):
    first_user, second_user = users
    soft, _ = make_point(store, first_user, term="Softmax", kind=KnowledgeKind.MEMORY, definition="Long text")
    make_point(store, first_user, term="Backpropagation")
    make_point(store, second_user, term="Other user's term")
    store.change_state(first_user, soft.id, lambda _: PointState(70, MasterySource.COMPUTED, None, 1, NOW))

    points = store.list_match_points(first_user)

    assert [point.term for point in points] == ["Backpropagation", "Softmax"]
    softmax = points[1]
    assert (softmax.id, softmax.term_key, softmax.kind) == (soft.id, "softmax", KnowledgeKind.MEMORY)
    assert (softmax.mastery, softmax.review_step, softmax.next_review_at) == (70, 1, NOW)
    assert softmax.mastery_source is MasterySource.COMPUTED
    assert not hasattr(softmax, "definition")


def test_batch_upsert_creates_and_updates_in_one_call(store, users):
    user, _ = users
    first = PointUpsert(
        id=str(uuid.uuid4()), term="Zulu", term_key="zulu", definition="First", course_id="course-1", tags="tag"
    )
    second = PointUpsert(
        id=str(uuid.uuid4()), term="Alpha", term_key="alpha", definition="Second", course_id="course-1", tags=""
    )

    created = store.import_points(
        user, [first, second], expected=store.term_holders(user, [first.term_key, second.term_key])
    )
    keys = {point.term: point.explanation_key for point in store.list_points(user)}
    assert len(set(keys.values())) == 2
    changed = PointUpsert(str(uuid.uuid4()), "Alpha", "alpha", "Changed", course_id="course-1", tags="new")
    updated = store.import_points(user, [changed], expected=store.term_holders(user, [changed.term_key]))

    assert (created.created, created.updated) == (2, 0)
    assert (updated.created, updated.updated) == (0, 1)
    points = {point.term: point for point in store.list_points(user)}
    assert set(points) == {"Zulu", "Alpha"}
    assert points["Alpha"].explanation_key == keys["Alpha"]
    assert points["Alpha"].definition == "Changed"
    assert points["Alpha"].tags == "new"
    assert [point.term for point in store.list_new_points(user, None, 10)] == ["Zulu", "Alpha"]


def test_batch_upsert_rolls_back_the_whole_batch_on_failure(store, users):
    user, _ = users
    good = PointUpsert(id=str(uuid.uuid4()), term="Good", term_key="good", definition="Fine", course_id=None, tags="")
    broken = PointUpsert(id=str(uuid.uuid4()), term="Broken", term_key="broken", definition="Bad", course_id=None, tags="x" * 513)

    with pytest.raises(KnowledgeStoreError):
        store.import_points(
            user, [good, broken], expected=store.term_holders(user, [good.term_key, broken.term_key])
        )

    assert store.list_points(user) == []


def test_void_answer_marks_evidence_hides_it_from_history_and_is_idempotent(store, users):
    user, other_user = users
    point, _ = make_point(store, user)
    first = make_answer(point.id, user, answered_at=NOW)
    record(store, user, first)
    seen = {}

    def decide(current, history):
        seen["summaries"] = list(history.summaries)
        return PointState(
            mastery=0,
            mastery_source=MasterySource.COMPUTED,
            reset_at=None,
            review_step=0,
            next_review_at=None,
        )

    updated, changed = store.void_answer(user, point.id, first.id, NOW + timedelta(hours=1), decide)

    assert changed is True
    assert updated.mastery == 0
    assert seen["summaries"] == []
    stored = answers_of(store, user, point.id)
    assert stored[0].voided_at == _aware(NOW + timedelta(hours=1))

    again, changed_again = store.void_answer(
        user, point.id, first.id, NOW + timedelta(hours=2), lambda _point, _history: STATE
    )
    assert changed_again is False
    assert again.mastery == 0
    assert answers_of(store, user, point.id)[0].voided_at == stored[0].voided_at

    assert store.void_answer(other_user, point.id, first.id, NOW, lambda _point, _history: STATE) is None
    with pytest.raises(AnswerNotFoundError):
        store.void_answer(user, point.id, str(uuid.uuid4()), NOW, lambda _point, _history: STATE)


def test_course_change_generates_a_change_id(store, users):
    user, _ = users
    course_id = str(uuid.uuid4())
    point, _ = make_point(store, user)

    edited = store.update_point(
        user,
        point.id,
        base_version=point.version,
        term=None,
        term_key=None,
        kind=None,
        definition=None,
        course_id=course_id,
    )

    assert edited is not None and edited.change_id is not None
    assert edited.point.course_id == course_id
    assert edited.point.version != point.version
    assert edited.point.content_version == point.content_version

    cleared = store.update_point(
        user,
        point.id,
        base_version=edited.point.version,
        term=None,
        term_key=None,
        kind=None,
        definition=None,
        course_id=None,
    )
    assert cleared is not None and cleared.change_id is not None
    assert cleared.point.course_id is None


def test_identical_content_returns_no_change_id(store, users):
    user, _ = users
    course_id = str(uuid.uuid4())
    point, _ = make_point(store, user, term="Softmax", kind=KnowledgeKind.MEMORY, definition="Normalized.",
                          course_id=course_id)

    same = store.update_point(
        user,
        point.id,
        base_version=point.version,
        term=point.term,
        term_key=point.term_key,
        kind=point.kind,
        definition=point.definition,
    )
    assert same is not None and same.change_id is None
    assert same.point == point and same.point.course_id == course_id

    same_course = store.update_point(
        user,
        point.id,
        base_version=point.version,
        term=point.term,
        term_key=point.term_key,
        kind=point.kind,
        definition=point.definition,
        course_id=course_id,
    )
    assert same_course is not None and same_course.change_id is None
    assert same_course.point == point


def test_delete_points_skips_missing_ids_and_reports_the_trashed_ones(store, users):
    user, other = users
    first, _ = make_point(store, user, term="First")
    second, _ = make_point(store, user, term="Second")
    foreign, _ = make_point(store, other, term="Foreign")
    missing = str(uuid.uuid4())

    deleted = store.delete_points(user, [second.id, missing, foreign.id, first.id, second.id])

    assert deleted == [second.id, first.id]
    assert store.get_point(user, first.id) is None
    assert store.get_point(user, second.id) is None
    assert store.trashed_point(user, first.id) == first
    assert store.trashed_point(user, second.id) == second
    assert store.trashed_point(user, missing) is None
    assert store.trashed_point(user, foreign.id) is None
    assert store.get_point(other, foreign.id) == foreign


def test_restore_points_restores_trashed_points_within_the_retention_window(store, users):
    user, other = users
    point, _ = make_point(store, user, term="Restore me")
    foreign, _ = make_point(store, other, term="Foreign")
    store.delete_point(user, point.id)
    store.delete_point(other, foreign.id)

    restored = store.restore_points(user, [point.id, str(uuid.uuid4()), foreign.id])

    assert restored == [point.id]
    assert store.get_point(user, point.id) == point
    assert store.trashed_point(user, point.id) is None
    assert store.restore_points(user, [point.id]) == []
    assert store.get_point(other, foreign.id) is None


def test_search_points_filters_by_course_and_outside_courses(store, users):
    user, _ = users
    first_course, second_course = str(uuid.uuid4()), str(uuid.uuid4())
    make_point(store, user, term="Alpha", course_id=first_course)
    make_point(store, user, term="Beta", course_id=second_course)
    make_point(store, user, term="Gamma", course_id=None)

    in_course = store.search_points(user, PointQuery(course_id=first_course)).points
    outside = store.search_points(user, PointQuery(outside_courses=(first_course,))).points
    every = store.search_points(user, PointQuery(outside_courses=())).points
    summaries = store.search_points(user, PointQuery()).points

    assert [point.term for point in in_course] == ["Alpha"]
    assert [point.term for point in outside] == ["Beta", "Gamma"]
    assert [point.term for point in every] == ["Alpha", "Beta", "Gamma"]
    assert {point.term: point.course_id for point in summaries} == {
        "Alpha": first_course,
        "Beta": second_course,
        "Gamma": None,
    }


def test_restoring_a_voided_answer_recomputes_mastery(store, users):
    user, _ = users
    point, _ = make_point(store, user)
    answer = make_answer(point.id, user)

    def decide(_point, history):
        return PointState(
            mastery=sum(10 for item in history.summaries if item.correct),
            mastery_source=MasterySource.COMPUTED,
            reset_at=None,
            review_step=0,
            next_review_at=None,
        )

    state = PointState(10, MasterySource.COMPUTED, None, 0, None)
    store.record_answer(user, point.id, answer.fingerprint, lambda current, history: (answer, state))
    assert store.get_point(user, point.id).mastery == 10

    voided, changed = store.void_answer(user, point.id, answer.id, NOW + timedelta(hours=1), decide)
    assert changed is True and voided.mastery == 0
    assert answers_of(store, user, point.id)[0].voided_at is not None

    restored, changed_back = store.void_answer(
        user, point.id, answer.id, NOW + timedelta(hours=2), decide, voided=False
    )
    assert changed_back is True and restored.mastery == 10
    assert answers_of(store, user, point.id)[0].voided_at is None

    again, changed_again = store.void_answer(
        user, point.id, answer.id, NOW + timedelta(hours=3), decide, voided=False
    )
    assert changed_again is False and again.mastery == 10


def _aware(value: datetime) -> datetime:
    return value.astimezone(UTC) if value.tzinfo is not None else value.replace(tzinfo=UTC)
