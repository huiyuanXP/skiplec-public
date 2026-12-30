"""Listing, editing, bulk deletion and merging of knowledge points."""

from __future__ import annotations

import uuid
from dataclasses import replace as dataclasses_replace
from datetime import date, datetime, timedelta, timezone
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.kernel.history_usage import StoredFiles
from app.learning.explanations import PointExplanations
from app.learning.grading import Verdict, question_fingerprint
from app.learning.model_call import ModelChoice
from app.learning.models import Grade, KnowledgeKind, MasterySource, QuestionType
from app.learning.relation_routes import get_relation_service
from app.learning.relation_service import RelationService
from app.learning.relations import RelationCycleError
from app.learning.service import (
    AnswerInput,
    DuplicateQuestionError,
    InvalidInputError,
    KnowledgeService,
    PointInTrashError,
    PointNotFoundError,
)
from app.learning.store import PointQuery, PointSort, PointState, TermTakenError
from app.main import app
from app.persistence.knowledge_points import DataApiKnowledgeStore
from tests.learning.relation_helpers import edges, replace
from tests.learning.test_quiz_store_contract import make_set
from tests.learning.test_routes import PREFIX, _client, answer, create_point
from tests.learning.test_store_contract import answers_of, make_answer, make_point, record, restore_point

NOW = datetime.now(timezone.utc)


def both_backends(test):
    test.both_backends = True
    return test


def pytest_generate_tests(metafunc):
    """Store and merge SQL runs on both backends (`@both_backends`); route behavior runs on SQLAlchemy."""
    if "store" in metafunc.fixturenames:
        backends = ["sqlalchemy", "data_api"] if getattr(metafunc.function, "both_backends", False) else ["sqlalchemy"]
        metafunc.definition.add_marker(pytest.mark.parametrize("store", backends, indirect=True))


def _state(mastery: int, next_review_at: datetime | None = None, step: int = 0) -> PointState:
    return PointState(mastery, MasterySource.COMPUTED, None, step, next_review_at)


@pytest.fixture
def relations(store, relation_store) -> RelationService:
    return RelationService(relation_store, store)


@pytest.fixture
def api(store, relations, users, monkeypatch):
    monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_store", lambda: store)
    app.dependency_overrides[get_relation_service] = lambda: relations
    yield _client(users[0]), _client(users[1])
    app.dependency_overrides.pop(get_relation_service, None)


def terms(page) -> list[str]:
    return [item["term"] for item in page.json()["items"]]


# --- store: search_points ---


@both_backends
def test_search_pages_and_counts_the_matches(store, users):
    user, other = users
    for term in ("alpha", "bravo", "charlie", "delta", "echo"):
        make_point(store, user, term=term, definition="d" * 500)
    make_point(store, other, term="foxtrot")

    page = store.search_points(user, PointQuery(limit=2, offset=2))

    assert [point.term for point in page.points] == ["charlie", "delta"]
    assert page.points[0].definition_excerpt == "d" * 160
    assert page.total == 5
    assert store.search_points(user, PointQuery(limit=2, offset=10)).points == []


@both_backends
def test_search_text_matches_term_or_definition_and_escapes_wildcards(store, users):
    user, _ = users
    make_point(store, user, term="Softmax", definition="Turns scores into probabilities")
    make_point(store, user, term="100% sure", definition="")
    make_point(store, user, term="a_b", definition="")
    make_point(store, user, term="axb", definition="")

    def found(text: str) -> list[str]:
        return [point.term for point in store.search_points(user, PointQuery(text=text)).points]

    assert found("SOFT") == ["Softmax"]
    assert found("probabilit") == ["Softmax"]
    assert found("%") == ["100% sure"]
    assert found("a_b") == ["a_b"]
    assert found("nothing like it") == []


@both_backends
def test_search_filters_by_kind_mastery_and_due(store, users):
    user, _ = users
    make_point(store, user, term="new")
    learning, _ = make_point(store, user, term="learning", kind=KnowledgeKind.PROCEDURE)
    due, _ = make_point(store, user, term="due")
    mastered, _ = make_point(store, user, term="mastered")
    store.change_state(user, learning.id, lambda _: _state(40, NOW + timedelta(days=2)))
    store.change_state(user, due.id, lambda _: _state(70, NOW - timedelta(days=1)))
    store.change_state(user, mastered.id, lambda _: _state(100, NOW + timedelta(days=9)))

    def found(**filters) -> list[str]:
        return [point.term for point in store.search_points(user, PointQuery(**filters)).points]

    assert found(kind=KnowledgeKind.PROCEDURE) == ["learning"]
    assert found(max_mastery=0) == ["new"]
    assert found(min_mastery=1, max_mastery=99) == ["due", "learning"]
    assert found(min_mastery=100) == ["mastered"]
    assert found(due_by=NOW) == ["due"]
    assert store.search_points(user, PointQuery(due_by=NOW)).total == 1


@both_backends
def test_search_sorts_with_missing_values_last_and_reports_last_answer(store, users):
    user, _ = users
    low, _ = make_point(store, user, term="low")
    high, _ = make_point(store, user, term="high")
    make_point(store, user, term="untouched")
    store.change_state(user, low.id, lambda _: _state(20, NOW + timedelta(days=5)))
    store.change_state(user, high.id, lambda _: _state(80, NOW + timedelta(days=1)))
    answered_at = NOW - timedelta(hours=3)
    record(store, user, make_answer(high.id, user, answered_at=answered_at), _state(80, NOW + timedelta(days=1)))

    def order(sort: PointSort, descending: bool = False) -> list[str]:
        query = PointQuery(sort=sort, descending=descending)
        return [point.term for point in store.search_points(user, query).points]

    assert order(PointSort.MASTERY, descending=True) == ["high", "low", "untouched"]
    assert order(PointSort.NEXT_REVIEW) == ["high", "low", "untouched"]
    assert order(PointSort.NEXT_REVIEW, descending=True) == ["low", "high", "untouched"]
    assert order(PointSort.LAST_ANSWERED, descending=True) == ["high", "low", "untouched"]
    by_term = {point.term: point for point in store.search_points(user, PointQuery()).points}
    assert by_term["high"].last_answered_at == answered_at
    assert by_term["low"].last_answered_at is None


# --- store: update_point ---


@both_backends
def test_update_changes_fields_and_leaves_the_rest(store, users):
    user, _ = users
    point, _ = make_point(store, user, definition="old")

    updated = store.update_point(
        user, point.id, base_version=point.version, term="Gradient Descent", term_key="gradient descent", kind=None, definition=None
    )
    assert updated is not None and updated.change_id is not None
    assert (updated.point.term, updated.point.definition) == ("Gradient Descent", "old")

    changed = store.update_point(
        user, point.id, base_version=updated.point.version, term=None, term_key=None, kind=KnowledgeKind.DESIGN, definition="new"
    )
    assert changed is not None and changed.change_id is not None
    assert (changed.point.term, changed.point.kind, changed.point.definition) == (
        "Gradient Descent",
        KnowledgeKind.DESIGN,
        "new",
    )


@both_backends
def test_update_to_a_taken_term_is_rejected_and_changes_nothing(store, users):
    user, _ = users
    first, _ = make_point(store, user, term="Loss")
    second, _ = make_point(store, user, term="Cost")

    with pytest.raises(TermTakenError):
        store.update_point(
            user, second.id, base_version=second.version, term="loss", term_key="loss", kind=KnowledgeKind.MEMORY, definition="x"
        )

    kept = store.get_point(user, second.id)
    assert (kept.term, kept.kind, kept.definition) == ("Cost", KnowledgeKind.CONCEPT, "")
    assert store.get_point(user, first.id).term == "Loss"


@both_backends
def test_update_of_a_foreign_or_unknown_point_is_missing(store, users):
    user, other = users
    point, _ = make_point(store, user)

    for owner, point_id in ((other, point.id), (user, str(uuid.uuid4()))):
        assert store.update_point(owner, point_id, base_version=point.version, term=None, term_key=None, kind=None, definition="x") is None
    assert store.get_point(user, point.id).definition == ""


# --- store: delete_points ---


@both_backends
def test_delete_points_takes_the_listed_points_out_of_every_read(store, relations, users):
    user, _ = users
    a, _ = make_point(store, user, term="a")
    b, _ = make_point(store, user, term="b")
    keep, _ = make_point(store, user, term="keep")
    record(store, user, make_answer(a.id, user))
    replace(relations, user, keep.id, [a.id, b.id])

    assert store.delete_points(user, [a.id, b.id]) == [a.id, b.id]

    assert [point.term for point in store.list_points(user)] == ["keep"]
    assert store.search_points(user, PointQuery(limit=10)).total == 1
    assert edges(relations, user) == {}
    assert answers_of(store, user, a.id) == []


@both_backends
def test_a_trashed_point_is_absent_everywhere_and_keeps_its_term_until_restored(store, relations, users):
    user, _ = users
    keep, _ = make_point(store, user, term="keep")
    point, _ = make_point(store, user, term="gone", definition="A definition")
    record(store, user, make_answer(point.id, user))
    replace(relations, user, keep.id, [point.id])

    assert store.delete_point(user, point.id) is True

    assert store.get_point(user, point.id) is None
    assert store.delete_point(user, point.id) is False  # already in the trash
    assert store.search_points(user, PointQuery(text="gone")).total == 0
    assert [match.term for match in store.list_match_points(user)] == ["keep"]
    assert store.update_point(
        user, point.id, base_version=point.version, term=None, term_key=None, kind=None, definition="x"
    ) is None
    assert store.change_state(user, point.id, lambda _: _state(90)) is None
    assert store.record_answer(user, point.id, "f" * 64, lambda *_args: pytest.fail("no answer on a trashed point")) is None
    assert answers_of(store, user, point.id) == []
    assert edges(relations, user) == {}

    # The term stays with the trashed row; restoring it brings the evidence and edges back.
    with pytest.raises(TermTakenError) as refused:
        make_point(store, user, term="gone")
    assert (refused.value.holder.id, refused.value.trashed) == (point.id, True)
    restore_point(store, user, "gone", definition="A definition")

    assert store.get_point(user, point.id).definition == "A definition"
    assert [answer.fingerprint for answer in answers_of(store, user, point.id)] == ["f" * 64]
    assert edges(relations, user) == {keep.id: [point.id]}


@both_backends
def test_delete_points_skips_foreign_and_unknown_ids_and_returns_the_deleted_ones(store, users):
    user, other = users
    mine, _ = make_point(store, user, term="mine")
    theirs, _ = make_point(store, other, term="theirs")
    missing = str(uuid.uuid4())

    deleted = store.delete_points(user, [mine.id, theirs.id, missing, mine.id])

    assert deleted == [mine.id]
    assert store.get_point(user, mine.id) is None
    assert store.get_point(other, theirs.id) is not None
    assert store.delete_points(user, [mine.id, theirs.id]) == []


# --- service: merge ---


@both_backends
def test_merge_moves_answers_and_edges_to_the_target(store, relations, users):
    user, _ = users
    service = KnowledgeService(store)
    target, _ = make_point(store, user, term="Target")
    source, _ = make_point(store, user, term="Source")
    shared, only_source, dependent = (make_point(store, user, term=name)[0] for name in ("shared", "only", "dependent"))
    record(store, user, make_answer(target.id, user, fingerprint="1" * 64), _state(30))
    record(store, user, make_answer(source.id, user, fingerprint="2" * 64), _state(60))
    replace(relations, user, target.id, [shared.id, source.id])
    replace(relations, user, source.id, [shared.id, only_source.id])
    replace(relations, user, dependent.id, [source.id, target.id])

    merged = service.merge_points(user, target.id, source.id)

    assert merged.view.point.id == target.id
    assert merged.change_id is not None
    assert store.get_point(user, source.id) is None
    assert len(answers_of(store, user, target.id)) == 2
    assert answers_of(store, user, source.id) == []
    assert edges(relations, user) == {
        target.id: sorted([shared.id, only_source.id]),
        dependent.id: [target.id],
    }
    assert merged.view.point.mastery == 30


@both_backends
def test_merge_moves_review_records_to_the_target(store, users):
    user, _ = users
    service = KnowledgeService(store)
    target, _ = make_point(store, user, term="Target")
    source, _ = make_point(store, user, term="Source")
    review_at = datetime(2026, 12, 10, 9, 0, tzinfo=timezone.utc)

    def decide(point):
        return PointState(point.mastery, point.mastery_source, point.reset_at, 1, review_at + timedelta(days=7))

    recorded = store.record_review(user, source.id, str(uuid.uuid4()), Grade.GOOD, review_at, decide)
    assert recorded is not None
    service.merge_points(user, target.id, source.id)
    repeated = store.record_review(user, target.id, recorded.review.id, Grade.GOOD, review_at, decide)

    assert repeated is not None
    assert repeated.created is False
    assert repeated.review.point_id == target.id
    days = store.review_days(user, datetime(2026, 12, 9, tzinfo=timezone.utc), "UTC")
    assert days == {date(2026, 12, 10): 1}


@both_backends
def test_merge_moves_quiz_questions_to_the_target(store, quiz_store, users):
    user, _ = users
    target, _ = make_point(store, user, term="Gradient descent")
    source, _ = make_point(store, user, term="Steepest descent")
    other, _ = make_point(store, user, term="Entropy")
    quiz = make_set(questions=2)
    moved, untouched = quiz.questions
    quiz = dataclasses_replace(
        quiz, questions=(dataclasses_replace(moved, point_id=source.id), dataclasses_replace(untouched, point_id=other.id))
    )
    quiz_store.add_set(user, quiz)

    KnowledgeService(store).merge_points(user, target.id, source.id)

    assert quiz_store.get_question(user, moved.id).point_id == target.id
    assert quiz_store.get_question(user, untouched.id).point_id == other.id


@both_backends
def test_merged_answers_cannot_be_answered_again_on_the_target(store, users):
    user, _ = users
    service = KnowledgeService(store)
    target, _ = make_point(store, user, term="Target")
    source, _ = make_point(store, user, term="Source")
    question = AnswerInput(
        question_type=QuestionType.CHOICE,
        stem="Which method follows the negative gradient?",
        expected_answer="B",
        user_answer="B",
        task_id="task-1",
        source_sentence="Gradient descent minimizes the loss.",
        verdict=Verdict(True, "match"),
    )
    service.record_answer(user, source.id, question)

    service.merge_points(user, target.id, source.id)

    moved = answers_of(store, user, target.id)
    assert len(moved) == 1
    # The move keeps the question itself and only rebases its fingerprint onto the target.
    assert (moved[0].task_id, moved[0].source_sentence, moved[0].stem, moved[0].expected_answer) == (
        question.task_id,
        question.source_sentence,
        question.stem,
        question.expected_answer,
    )
    assert moved[0].fingerprint == question_fingerprint(
        point_id=target.id,
        task_id=question.task_id,
        source_sentence=question.source_sentence,
        stem=question.stem,
        expected_answer=question.expected_answer,
    )
    with pytest.raises(DuplicateQuestionError):
        service.record_answer(user, target.id, question)


@both_backends
def test_merge_that_would_close_a_cycle_changes_nothing(store, relations, users):
    user, _ = users
    service = KnowledgeService(store)
    target, _ = make_point(store, user, term="Target")
    source, _ = make_point(store, user, term="Source")
    middle, _ = make_point(store, user, term="Middle")
    record(store, user, make_answer(source.id, user))
    replace(relations, user, target.id, [middle.id])
    replace(relations, user, middle.id, [source.id])
    before = edges(relations, user)

    with pytest.raises(RelationCycleError):
        service.merge_points(user, target.id, source.id)

    assert store.get_point(user, source.id) is not None
    assert len(answers_of(store, user, source.id)) == 1
    assert edges(relations, user) == before


def test_merge_validates_its_arguments(store, users):
    user, other = users
    service = KnowledgeService(store)
    mine, _ = make_point(store, user, term="mine")
    theirs, _ = make_point(store, other, term="theirs")

    with pytest.raises(InvalidInputError):
        service.merge_points(user, mine.id, mine.id)
    for target, source in ((mine.id, theirs.id), (theirs.id, mine.id), (mine.id, str(uuid.uuid4()))):
        with pytest.raises(PointNotFoundError):
            service.merge_points(user, target, source)

    assert store.get_point(other, theirs.id) is not None
    assert store.get_point(user, mine.id) is not None


# --- service: bulk update, delete, restore, undo, answers and export ---


@both_backends
def test_delete_points_returns_deleted_and_missing_and_restore_brings_them_back(service, store, users):
    user, other = users
    first, _ = make_point(store, user, term="first")
    second, _ = make_point(store, user, term="second")
    foreign, _ = make_point(store, other, term="foreign")
    missing = str(uuid.uuid4())

    deleted, not_deleted = service.delete_points(user, [first.id, foreign.id, missing, second.id])

    assert (deleted, not_deleted) == ([first.id, second.id], [foreign.id, missing])
    assert store.get_point(user, first.id) is None
    assert store.get_point(other, foreign.id) is not None

    restored, not_restored = service.restore_points(user, [second.id, first.id, foreign.id, missing])

    assert (restored, not_restored) == ([second.id, first.id], [foreign.id, missing])
    assert [point.term for point in store.list_points(user)] == ["first", "second"]


@both_backends
def test_update_points_changes_kind_and_course_and_reports_missing(service, store, users):
    user, other = users
    first, _ = make_point(store, user, term="first")
    second, _ = make_point(store, user, term="second")
    foreign, _ = make_point(store, other, term="foreign")
    missing = str(uuid.uuid4())

    with pytest.raises(InvalidInputError):
        service.update_points(user, [first.id])

    result = service.update_points(
        user, [first.id, foreign.id, missing, second.id], kind=KnowledgeKind.PROCEDURE, course_id="course-1"
    )

    assert (result.updated, result.missing) == ([first.id, second.id], [foreign.id, missing])
    assert result.change_id is not None
    for point_id in (first.id, second.id):
        saved = store.get_point(user, point_id)
        assert (saved.kind, saved.course_id) == (KnowledgeKind.PROCEDURE, "course-1")

    cleared = service.update_points(user, [first.id], course_id=None)

    assert (cleared.updated, cleared.missing) == ([first.id], [])
    assert cleared.change_id is not None
    assert store.get_point(user, first.id).course_id is None
    assert store.get_point(other, foreign.id).kind is KnowledgeKind.CONCEPT

    unchanged = service.update_points(user, [second.id], kind=KnowledgeKind.PROCEDURE, course_id="course-1")
    assert (unchanged.change_id, unchanged.updated, unchanged.missing) == (None, [], [])


@both_backends
def test_update_point_records_an_edit_that_undo_restores(service, store, users):
    user, _ = users
    point, _ = make_point(store, user, term="Loss", kind=KnowledgeKind.CONCEPT, definition="Old", course_id="course-1")

    unchanged = service.update_point(user, point.id, base_version=point.version, term="Loss", definition="Old")
    assert (unchanged.change_id, unchanged.view.point.version) == (None, point.version)

    edited = service.update_point(
        user,
        point.id,
        base_version=point.version,
        term="Cost",
        kind=KnowledgeKind.MEMORY,
        definition="New",
        course_id="course-2",
    )
    assert edited.change_id is not None
    assert (edited.view.point.term, edited.view.point.course_id) == ("Cost", "course-2")
    edits = service.undoable_edits(user, point.id)
    assert len(edits) == 1 and edits[0].id == edited.change_id
    assert edits[0].fields.before == {
        "term": "Loss",
        "term_key": "loss",
        "kind": "concept",
        "definition": "Old",
        "definition_source": "user",
        "course_id": "course-1",
    }
    assert edits[0].fields.after["term"] == "Cost"
    assert edits[0].fields.after["course_id"] == "course-2"

    undo = service.undo_change(user, edited.change_id)

    assert undo.kind == "edit"
    assert (undo.restored, undo.changed, undo.missing) == ([point.id], [], [])
    assert undo.change_id is not None
    restored = store.get_point(user, point.id)
    assert (restored.term, restored.term_key, restored.kind, restored.definition, restored.course_id) == (
        "Loss",
        "loss",
        KnowledgeKind.CONCEPT,
        "Old",
        "course-1",
    )

    again = service.undo_change(user, undo.change_id)

    assert again.restored == [point.id]
    redone = store.get_point(user, point.id)
    assert (redone.term, redone.kind, redone.definition, redone.course_id) == (
        "Cost",
        KnowledgeKind.MEMORY,
        "New",
        "course-2",
    )


@both_backends
def test_update_point_in_the_trash_reports_the_trashed_point(service, store, users):
    user, _ = users
    point, _ = make_point(store, user, term="Loss")
    store.delete_points(user, [point.id])

    with pytest.raises(PointInTrashError) as refused:
        service.update_point(user, point.id, base_version=point.version, definition="New")

    assert refused.value.point.id == point.id
    with pytest.raises(PointNotFoundError):
        service.update_point(user, str(uuid.uuid4()), base_version=point.version, definition="New")


def point_content(point):
    return (
        point.term,
        point.term_key,
        point.kind,
        point.definition,
        point.definition_source,
        point.course_id,
        point.tags,
        point.mastery,
        point.mastery_source,
        point.reset_at,
        point.review_step,
        point.next_review_at,
        point.aliases,
        point.source_task_id,
        point.explanation_key,
    )


def answer_content(answers):
    return [(answer.id, answer.fingerprint, answer.point_id, answer.voided_at) for answer in answers]


@both_backends
def test_undoing_a_merge_restores_both_points_relations_answers_reviews_and_mastery(
    service, store, relations, users
):
    user, _ = users
    target, _ = make_point(
        store, user, term="Target", kind=KnowledgeKind.CONCEPT, definition="Target definition", course_id="course-1"
    )
    source, _ = make_point(
        store, user, term="Source", kind=KnowledgeKind.MEMORY, definition="Source definition", course_id="course-2"
    )
    shared, only_source, dependent = (make_point(store, user, term=name)[0] for name in ("shared", "only", "dependent"))
    record(store, user, make_answer(target.id, user, fingerprint="1" * 64), _state(30))
    record(store, user, make_answer(source.id, user, fingerprint="2" * 64), _state(60))
    review_at = datetime(2026, 12, 10, 9, 0, tzinfo=timezone.utc)

    def decide(point):
        return PointState(point.mastery, point.mastery_source, point.reset_at, 1, review_at + timedelta(days=7))

    recorded_review = store.record_review(user, source.id, str(uuid.uuid4()), Grade.GOOD, review_at, decide)
    assert recorded_review is not None
    replace(relations, user, target.id, [shared.id, source.id])
    replace(relations, user, source.id, [shared.id, only_source.id])
    replace(relations, user, dependent.id, [source.id, target.id])
    before_target = store.get_point(user, target.id)
    before_source = store.get_point(user, source.id)
    before_target_answers = answer_content(answers_of(store, user, target.id))
    before_source_answers = answer_content(answers_of(store, user, source.id))
    before_edges = edges(relations, user)
    since = review_at - timedelta(days=1)
    before_days = store.review_days(user, since, "UTC")

    merged = service.merge_points(user, target.id, source.id)

    assert merged.change_id is not None
    assert store.get_point(user, source.id) is None

    undone = service.undo_change(user, merged.change_id)

    assert undone.kind == "merge"
    assert (undone.change_id, undone.restored, undone.changed, undone.missing) == (
        None,
        [source.id, target.id],
        [],
        [],
    )
    assert point_content(store.get_point(user, target.id)) == point_content(before_target)
    assert point_content(store.get_point(user, source.id)) == point_content(before_source)
    assert edges(relations, user) == before_edges
    assert answer_content(answers_of(store, user, target.id)) == before_target_answers
    assert answer_content(answers_of(store, user, source.id)) == before_source_answers
    assert store.review_days(user, since, "UTC") == before_days
    repeated = store.record_review(user, source.id, recorded_review.review.id, Grade.GOOD, review_at, decide)
    assert repeated is not None and repeated.created is False
    assert repeated.review.point_id == source.id


@both_backends
def test_void_answer_can_restore_an_answer_and_its_mastery(service, store, users):
    user, _ = users
    point, _ = make_point(store, user, term="Loss")
    data = AnswerInput(
        question_type=QuestionType.CHOICE,
        stem="What does gradient descent minimize?",
        expected_answer="B",
        user_answer="B",
        verdict=Verdict(True, "match"),
    )
    answer_id = service.record_answer(user, point.id, data).answer.id
    assert store.get_point(user, point.id).mastery == 50

    voided, changed = service.void_answer(user, point.id, answer_id)

    assert changed is True and voided.point.mastery == 0
    assert service.void_answer(user, point.id, answer_id)[1] is False

    restored, changed_back = service.void_answer(user, point.id, answer_id, voided=False)

    assert changed_back is True and restored.point.mastery == 50
    assert service.void_answer(user, point.id, answer_id, voided=False)[1] is False
    items, total = service.list_answers(user, point_id=point.id, wrong_only=False, limit=20, offset=0)
    assert total == 1
    assert items[0].record.id == answer_id
    assert items[0].counts_toward_mastery is True


@both_backends
def test_export_points_selects_by_id_and_reports_missing(service, store, users):
    user, other = users
    first, _ = make_point(store, user, term="Alpha")
    second, _ = make_point(store, user, term="Beta")
    foreign, _ = make_point(store, other, term="Gamma")
    missing = str(uuid.uuid4())

    everything, no_missing = service.export_points(user, None)
    assert ([point.id for point in everything], no_missing) == ([first.id, second.id], [])

    selected, missing_ids = service.export_points(user, [second.id, foreign.id, missing, first.id])
    assert [point.id for point in selected] == [first.id, second.id]
    assert missing_ids == [foreign.id, missing]

    store.delete_points(user, [first.id])
    selected, missing_ids = service.export_points(user, [first.id, second.id])
    assert [point.id for point in selected] == [second.id]
    assert missing_ids == [first.id]


# --- HTTP ---


def test_list_endpoint_pages_filters_and_validates(api, store, users):
    client, other = api
    ids = {term: create_point(client, term, definition=f"about {term}")["id"] for term in ("alpha", "bravo", "charlie")}
    create_point(other, "zulu")

    page = client.get(f"{PREFIX}/points", params={"limit": 2, "offset": 1})
    assert page.status_code == 200
    body = page.json()
    assert (body["total"], body["limit"], body["offset"]) == (3, 2, 1)
    assert terms(page) == ["bravo", "charlie"]
    assert set(body["items"][0]) == {
        "id",
        "term",
        "kind",
        "definition_excerpt",
        "course_id",
        "mastery",
        "mastery_source",
        "needs_attention",
        "review_step",
        "next_review_at",
        "last_answered_at",
        "updated_at",
    }
    assert terms(client.get(f"{PREFIX}/points", params={"q": "ABOUT BRA"})) == ["bravo"]
    assert terms(client.get(f"{PREFIX}/points", params={"sort": "term", "descending": "true"})) == [
        "charlie",
        "bravo",
        "alpha",
    ]
    answer(store, users[0], ids["alpha"])
    store.change_state(users[0], ids["alpha"], lambda _: _state(50, NOW - timedelta(hours=1)))
    due = client.get(f"{PREFIX}/points", params={"due": "true"})
    assert terms(due) == ["alpha"]
    assert due.json()["items"][0]["last_answered_at"] is not None

    for params in (
        {"limit": 0},
        {"limit": 101},
        {"offset": -1},
        {"sort": "popularity"},
        {"kind": "mystery"},
        {"min_mastery": 101},
        {"min_mastery": 60, "max_mastery": 10},
    ):
        assert client.get(f"{PREFIX}/points", params=params).status_code == 422, params


def test_new_endpoints_require_authentication():
    anonymous = TestClient(app)
    point_id = str(uuid.uuid4())

    assert anonymous.patch(f"{PREFIX}/points/{point_id}", json={"term": "x"}).status_code == 401
    assert anonymous.post(f"{PREFIX}/points/bulk-delete", json={"ids": [point_id]}).status_code == 401
    assert anonymous.post(f"{PREFIX}/points/{point_id}/merge", json={"source_id": point_id}).status_code == 401


def test_patch_edits_the_point_and_validates(api):
    client, other = api
    first = create_point(client, "Loss")
    second = create_point(client, "Cost")

    def patch(http, point_id, version, **changes):
        return http.patch(f"{PREFIX}/points/{point_id}", json={"base_version": version, **changes})

    edited = patch(client, second["id"], second["version"], definition="Price paid", kind="memory")
    assert edited.status_code == 200
    assert (edited.json()["term"], edited.json()["definition"], edited.json()["kind"]) == ("Cost", "Price paid", "memory")

    renamed = patch(client, second["id"], edited.json()["version"], term="  Cost   function ")
    assert renamed.status_code == 200
    assert renamed.json()["term"] == "Cost function"

    same_key = patch(client, first["id"], first["version"], term="loss")
    assert same_key.status_code == 200
    assert same_key.json()["term"] == "loss"

    version = same_key.json()["version"]
    for changes in ({"term": ""}, {"term": "   "}, {"term": "x" * 257}, {"kind": "nope"}, {"definition": "d" * 2001}):
        assert patch(client, first["id"], version, **changes).status_code == 422, changes
    assert client.patch(f"{PREFIX}/points/{first['id']}", json={"term": "x"}).status_code == 422
    assert patch(other, first["id"], version, term="stolen").status_code == 404
    assert patch(client, "not-a-uuid", version, term="x").status_code == 404
    assert patch(client, str(uuid.uuid4()), version, term="x").status_code == 404


@pytest.fixture
def trash_on_store(store, monkeypatch):
    """Point the trash routes at the database `store` writes to."""
    if isinstance(store, DataApiKnowledgeStore):
        monkeypatch.setattr("app.notes.trash_store._transaction", store._database.transaction)


@pytest.mark.parametrize(
    ("trashed", "reason", "message"),
    [
        (False, "term_exists", "You already have a knowledge point with this term; it was left unchanged"),
        (True, "term_in_trash", "A knowledge point in the trash holds this term; restore it or choose another term"),
    ],
)
def test_a_held_term_refuses_create_and_rename_and_keeps_the_holder(
    api, store, users, trash_on_store, trashed, reason, message
):
    client, _ = api
    holder, _ = make_point(
        store, users[0], term="Loss", kind=KnowledgeKind.MEMORY, definition="Price paid", course_id="course-1"
    )
    answer(store, users[0], holder.id)
    before = store.get_point(users[0], holder.id)
    other = create_point(client, "Cost")
    if trashed:
        assert client.delete(f"{PREFIX}/points/{holder.id}").status_code == 200

    created = client.post(f"{PREFIX}/points", json={"term": "  LOSS ", "kind": "design", "definition": "Other"})
    renamed = client.patch(f"{PREFIX}/points/{other['id']}", json={"base_version": other["version"], "term": "loss"})

    for response in (created, renamed):
        assert response.status_code == 409, response.text
        detail = response.json()["detail"]
        assert (detail["reason"], detail["message"]) == (reason, message)
        assert (detail["point"]["id"], detail["point"]["definition"]) == (holder.id, "Price paid")
    assert client.get(f"{PREFIX}/points/{other['id']}").json()["term"] == "Cost"
    if trashed:
        assert client.get(f"{PREFIX}/points/{holder.id}").status_code == 404
        restored = client.post(f"/api/html_notes/trash/knowledge_point/{holder.id}/restore")
        assert restored.status_code == 200, restored.text
    kept = store.get_point(users[0], holder.id)
    assert kept.explanation_key == before.explanation_key
    assert (kept.term, kept.kind, kept.definition, kept.course_id, kept.mastery) == (
        "Loss",
        KnowledgeKind.MEMORY,
        "Price paid",
        "course-1",
        before.mastery,
    )
    assert len(answers_of(store, users[0], holder.id)) == 1


@both_backends
def test_a_repeated_submission_returns_its_point_and_an_edited_one_conflicts(api):
    client, _ = api
    body = {"term": "Loss", "definition": "Price paid", "submission_id": "form-1"}

    first = client.post(f"{PREFIX}/points", json=body)
    again = client.post(f"{PREFIX}/points", json=body)

    assert (first.status_code, again.status_code) == (201, 200)
    assert again.json() == first.json()
    for changed in ({"definition": "Other"}, {"submission_id": "form-2"}):
        response = client.post(f"{PREFIX}/points", json={**body, **changed})
        assert (response.status_code, response.json()["detail"]["reason"]) == (409, "term_exists"), changed


@both_backends
def test_an_edit_of_a_replaced_version_is_refused_with_the_latest_content(api, store, users):
    client, _ = api
    point = create_point(client)
    url = f"{PREFIX}/points/{point['id']}"
    first = {"base_version": point["version"], "definition": "First"}

    saved = client.patch(url, json=first)
    stale = client.patch(url, json={"base_version": point["version"], "definition": "Second"})

    assert saved.status_code == 200
    assert saved.json()["version"] != point["version"]
    assert saved.json()["change_id"]
    point_body = {key: value for key, value in saved.json().items() if key != "change_id"}
    assert stale.status_code == 409
    assert stale.json()["detail"] == {
        "message": "This knowledge point changed since it was loaded",
        "reason": "version_changed",
        "point": point_body,
    }
    assert client.get(url).json()["definition"] == "First"
    resent = client.patch(url, json=first)
    assert resent.status_code == 200
    assert resent.json() == {**point_body, "change_id": None}
    answer(store, users[0], point["id"])
    assert client.get(url).json()["version"] == saved.json()["version"]


def test_at_the_point_limit_a_held_term_conflicts_and_a_new_one_is_rejected(api, monkeypatch):
    client, _ = api
    monkeypatch.setattr("app.learning.service.MAX_POINTS_PER_USER", 1)
    create_point(client, "One")

    held = client.post(f"{PREFIX}/points", json={"term": "one", "definition": "x"})
    new = client.post(f"{PREFIX}/points", json={"term": "Two"})

    assert (held.status_code, held.json()["detail"]["reason"]) == (409, "term_exists")
    assert new.status_code == 422


def test_bulk_delete_moves_the_owned_ids_and_reports_the_rest_missing(api):
    client, other = api
    mine = create_point(client, "mine")["id"]
    foreign = create_point(other, "theirs")["id"]
    missing = str(uuid.uuid4())

    response = client.post(f"{PREFIX}/points/bulk-delete", json={"ids": [mine, foreign, missing, "not-a-uuid"]})

    assert response.status_code == 200, response.text
    assert response.json() == {
        "deleted": [mine],
        "missing": [foreign, missing, "not-a-uuid"],
    }
    assert client.get(f"{PREFIX}/points/{mine}").status_code == 404
    assert other.get(f"{PREFIX}/points/{foreign}").status_code == 200
    assert client.post(f"{PREFIX}/points/bulk-delete", json={"ids": []}).status_code == 422
    too_many = [str(uuid.uuid4()) for _ in range(2001)]
    assert client.post(f"{PREFIX}/points/bulk-delete", json={"ids": too_many}).status_code == 422


def _explain_source(client, user_id, source_id):
    with (
        patch("app.learning.knowledge_operations.note_generation_model", return_value=ModelChoice(user_id, "p", "m")),
        patch("app.learning.explanations.call_model", return_value="Chain rule"),
    ):
        response = client.post(f"{PREFIX}/points/{source_id}/explanation", json={"replaces": None})
    assert response.status_code == 200, response.text
    return response.json()


def test_merge_read_failure_preserves_both_points(api, store, users, failing_storage):
    client, _ = api
    ids = {term: create_point(client, term)["id"] for term in ("source", "target")}
    url = f"{PREFIX}/points/{ids['target']}/merge"
    with failing_storage("GetObject", f"{store.explanation_key(users[0], ids['source'])}.json"):
        response = client.post(url, json={"source_id": ids["source"]})
    assert response.status_code == 503
    assert set(terms(client.get(f"{PREFIX}/points"))) == set(ids)


def test_recreated_source_has_an_independent_explanation_even_after_purge(api, users, trash_on_store):
    client, _ = api
    source = create_point(client, "Source")["id"]
    target = create_point(client, "Target")["id"]
    original = _explain_source(client, users[0], source)
    url = f"{PREFIX}/points/{target}"
    assert client.post(f"{url}/merge", json={"source_id": source}).status_code == 200

    assert create_point(client, "Source")["id"] == source
    assert client.get(f"{PREFIX}/points/{source}").json()["explanation"] is None
    recreated = _explain_source(client, users[0], source)
    assert recreated["id"] != original["id"]
    assert client.get(url).json()["explanation"]["id"] == original["id"]
    assert client.delete(f"{PREFIX}/points/{source}").status_code == 200
    assert client.delete(f"/api/html_notes/trash/knowledge_point/{source}").status_code == 200
    assert client.get(url).json()["explanation"]["id"] == original["id"]


def test_merge_keeps_the_sources_pending_explanation(api, users, failing_storage):
    client, _ = api
    ids = {term: create_point(client, term)["id"] for term in ("source", "target")}
    url = f"{PREFIX}/points/{ids['target']}"
    with (
        failing_storage("PutObject", ".json"),
        patch("app.learning.knowledge_operations.note_generation_model", return_value=ModelChoice(users[0], "p", "m")),
        patch("app.learning.explanations.call_model", return_value="Paid") as model,
    ):
        failed = client.post(f"{PREFIX}/points/{ids['source']}/explanation", json={"replaces": None})
        assert failed.status_code == 503
        model.assert_called_once()
        model.reset_mock()
        assert client.post(f"{url}/merge", json={"source_id": ids["source"]}).status_code == 200
    with (
        patch("app.learning.knowledge_operations.note_generation_model") as choose,
        patch("app.learning.explanations.call_model", return_value="Unexpected") as retry,
    ):
        recovered = client.post(f"{url}/explanation", json={"replaces": None})
    choose.assert_not_called()
    model.assert_not_called()
    retry.assert_not_called()
    assert recovered.status_code == 200, recovered.text
    assert recovered.json()["text"] == "Paid"
    assert client.get(url).json()["explanation"] == recovered.json()


def test_merge_with_a_target_explanation_keeps_the_source_file_for_undo(api, store, users):
    client, _ = api
    target = create_point(client, "Target")["id"]
    source = create_point(client, "Source")["id"]
    target_explanation = _explain_source(client, users[0], target)
    _explain_source(client, users[0], source)
    source_key = store.explanation_key(users[0], source)
    target_key = store.explanation_key(users[0], target)

    merged = client.post(f"{PREFIX}/points/{target}/merge", json={"source_id": source})

    assert merged.status_code == 200, merged.text
    assert merged.json()["change_id"]
    assert client.get(f"{PREFIX}/points/{target}").json()["explanation"]["id"] == target_explanation["id"]
    owner = users[0].removeprefix("clerk_")
    stored = StoredFiles.load(owner)
    explanations = PointExplanations(owner)
    assert sum(stored.file(explanations.path(source_key)).values()) > 0
    assert sum(stored.file(explanations.path(target_key)).values()) > 0


@both_backends
def test_failed_merge_leaves_the_explanation_keys_unchanged(api, store, users):
    client, _ = api
    target = create_point(client, "Target")["id"]
    source = create_point(client, "Source")["id"]
    middle = create_point(client, "Middle")["id"]
    explanation = _explain_source(client, users[0], source)
    source_key = store.explanation_key(users[0], source)
    target_key = store.explanation_key(users[0], target)
    for point, prerequisite in ((target, middle), (middle, source)):
        response = client.put(
            f"{PREFIX}/points/{point}/prerequisites",
            json={"prerequisite_ids": [prerequisite], "base_prerequisite_ids": []},
        )
        assert response.status_code == 200, response.text

    with patch("app.learning.explanations.call_model") as model:
        refused = client.post(f"{PREFIX}/points/{target}/merge", json={"source_id": source})

    assert refused.status_code == 409
    model.assert_not_called()
    assert store.explanation_key(users[0], target) == target_key
    assert store.explanation_key(users[0], source) == source_key
    assert client.get(f"{PREFIX}/points/{target}").json()["explanation"] is None
    assert client.get(f"{PREFIX}/points/{source}").json()["explanation"] == {**explanation, "stale": False}


@both_backends
def test_merge_endpoint_folds_the_duplicate_into_the_target(api, store, users):
    client, other = api
    target = create_point(client, "Backprop")
    duplicate = create_point(client, "Back-propagation", definition="Chain rule on a network")
    prerequisite = create_point(client, "Chain rule")
    answer(store, users[0], duplicate["id"])
    explanation = _explain_source(client, users[0], duplicate["id"])
    assert (
        client.put(
            f"{PREFIX}/points/{duplicate['id']}/prerequisites",
            json={"prerequisite_ids": [prerequisite["id"]], "base_prerequisite_ids": []},
        )
    ).status_code == 200

    merged = client.post(f"{PREFIX}/points/{target['id']}/merge", json={"source_id": duplicate["id"]})

    assert merged.status_code == 200
    assert merged.json()["id"] == target["id"]
    assert client.get(f"{PREFIX}/points/{duplicate['id']}").status_code == 404
    detail = client.get(f"{PREFIX}/points/{target['id']}").json()
    assert len(detail["answers"]) == 1
    assert detail["explanation"] == {**explanation, "stale": True}
    key = store.explanation_key(users[0], target["id"])
    owner = users[0].removeprefix("clerk_")
    assert sum(StoredFiles.load(owner).file(PointExplanations(owner).path(key)).values()) > 0
    assert client.get(f"{PREFIX}/points/{target['id']}/prerequisites").json()["prerequisite_ids"] == [
        prerequisite["id"]
    ]
    assert other.post(f"{PREFIX}/points/{target['id']}/merge", json={"source_id": prerequisite["id"]}).status_code == 404
