"""KnowledgeService behavior."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from threading import Barrier

import pytest

from app.kernel.artifacts import OpContext, write_context
from app.learning.grading import Verdict, grade_closed
from app.learning.models import ErrorCause, Grade, KnowledgeKind, MasterySource, QuestionType
from app.learning.service import (
    AnswerInput,
    DuplicateQuestionError,
    InvalidInputError,
    KnowledgeService,
    PointNotFoundError,
    SubmissionConflictError,
)
from app.learning.store import KnowledgeStoreError
from tests.learning.conftest import commit_import

START = datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc)


def both_backends(test):
    test.both_backends = True
    return test


def pytest_generate_tests(metafunc):
    """Service rules are backend-neutral; `@both_backends` covers the main flow, concurrency and SQL-specific paths."""
    if "store" in metafunc.fixturenames:
        backends = ["sqlalchemy", "data_api"] if getattr(metafunc.function, "both_backends", False) else ["sqlalchemy"]
        metafunc.definition.add_marker(pytest.mark.parametrize("store", backends, indirect=True))


class Clock:
    def __init__(self) -> None:
        self.now = START

    def __call__(self) -> datetime:
        return self.now

    def advance(self, **delta: float) -> None:
        self.now += timedelta(**delta)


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


def choice(stem: str = "Which method follows the negative gradient?", **overrides) -> AnswerInput:
    fields = {
        "question_type": QuestionType.CHOICE,
        "stem": stem,
        "expected_answer": "B",
        "user_answer": "B",
    }
    fields.update(overrides)
    if "verdict" not in fields:
        fields["verdict"] = grade_closed(fields["question_type"], fields["user_answer"], fields["expected_answer"])
    return AnswerInput(**fields)


def new_point(service, user, term="Gradient descent", **kwargs):
    view, _ = service.create_point(user, term=term, **kwargs)
    return view.point.id


# --- points ---


def test_new_point_starts_unmastered_and_needs_attention(service, user):
    view, created = service.create_point(user, term="  Gradient   descent ", kind=KnowledgeKind.CONCEPT)

    assert created is True
    assert view.point.term == "Gradient descent"
    assert (view.point.mastery, view.needs_attention) == (0, True)


def test_create_retry_keeps_the_original_source_note(service, user):
    point_id = new_point(service, user, source_task_id="first")

    view, created = service.create_point(user, term="Gradient descent", source_task_id="second")

    assert not created
    assert (view.point.id, view.point.source_task_id) == (point_id, "first")


@both_backends
def test_merge_fills_only_a_missing_source_note(service, user):
    for term, target_note, expected in (("Gradient descent", None, "source"), ("Momentum", "target", "target")):
        target, _ = service.create_point(user, term=term, source_task_id=target_note)
        source_id = new_point(service, user, term=f"{term} duplicate", source_task_id="source")

        merged = service.merge_points(user, target.point.id, source_id).view

        assert merged.point.source_task_id == expected
        assert merged.point.version == target.point.version
        assert service.get_point(user, target.point.id).view.point.source_task_id == expected


def test_another_users_point_is_not_found(service, user, other_user):
    point_id = new_point(service, user)

    with pytest.raises(PointNotFoundError):
        service.get_point(other_user, point_id)
    with pytest.raises(PointNotFoundError):
        service.record_answer(other_user, point_id, choice())
    with pytest.raises(PointNotFoundError):
        service.mark_mastered(other_user, point_id)
    with pytest.raises(PointNotFoundError):
        service.reset(other_user, point_id)
    with pytest.raises(PointNotFoundError):
        service.delete_point(other_user, point_id)
    assert service.list_points(other_user) == []


def test_point_edits_imports_and_answers_capture_the_current_writer(service, user):
    author = OpContext("user", user)
    editor = OpContext("run", "tutor", "run-1")
    with write_context(author):
        point, _ = service.create_point(user, term="Gradient descent")
        assert point.point.writer == author
        commit_import(service, user, "course", b"Momentum,Definition\n")
        assert [view.point.writer for view in service.list_points(user)] == [author, author]
    point_id = point.point.id
    with write_context(editor):
        service.update_point(user, point_id, base_version=point.point.version, definition="Edited")
        service.record_answer(user, point_id, choice())

    detail = service.get_point(user, point_id)
    assert detail.view.point.writer == editor
    assert detail.answers[0].record.writer == editor
    revised = service.update_point(user, point_id, base_version=detail.view.point.version, definition="Revised")
    assert revised.view.point.writer is None
    assert service.record_answer(user, point_id, choice("Another question?")).answer.writer is None


# --- submissions ---


@both_backends
def test_repeated_submission_returns_the_original_answer_and_current_point(service, user, clock):
    point_id = new_point(service, user)
    writer = OpContext("run", "tutor")
    with write_context(writer):
        first = service.submit_answer(user, point_id, "attempt", choice())
    clock.advance(hours=8)
    version = service.get_point(user, point_id).view.point.version
    service.update_point(user, point_id, base_version=version, definition="Revised")
    repeated = service.submit_answer(user, point_id, "attempt", choice())

    assert first.created and not repeated.created
    assert first.answer.record.writer == writer
    assert repeated.answer == first.answer
    assert repeated.view.point.definition == "Revised"
    assert repeated.view.point.mastery == first.view.point.mastery == 50
    assert service.get_point(user, point_id).answers == [first.answer]
    with pytest.raises(DuplicateQuestionError):
        service.submit_answer(user, point_id, "another-attempt", choice())


def test_submission_id_can_only_repeat_the_same_answer(service, user):
    point_id = new_point(service, user)
    other = new_point(service, user, term="Momentum")
    data = choice(user_answer="A")
    first = service.submit_answer(user, point_id, "attempt", data)
    for target, changed in [
        (other, data),
        (point_id, replace(data, stem="Another question?")),
        (point_id, replace(data, question_type=QuestionType.OPEN)),
        (point_id, replace(data, user_answer="C")),
        (point_id, replace(data, verdict=Verdict(True, "match"))),
        (point_id, replace(data, error_cause=ErrorCause.MISUNDERSTANDING)),
    ]:
        with pytest.raises(SubmissionConflictError, match="This submission id was already used for another answer"):
            service.submit_answer(user, target, "attempt", changed)
    assert service.get_point(user, point_id).answers == [first.answer]
    assert service.get_point(user, other).answers == []


def test_users_have_independent_submission_ids(service, user, other_user):
    first = service.submit_answer(user, new_point(service, user), "attempt", choice())
    second = service.submit_answer(other_user, new_point(service, other_user), "attempt", choice())
    assert first.created and second.created
    assert first.answer.record.id != second.answer.record.id


@both_backends
def test_concurrent_submissions_record_one_answer(service, user, monkeypatch):
    point_id = new_point(service, user)
    data = choice()
    both_read_missing = Barrier(2, timeout=20)
    record = service.record_answer

    def together(*args, **kwargs):
        both_read_missing.wait()
        return record(*args, **kwargs)

    monkeypatch.setattr(service, "record_answer", together)
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: service.submit_answer(user, point_id, "attempt", data), range(2)))

    assert sorted(result.created for result in results) == [False, True]
    assert results[0].answer == results[1].answer
    assert service.get_point(user, point_id).answers == [results[0].answer]


def test_submission_recovers_a_store_failure_after_commit(service, user, monkeypatch):
    point_id = new_point(service, user)
    record = service.record_answer

    def interrupted(*args, **kwargs):
        record(*args, **kwargs)
        raise KnowledgeStoreError("Connection lost")

    monkeypatch.setattr(service, "record_answer", interrupted)
    recovered = service.submit_answer(user, point_id, "attempt", choice())

    assert not recovered.created
    assert service.get_point(user, point_id).answers == [recovered.answer]


# --- answers and mastery ---


@both_backends
def test_first_correct_answer_gives_fifty_percent_and_schedules_a_review(service, user, clock):
    point_id = new_point(service, user)

    outcome = service.record_answer(user, point_id, choice())

    point = outcome.view.point
    assert point.mastery == 50
    assert point.mastery_source is MasterySource.COMPUTED
    assert (point.review_step, point.next_review_at) == (0, START + timedelta(days=3))
    assert outcome.view.needs_attention is True
    assert outcome.answer.correct is True
    assert outcome.answer.grade is Grade.GOOD


def test_second_answer_inside_six_hours_adds_no_mastery_and_keeps_the_schedule(service, user, clock):
    point_id = new_point(service, user)
    service.record_answer(user, point_id, choice("First question?"))
    clock.advance(hours=2)

    outcome = service.record_answer(user, point_id, choice("Second question?"))

    assert outcome.view.point.mastery == 50
    assert outcome.view.point.review_step == 0
    assert outcome.view.point.next_review_at == START + timedelta(days=3)


def test_spaced_correct_answers_master_the_point_and_a_wrong_one_restarts_the_schedule(service, user, clock):
    point_id = new_point(service, user)
    results = []
    for index in range(3):
        results.append(service.record_answer(user, point_id, choice(f"Question {index}?")).view)
        clock.advance(hours=7)

    assert [view.point.mastery for view in results] == [50, 80, 100]
    assert results[-1].needs_attention is False
    assert results[-1].point.review_step == 2

    outcome = service.record_answer(
        user,
        point_id,
        choice("Question 3?", user_answer="A", error_cause=ErrorCause.MISUNDERSTANDING),
    )

    assert outcome.answer.correct is False
    assert outcome.answer.grade is Grade.AGAIN
    assert outcome.answer.error_cause is ErrorCause.MISUNDERSTANDING
    assert outcome.view.point.mastery < 100
    assert outcome.view.needs_attention is True
    assert outcome.view.point.review_step == 0


def test_error_cause_is_only_for_wrong_answers(service, user):
    point_id = new_point(service, user)

    with pytest.raises(InvalidInputError):
        service.record_answer(user, point_id, choice(error_cause=ErrorCause.APPLICATION_ERROR))

    assert service.get_point(user, point_id).answers == []


def test_the_servers_verdict_on_an_open_answer_is_the_evidence(service, user):
    point_id = new_point(service, user)
    open_question = {"question_type": QuestionType.OPEN, "expected_answer": "ref", "user_answer": "It follows ..."}

    right = service.record_answer(
        user, point_id, choice("Explain descent.", **open_question, verdict=Verdict(True, "model_judgement"))
    )
    wrong = service.record_answer(
        user, point_id, choice("Explain momentum.", **open_question, verdict=Verdict(False, "model_judgement"))
    )

    assert (right.answer.correct, right.answer.grade) == (True, Grade.GOOD)
    assert (wrong.answer.correct, wrong.answer.grade) == (False, Grade.AGAIN)
    assert (right.previous_mastery, wrong.previous_mastery) == (0, right.view.point.mastery)


def test_the_answer_keeps_the_source_of_its_question(service, user):
    point_id = new_point(service, user)

    answer = service.record_answer(
        user,
        point_id,
        choice(task_id="task-1", source_sentence="Gradient descent.", source_start=7, source_end=24),
    ).answer

    assert (answer.task_id, answer.source_sentence) == ("task-1", "Gradient descent.")
    assert (answer.source_start, answer.source_end) == (7, 24)


def test_detail_lists_the_evidence(service, user, clock):
    point_id = new_point(service, user)
    service.record_answer(user, point_id, choice("Q1?", user_answer="A", error_cause=ErrorCause.STRUCTURAL_GAP))
    clock.advance(hours=8)
    service.record_answer(user, point_id, choice("Q2?"))

    detail = service.get_point(user, point_id)

    assert [(item.record.stem, item.record.correct) for item in detail.answers] == [("Q1?", False), ("Q2?", True)]
    assert all(item.counts_toward_mastery for item in detail.answers)


def test_only_a_correctly_answered_question_is_closed_to_restating_until_a_reset(service, user, clock):
    point_id = new_point(service, user)
    service.record_answer(user, point_id, choice("What does gradient descent minimize?", user_answer="A"))
    clock.advance(hours=8)
    assert service.record_answer(user, point_id, choice("What does gradient descent minimize?")).answer.correct
    mastery = service.get_point(user, point_id).view.point.mastery
    clock.advance(hours=8)

    with pytest.raises(DuplicateQuestionError):
        service.record_answer(user, point_id, choice("  what does GRADIENT descent minimize ？ "))

    detail = service.get_point(user, point_id)
    assert len(detail.answers) == 2
    assert detail.view.point.mastery == mastery

    service.reset(user, point_id)
    clock.advance(minutes=1)
    again = service.record_answer(user, point_id, choice("What does gradient descent minimize?"))
    assert again.view.point.mastery == 50


# --- manual overrides ---


def test_manual_mastery_hides_the_highlight_until_the_review_is_due(service, user, clock):
    point_id = new_point(service, user)

    view, _ = service.mark_mastered(user, point_id)

    assert (view.point.mastery, view.point.mastery_source) == (100, MasterySource.MANUAL)
    assert view.needs_attention is False
    assert view.point.next_review_at == START + timedelta(days=7)
    clock.advance(days=7)
    [due] = service.list_points(user)
    assert due.needs_attention is True


def test_a_correct_answer_keeps_manual_mastery_and_a_wrong_one_recomputes_it(service, user, clock):
    point_id = new_point(service, user)
    service.mark_mastered(user, point_id)
    clock.advance(hours=7)

    kept = service.record_answer(user, point_id, choice("Q1?"))
    assert (kept.view.point.mastery, kept.view.point.mastery_source) == (100, MasterySource.MANUAL)

    clock.advance(hours=7)
    dropped = service.record_answer(user, point_id, choice("Q2?", user_answer="A"))
    assert dropped.view.point.mastery_source is MasterySource.COMPUTED
    assert dropped.view.point.mastery < 100


def test_reset_marks_unmastered_and_ignores_earlier_answers(service, user, clock):
    point_id = new_point(service, user)
    for index in range(3):
        service.record_answer(user, point_id, choice(f"Q{index}?"))
        clock.advance(hours=7)
    assert service.get_point(user, point_id).view.point.mastery == 100

    view, _ = service.reset(user, point_id)
    assert (view.point.mastery, view.needs_attention) == (0, True)
    assert (view.point.review_step, view.point.next_review_at) == (-1, None)

    clock.advance(minutes=1)
    outcome = service.record_answer(user, point_id, choice("Fresh question?"))

    assert outcome.view.point.mastery == 50
    detail = service.get_point(user, point_id)
    assert [item.counts_toward_mastery for item in detail.answers] == [False, False, False, True]


def test_undo_restores_answer_based_mastery_and_schedule(service, user, clock):
    point_id = new_point(service, user)
    clock.advance(microseconds=123456)
    service.reset(user, point_id)
    clock.advance(minutes=1)
    before = service.record_answer(user, point_id, choice()).view.point
    clock.advance(minutes=1)
    changed, undo = service.reset(user, point_id)

    restored = service.undo_mastery(user, point_id, undo).point

    assert changed.point.mastery != before.mastery
    assert restored == replace(before, updated_at=restored.updated_at)
    detail = service.get_point(user, point_id)
    assert detail.view.point == restored
    assert detail.answers[0].counts_toward_mastery


# --- matching ---


def test_match_text_finds_the_users_points_with_offsets_and_attention(service, user, other_user):
    descent = new_point(service, user, "Gradient descent")
    mastered = new_point(service, user, "Learning rate")
    service.mark_mastered(user, mastered)
    new_point(service, other_user, "Backpropagation")
    text = "Gradient descent uses a Learning rate; backpropagation is unrelated, gradient descent again."

    matches = service.match_text(user, text).matches

    assert [match.view.point.id for match in matches] == [descent, mastered]
    first, second = matches
    assert [text[start:end] for start, end in first.occurrences] == ["Gradient descent", "gradient descent"]
    assert [text[start:end] for start, end in second.occurrences] == ["Learning rate"]
    assert (first.view.needs_attention, second.view.needs_attention) == (True, False)


def test_match_offsets_count_utf16_code_units(service, user):
    new_point(service, user, "Gradient descent")
    text = "😀 𝑥 Gradient descent and 😀 gradient descent"

    first, second = service.match_text(user, text).matches[0].occurrences

    # Each astral character takes two UTF-16 units in the browser.
    utf16 = text.encode("utf-16-le")
    assert utf16[first[0] * 2 : first[1] * 2].decode("utf-16-le") == "Gradient descent"
    assert utf16[second[0] * 2 : second[1] * 2].decode("utf-16-le") == "gradient descent"


def test_detail_shows_the_newest_answers_and_flags_truncation(service, user, clock, monkeypatch):
    monkeypatch.setattr("app.learning.service.ANSWER_PAGE_LIMIT", 2)
    point_id = new_point(service, user)
    for number in range(3):
        service.record_answer(user, point_id, choice(f"Q{number}?"))
        clock.advance(hours=8)

    detail = service.get_point(user, point_id)

    assert [item.record.stem for item in detail.answers] == ["Q1?", "Q2?"]
    assert detail.answers_truncated is True


@both_backends
def test_restatement_is_rejected_beyond_the_bounded_history(service, user, clock, monkeypatch):
    monkeypatch.setattr("app.learning.service.EVIDENCE_LIMIT", 2)
    point_id = new_point(service, user)
    service.record_answer(user, point_id, choice("First?"))
    for number in range(4):
        clock.advance(hours=8)
        service.record_answer(user, point_id, choice(f"Later {number}?"))
    clock.advance(hours=8)

    with pytest.raises(DuplicateQuestionError):
        service.record_answer(user, point_id, choice("First?"))


def test_voiding_an_answer_recomputes_mastery_from_remaining_evidence(service, user, clock):
    point = new_point(service, user)
    first = service.record_answer(user, point, choice())
    clock.advance(days=7)
    second = service.record_answer(user, point, choice(stem="Second question"))
    assert second.view.point.mastery == 80

    view, changed = service.void_answer(user, point, first.answer.id)

    assert changed is True
    assert view.point.mastery == 50
    detail = service.get_point(user, point)
    by_id = {item.record.id: item for item in detail.answers}
    assert by_id[first.answer.id].counts_toward_mastery is False
    assert by_id[second.answer.id].counts_toward_mastery is True
    repeated, changed_again = service.void_answer(user, point, first.answer.id)
    assert changed_again is False
    assert repeated.point.mastery == 50
