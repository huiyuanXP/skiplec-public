"""Contract every QuizStore backend (SQLAlchemy, Data API) must satisfy, and the settlement an
answer writes through `KnowledgeStore.record_answer(close=...)`."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from threading import Barrier

import pytest
from sqlalchemy import text

from app.core.config import settings
from app.core.db import engine
from app.learning.chapters import MAX_CHAPTERS, note_chapters
from app.learning.completion import QuizResult
from app.learning.models import ErrorCause, KnowledgePoint, QuestionType
from app.learning.quiz_placement import chapter_place, placed_at
from app.learning.quiz_store import (
    ChapterMark,
    ChapterPlace,
    ChoiceOption,
    ExampleStep,
    QuestionSettledError,
    QuizQuestion,
    QuizSet,
    QuizStage,
    QuizStore,
    Settlement,
    WorkedExample,
)
from app.learning.relations import RelationChange
from app.learning.store import AnswerHistory, KnowledgeStore, PointState, QuestionClose
from app.notes.trash_store import TrashStore
from app.persistence import task_jobs
from app.persistence.knowledge_points import DataApiKnowledgeStore
from app.persistence.locking import named_lock
from app.persistence.quiz import encode_outline
from tests.learning.test_store_contract import answers_of, make_answer, make_point, record

NOW = datetime(2026, 12, 1, 9, 0, 0, 123456, tzinfo=timezone.utc)
# Note ids are UUID-shaped, which the Data API would bind as `uuid` without a cast.
TASK = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
OTHER_TASK = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"


def make_question(set_id: str, task_id: str = TASK, position: int = 0, **overrides) -> QuizQuestion:
    fields = {
        "id": str(uuid.uuid4()),
        "set_id": set_id,
        "task_id": task_id,
        "position": position,
        "stage": QuizStage.COMPLETION,
        "question_type": QuestionType.CHOICE,
        "stem": "Which step is missing?",
        "options": (ChoiceOption("A", "Take the gradient"), ChoiceOption("B", "Stop")),
        "expected_answer": "A",
        "decimals": None,
        "tolerance": None,
        "explanation": "The update needs a direction.",
        "key_points": (),
        "source_sentence": "Gradient descent follows the negative gradient.",
        "source_start": 3,
        "source_end": 50,
        "point_id": None,
    }
    fields.update(overrides)
    return QuizQuestion(**fields)


def make_set(
    *,
    task: str = TASK,
    chapter: int | None = 0,
    questions: int | tuple[QuizQuestion, ...] = 1,
    minutes: int = 0,
    **overrides,
) -> QuizSet:
    """A set of `questions` generated questions, or of the given ones (pass `id` to match their `set_id`)."""
    set_id = overrides.get("id") or str(uuid.uuid4())
    if isinstance(questions, int):
        questions = tuple(make_question(set_id, task, position) for position in range(questions))
    fields = {
        "id": set_id,
        "task_id": task,
        "chapter_index": chapter,
        "chapter_title": "Descent",
        "chapter_digest": "d" * 64,
        "placed_title": "Descent",
        "placed_digest": "p" * 64,
        "placed_outline": (ChapterMark("Descent", "p" * 64),),
        "example": None,
        "dropped": 0,
        "model": "test-model",
        "created_at": NOW + timedelta(minutes=minutes),
        "questions": questions,
    }
    fields.update(overrides)
    return QuizSet(**fields)


def answered(correct: bool = True, **overrides) -> Settlement:
    fields = {"answered_at": NOW, "user_answer": "A" if correct else "B", "correct": correct, "reason": "match"}
    fields.update(overrides)
    return Settlement(**fields)


REVEALED = Settlement(revealed_at=NOW)


def set_ids(quiz_store, user: str, task: str = TASK) -> list[str]:
    return [quiz.id for quiz in quiz_store.list_sets(user, task)]


def add(quiz_store, user: str, **options) -> QuizSet:
    quiz = make_set(**options)
    quiz_store.add_set(user, quiz)
    return quiz


def close_first(quiz_store, user: str, quiz: QuizSet, settlement: Settlement | None = None) -> None:
    assert quiz_store.settle(user, quiz.questions[0].id, settlement or answered())


# --- round trip and ownership ---


def test_a_stored_set_returns_every_field(store, quiz_store, users):
    user, _ = users
    point, _ = make_point(store, user)
    set_id = str(uuid.uuid4())
    numeric = make_question(
        set_id,
        position=0,
        question_type=QuestionType.NUMERIC,
        stage=QuizStage.VARIATION,
        stem="求损失 📉 是多少? 'quoted' \"double\" \\ back",
        options=(),
        expected_answer="3.50 m/s",
        decimals=2,
        tolerance=Decimal("0.0000000000000000001"),
        point_id=point.id,
        settlement=Settlement(
            answered_at=NOW + timedelta(seconds=1),
            user_answer="3 km 🚀",
            correct=False,
            reason="unit_mismatch",
            error_cause=ErrorCause.APPLICATION_ERROR,
            feedback="单位不同。",
        ),
    )
    open_question = make_question(
        set_id,
        position=1,
        question_type=QuestionType.OPEN,
        options=(),
        expected_answer=TASK,
        tolerance=Decimal("1.50"),
        key_points=("方向", "步长 η", TASK),
        settlement=Settlement(revealed_at=NOW),
    )
    choice = make_question(set_id, position=2, options=(ChoiceOption("A", "负梯度 ✅"), ChoiceOption("B", TASK)))
    quiz = make_set(
        chapter=None,
        id=set_id,
        chapter_title="梯度下降 🧭",
        placed_title="已归章节 🧭",
        placed_digest="p" * 64,
        placed_outline=(
            ChapterMark("梯度下降 🧭", "a" * 64),
            ChapterMark('第二章 "引号" 📚', "b" * 64),
            ChapterMark("第三章 '单引号'", "c" * 64),
        ),
        example=WorkedExample("例题", (ExampleStep("求导", "得到方向"), ExampleStep("更新", "走一步")), "x = 1", "原句。"),
        dropped=2,
        questions=(numeric, open_question, choice),
    )

    quiz_store.add_set(user, quiz)

    assert quiz_store.list_sets(user, TASK) == [quiz]
    stored = quiz_store.get_question(user, numeric.id)
    assert stored == numeric
    assert str(stored.tolerance) == "1E-19"
    assert str(quiz_store.get_question(user, open_question.id).tolerance) == "1.50"


def test_sets_come_newest_first_with_questions_in_order_across_pages(quiz_store, users, monkeypatch):
    monkeypatch.setattr("app.persistence.quiz.SET_PAGE_SIZE", 3)
    monkeypatch.setattr("app.persistence.quiz.QUESTION_SET_BATCH", 2)
    user, _ = users
    quizzes = [add(quiz_store, user, chapter=index, questions=2, minutes=index) for index in range(5)]

    assert quiz_store.list_sets(user, TASK) == list(reversed(quizzes))


def test_another_user_sees_and_changes_nothing(store, quiz_store, users):
    user, stranger = users
    quiz = add(quiz_store, user)
    question = quiz.questions[0]

    assert quiz_store.list_sets(stranger, TASK) == []
    assert quiz_store.get_question(stranger, question.id) is None
    assert quiz_store.settle(stranger, question.id, answered()) is False
    quiz_store.place_sets(
        stranger, {quiz.id: ChapterPlace(7, "Seven", "7" * 64, (ChapterMark("Seven", "7" * 64),))}
    )
    quiz_store.delete_note(stranger, TASK)
    add(quiz_store, stranger)

    assert quiz_store.list_sets(user, TASK) == [quiz]
    close_first(quiz_store, user, quiz)
    assert quiz_store.chapter_results(stranger, [TASK]) == {}


def test_an_unknown_question_is_absent(quiz_store, users):
    for question_id in ("8a2f4c1e-6b3d-4f7a-9c5e-1d2b3a4c5d6e", "not-a-question"):
        assert quiz_store.get_question(users[0], question_id) is None
        assert quiz_store.settle(users[0], question_id, answered()) is False


def test_a_question_keeps_its_point_only_while_the_user_has_the_row(store, quiz_store, users):
    user, stranger = users
    live, _ = make_point(store, user)
    trashed, _ = make_point(store, user, "Trashed")
    merged, _ = make_point(store, user, "Merged")
    theirs, _ = make_point(store, stranger)
    assert store.delete_point(user, trashed.id)
    assert store.merge_points(user, live.id, merged.id, lambda _locked: RelationChange()) is not None
    named = (live.id, trashed.id, merged.id, theirs.id, str(uuid.uuid4()), None)
    set_id = str(uuid.uuid4())
    quiz = make_set(
        id=set_id,
        questions=tuple(make_question(set_id, position=n, point_id=point) for n, point in enumerate(named)),
    )

    stored = quiz_store.add_set(user, quiz)

    assert [question.point_id for question in stored.questions] == [live.id, trashed.id, None, None, None, None]
    assert quiz_store.list_sets(user, TASK) == [stored]


# --- replacing sets ---


def test_a_new_set_keeps_only_the_newest_answered_set_of_its_chapter(quiz_store, users):
    user, stranger = users
    old = add(quiz_store, user, minutes=0)
    close_first(quiz_store, user, old)
    newest_answered = add(quiz_store, user, minutes=1)
    close_first(quiz_store, user, newest_answered)
    revealed_only = add(quiz_store, user, minutes=2)
    close_first(quiz_store, user, revealed_only, REVEALED)
    elsewhere = [
        add(quiz_store, user, chapter=1),
        add(quiz_store, user, chapter=None),
    ]
    other_note = add(quiz_store, user, task=OTHER_TASK)
    theirs = add(quiz_store, stranger)

    fresh = add(quiz_store, user, minutes=3)

    assert set(set_ids(quiz_store, user)) == {fresh.id, newest_answered.id, *(quiz.id for quiz in elsewhere)}
    assert quiz_store.get_question(user, old.questions[0].id) is None
    assert quiz_store.get_question(user, revealed_only.questions[0].id) is None
    assert set_ids(quiz_store, user, OTHER_TASK) == [other_note.id]
    assert set_ids(quiz_store, stranger) == [theirs.id]


def test_place_sets_moves_and_unplaces_the_named_sets(quiz_store, users):
    user, stranger = users
    moved = add(quiz_store, user, chapter=0)
    unplaced = add(quiz_store, user, chapter=1, minutes=1)
    kept = add(quiz_store, user, chapter=2, minutes=2)
    new_place = ChapterPlace(
        5,
        "Chapter Five",
        "e" * 64,
        (ChapterMark("Chapter Four", "d" * 64), ChapterMark("Chapter Five", "e" * 64)),
    )
    no_place = ChapterPlace(None, "Gone", "f" * 64, (ChapterMark("Gone", "f" * 64),))

    quiz_store.place_sets(user, {moved.id: new_place, unplaced.id: no_place})
    quiz_store.place_sets(
        stranger, {kept.id: ChapterPlace(9, "Hijacked", "a" * 64, (ChapterMark("Hijacked", "a" * 64),))}
    )
    quiz_store.place_sets(user, {})

    stored = {quiz.id: quiz for quiz in quiz_store.list_sets(user, TASK)}
    assert stored == {
        moved.id: placed_at(moved, new_place),
        unplaced.id: placed_at(unplaced, no_place),
        kept.id: kept,
    }


def test_the_writes_and_the_listing_join_the_named_lock_transaction(quiz_store, users, monkeypatch):
    user, _ = users
    if type(quiz_store).__name__ == "DataApiQuizStore":
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        monkeypatch.setattr(task_jobs, "_database", lambda: quiz_store._database)
    existing = add(quiz_store, user, chapter=1)

    with pytest.raises(RuntimeError, match="abandon"):
        with named_lock(f"quiz-test:{uuid.uuid4().hex}", timeout=5):
            fresh = add(quiz_store, user)
            moved_to = ChapterPlace(4, "Four", "4" * 64, (ChapterMark("Four", "4" * 64),))
            quiz_store.place_sets(user, {existing.id: moved_to})
            # Uncommitted writes are visible only on the lock's own connection.
            assert {quiz.id: quiz for quiz in quiz_store.list_sets(user, TASK)} == {
                existing.id: placed_at(existing, moved_to),
                fresh.id: fresh,
            }
            raise RuntimeError("abandon")

    assert quiz_store.list_sets(user, TASK) == [existing]


# --- settling ---


@pytest.mark.parametrize("first", [answered(), REVEALED], ids=["answered", "revealed"])
def test_a_question_is_settled_once(quiz_store, users, first):
    question = add(quiz_store, users[0]).questions[0]

    assert quiz_store.settle(users[0], question.id, first) is True
    for again in (answered(False), REVEALED):
        assert quiz_store.settle(users[0], question.id, again) is False

    assert quiz_store.get_question(users[0], question.id).settlement == first


def test_concurrent_settlements_let_exactly_one_through(quiz_store, users):
    question = add(quiz_store, users[0]).questions[0]
    attempts = [answered(user_answer=str(number)) for number in range(4)]
    barrier = Barrier(len(attempts))

    def settle(settlement: Settlement) -> bool:
        barrier.wait(timeout=10)
        return quiz_store.settle(users[0], question.id, settlement)

    with ThreadPoolExecutor(len(attempts)) as pool:
        outcomes = list(pool.map(settle, attempts))

    assert sorted(outcomes) == [False, False, False, True]
    assert quiz_store.get_question(users[0], question.id).settlement == attempts[outcomes.index(True)]


# --- an answer as evidence ---


def question_on_a_point(
    store: KnowledgeStore, quiz_store: QuizStore, user: str, *, minutes: int = 0
) -> tuple[KnowledgePoint, QuizQuestion]:
    point, _ = make_point(store, user)
    set_id = str(uuid.uuid4())
    quiz = make_set(id=set_id, minutes=minutes, questions=(make_question(set_id, point_id=point.id),))
    quiz_store.add_set(user, quiz)
    return point, quiz.questions[0]


def test_an_answer_writes_the_evidence_and_closes_its_question(store, quiz_store, users):
    user, _ = users
    point, question = question_on_a_point(store, quiz_store, user)
    evidence = make_answer(point.id, user, correct=False, error_cause=ErrorCause.MISUNDERSTANDING)
    settlement = answered(False, error_cause=ErrorCause.MISUNDERSTANDING, feedback="Check the sign.")

    record(store, user, evidence, close=QuestionClose(question.id, settlement))

    assert [answer.id for answer in answers_of(store, user, point.id)] == [evidence.id]
    assert quiz_store.get_question(user, question.id) == replace(question, settlement=settlement, answer_id=evidence.id)


@pytest.mark.parametrize("earlier", [answered(), REVEALED], ids=["answered", "revealed"])
def test_an_answer_to_a_settled_question_writes_nothing(store, quiz_store, users, earlier):
    user, _ = users
    point, question = question_on_a_point(store, quiz_store, user)
    assert quiz_store.settle(user, question.id, earlier)

    with pytest.raises(QuestionSettledError):
        record(store, user, make_answer(point.id, user), close=QuestionClose(question.id, answered(False)))

    assert answers_of(store, user, point.id) == []
    assert store.get_point(user, point.id) == point
    assert quiz_store.get_question(user, question.id).settlement == earlier


def test_an_answer_cannot_close_another_users_question(store, quiz_store, users):
    user, stranger = users
    _, question = question_on_a_point(store, quiz_store, user)
    mine, _ = make_point(store, stranger)

    with pytest.raises(QuestionSettledError):
        record(store, stranger, make_answer(mine.id, stranger), close=QuestionClose(question.id, answered()))

    assert answers_of(store, stranger, mine.id) == []
    assert quiz_store.get_question(user, question.id) == question


# --- chapter results ---


def test_chapter_results_count_the_newest_set_with_an_answer(quiz_store, users):
    user, _ = users
    old = add(quiz_store, user, questions=3)
    for question, settlement in zip(old.questions, (answered(), answered(False), REVEALED), strict=True):
        assert quiz_store.settle(user, question.id, settlement)
    unanswered = add(quiz_store, user, questions=2, minutes=1)
    homeless = add(quiz_store, user, chapter=None, minutes=2)
    close_first(quiz_store, user, homeless)
    revealed = add(quiz_store, user, chapter=1)
    close_first(quiz_store, user, revealed, REVEALED)
    elsewhere = add(quiz_store, user, task=OTHER_TASK, chapter=2)
    close_first(quiz_store, user, elsewhere)

    results = quiz_store.chapter_results(user, [TASK, OTHER_TASK, "unopened"])

    assert results == {TASK: {0: QuizResult(1, 2)}, OTHER_TASK: {2: QuizResult(1, 1)}}

    close_first(quiz_store, user, unanswered, answered(False))
    assert quiz_store.chapter_results(user, [TASK]) == {TASK: {0: QuizResult(0, 1)}}
    assert quiz_store.chapter_results(user, []) == {}


def test_chapter_results_cover_more_notes_than_one_query_holds(quiz_store, users, monkeypatch):
    monkeypatch.setattr("app.persistence.quiz.RESULT_TASK_BATCH", 2)
    user, _ = users
    tasks = [f"task-{number}" for number in range(3)]
    for task in tasks:
        close_first(quiz_store, user, add(quiz_store, user, task=task))

    results = quiz_store.chapter_results(user, tasks)

    assert results == {task: {0: QuizResult(1, 1)} for task in tasks}


def test_voided_evidence_leaves_the_count_and_an_emptied_set_gives_way(store, quiz_store, users):
    user, _ = users
    older = add(quiz_store, user)
    close_first(quiz_store, user, older, answered(False))
    point, _ = make_point(store, user)
    set_id = str(uuid.uuid4())
    newer = make_set(
        id=set_id,
        minutes=1,
        questions=tuple(make_question(set_id, position=position, point_id=point.id) for position in range(2)),
    )
    quiz_store.add_set(user, newer)
    evidence = []
    for question in newer.questions:
        evidence.append(make_answer(point.id, user, fingerprint=f"restates-{question.position}"))
        record(store, user, evidence[-1], close=QuestionClose(question.id, answered()))
    assert quiz_store.chapter_results(user, [TASK]) == {TASK: {0: QuizResult(2, 2)}}

    def void(answer_id: str) -> None:
        store.void_answer(user, point.id, answer_id, NOW, lambda current, history: _state_of(current))

    void(evidence[0].id)
    assert quiz_store.chapter_results(user, [TASK]) == {TASK: {0: QuizResult(1, 1)}}
    void(evidence[1].id)
    assert quiz_store.chapter_results(user, [TASK]) == {TASK: {0: QuizResult(0, 1)}}


def test_voided_quiz_stays_out_of_results_after_point_purge(
    store: KnowledgeStore, quiz_store: QuizStore, users: tuple[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    user, _ = users
    point, question = question_on_a_point(store, quiz_store, user)
    answer = make_answer(point.id, user)
    record(store, user, answer, close=QuestionClose(question.id, answered()))
    assert quiz_store.chapter_results(user, [TASK]) == {TASK: {0: QuizResult(1, 1)}}

    for when in (NOW, NOW + timedelta(hours=1)):
        store.void_answer(user, point.id, answer.id, when, lambda current, _: _state_of(current))
    assert quiz_store.chapter_results(user, [TASK]) == {}
    assert store.delete_point(user, point.id)
    assert quiz_store.chapter_results(user, [TASK]) == {}
    database = engine
    if isinstance(store, DataApiKnowledgeStore):
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        monkeypatch.setattr(task_jobs, "_database", lambda: store._database)
        database = store._database._engine
    assert TrashStore().delete_container(user, "knowledge_point", point.id)

    stored = quiz_store.get_question(user, question.id)
    assert stored is not None and stored.answer_id is None and stored.point_id is None
    assert quiz_store.chapter_results(user, [TASK]) == {}
    with database.connect() as connection:
        stamp = connection.execute(
            text("SELECT voided_at FROM quiz_questions WHERE id = :id"), {"id": question.id}
        ).scalar_one()
    assert (stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)) == NOW


def test_void_decision_failure_preserves_evidence_and_score(
    store: KnowledgeStore, quiz_store: QuizStore, users: tuple[str, str]
) -> None:
    user, _ = users
    point, question = question_on_a_point(store, quiz_store, user)
    answer = make_answer(point.id, user)
    record(store, user, answer, close=QuestionClose(question.id, answered()))

    def refuse(_point: KnowledgePoint, _history: AnswerHistory) -> PointState:
        raise LookupError("abandon")

    with pytest.raises(LookupError, match="abandon"):
        store.void_answer(user, point.id, answer.id, NOW, refuse)

    assert answers_of(store, user, point.id)[0].voided_at is None
    assert quiz_store.chapter_results(user, [TASK]) == {TASK: {0: QuizResult(1, 1)}}


def test_replacing_a_fully_voided_set_keeps_the_set_that_scores(
    store: KnowledgeStore, quiz_store: QuizStore, users: tuple[str, str]
) -> None:
    user, _ = users
    first = add(quiz_store, user)
    close_first(quiz_store, user, first)
    point, second = question_on_a_point(store, quiz_store, user, minutes=1)
    answer = make_answer(point.id, user, correct=False)
    record(store, user, answer, close=QuestionClose(second.id, answered(False)))
    assert quiz_store.chapter_results(user, [TASK]) == {TASK: {0: QuizResult(0, 1)}}
    store.void_answer(user, point.id, answer.id, NOW, lambda current, _: _state_of(current))
    assert quiz_store.chapter_results(user, [TASK]) == {TASK: {0: QuizResult(1, 1)}}

    third = add(quiz_store, user, minutes=2)

    assert quiz_store.chapter_results(user, [TASK]) == {TASK: {0: QuizResult(1, 1)}}
    assert set_ids(quiz_store, user) == [third.id, first.id]
    assert quiz_store.get_question(user, first.questions[0].id) is not None


def _state_of(point: KnowledgePoint) -> PointState:
    return PointState(point.mastery, point.mastery_source, point.reset_at, point.review_step, point.next_review_at)


# --- deletion ---


def test_delete_note_removes_its_sets_and_leaves_other_notes_and_users(quiz_store, users):
    user, stranger = users
    gone = add(quiz_store, user, questions=2)
    close_first(quiz_store, user, gone)
    add(quiz_store, user, chapter=None)
    kept = add(quiz_store, user, task=OTHER_TASK)
    theirs = add(quiz_store, stranger)

    quiz_store.delete_note(user, TASK)
    quiz_store.delete_note(user, TASK)

    assert quiz_store.list_sets(user, TASK) == []
    assert all(quiz_store.get_question(user, question.id) is None for question in gone.questions)
    assert quiz_store.list_sets(user, OTHER_TASK) == [kept]
    assert quiz_store.list_sets(stranger, TASK) == [theirs]


def test_encoded_outline_size_does_not_grow_with_title_length():
    note = "\n".join(f"## {index}" + "章" * 200 + f"\ntext {index}\n" for index in range(MAX_CHAPTERS))
    chapters = note_chapters(note, "x")
    outline = chapter_place(chapters[0], chapters).outline

    encoded = encode_outline(outline).encode("utf-8")

    assert len(encoded) < 8 * 1024
