"""Progress use cases over the real stores with an in-memory note directory."""

from __future__ import annotations

import json
import threading
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.learning import knowledge_backend
from app.learning.chapters import Chapter, note_chapters
from app.learning.completion import UNVERIFIED_CAP, ProgressStatus, QuizResult, ReviewStatus
from app.learning.grading import grade_closed
from app.learning.legacy_digests import legacy_title
from app.learning.models import Grade, KnowledgeKind, MasterySource, MatchPoint, QuestionType
from app.learning.progress_merge import ReadBatch, chapters_digest, note_digest
from app.learning.progress_routes import UserNotes, get_progress_service
from app.learning.progress_service import (
    MAX_LESSONS,
    RELINK_AFTER,
    ChapterNotFoundError,
    ChaptersChangedError,
    CourseNotFoundError,
    CourseRef,
    LessonRef,
    NoteNotFoundError,
    NoteText,
    ProgressService,
)
from app.learning.progress_store import ChapterRecord, NoteProgressState, ProgressStore, ReadRecord
from app.learning.quiz_backend import get_quiz_store
from app.learning.quiz_placement import chapter_digest, chapter_place, outline_of, placed_at
from app.learning.quiz_service import Learner, QuizService
from app.learning.quiz_store import ChapterMark, ChapterPlace, Outline, QuizSet, QuizStore
from app.learning.service import AnswerInput, KnowledgeService
from app.main import app
from app.notes import note_helpers, note_store
from app.persistence import locking
from app.persistence.quiz import DataApiQuizStore
from app.persistence.reading_progress import DataApiProgressStore
from tests.learning.conftest import MIGRATIONS, SQL_DIRECTORY, scratch_data_api_database
from tests.learning.test_quiz_store_contract import make_set

NOW = datetime(2026, 12, 10, 9, 0, tzinfo=UTC)
COURSE = "c0000000-0000-4000-8000-000000000001"
EMPTY_COURSE = "c0000000-0000-4000-8000-000000000002"

NOTE = """# Virtual memory

Intro mentions the TLB once.

## Paging
The TLB caches translations. A page table maps pages.

## Replacement
LRU evicts the least recently used page.
"""

NOTE_DIGEST = note_digest(NOTE)

THREE_POINTS = """# Memory

## Paging
Alpha caches translations. Beta maps pages. Gamma evicts entries.
"""
THREE_POINTS_DIGEST = note_digest(THREE_POINTS)

ONE_POINT = """# Memory

## Paging
Alpha caches translations.
"""
ONE_POINT_DIGEST = note_digest(ONE_POINT)


def pytest_generate_tests(metafunc):
    """One flow per store, and the tests of transactions, locking, stored timestamps and migrated rows,
    run on both backends; the service behaves the same on the rest."""
    stored = (
        test_a_rejected_first_report_stores_nothing,
        test_marking_complete_with_another_digest_raises_and_writes_nothing,
        test_a_report_after_the_relink_period_refreshes_the_structure,
        test_last_read_tracks_progress_until_a_reset,
        test_a_migrated_row_follows_its_chapters_from_the_history_at_its_link_time,
        test_a_migrated_row_without_history_does_not_place_its_progress_on_a_changed_chapter,
        test_an_old_report_waits_for_the_new_structure_even_with_a_prepended_copy,
        test_refreshes_place_quizzes_in_the_same_order_as_progress,
        test_a_quiz_read_rechecks_both_text_and_sets_after_waiting_for_a_refresh,
    )
    if metafunc.function in stored:
        return
    both = {
        test_the_first_report_links_each_chapter_to_the_points_inside_it: "progress_store",
        test_a_real_answer_verifies_the_chapter: "store",
    }.get(metafunc.function)
    for name in {"progress_store", "store"} & set(metafunc.fixturenames) - {both}:
        metafunc.definition.add_marker(pytest.mark.parametrize(name, ["sqlalchemy"], indirect=True))


def note_of(*chapters: tuple[str, str]) -> str:
    return "\n".join(f"## {title}\n{body}\n" for title, body in chapters)


def match_point(id: str, term: str, mastery: int = 0, *, step: int = -1, due: datetime | None = None, source=MasterySource.COMPUTED):
    return MatchPoint(id, term, term.lower(), KnowledgeKind.CONCEPT, mastery, step, due, source)


@dataclass
class Directory:
    notes: dict[str, NoteText] = field(default_factory=dict)
    placement: dict[str, str | None] = field(default_factory=dict)
    reads: list[str] = field(default_factory=list)
    history: dict[str, list[tuple[datetime, str]]] = field(default_factory=dict)

    def add(self, task_id: str, text: str, title: str | None = None, course: str | None = COURSE) -> None:
        self.notes[task_id] = NoteText(task_id, title or task_id, text)
        self.placement[task_id] = course

    def locked(self, task_id: str):
        return note_helpers._get_task_lock("reader", task_id)

    def note(self, task_id: str):
        self.reads.append(task_id)
        return self.notes.get(task_id)

    def text_at(self, task_id: str, when: datetime) -> str | None:
        versions = [text for created, text in self.history.get(task_id, []) if created <= when]
        return versions[-1] if versions else None

    def lessons(self):
        return [LessonRef(t, n.title, self.placement[t]) for t, n in self.notes.items()]

    def courses(self):
        return [CourseRef(COURSE, "OS"), CourseRef(EMPTY_COURSE, "Empty")]


@dataclass
class Points:
    points: list[MatchPoint] = field(default_factory=list)
    by_note: dict[str, dict[str, str]] = field(default_factory=dict)
    answered: set[str] = field(default_factory=set)

    def meanings(self, _user):
        return self.by_note

    def list_match_points(self, _user):
        return self.points

    def answered_points(self, _user, point_ids):
        return {point_id for point_id in point_ids if point_id in self.answered}


class CountingPoints:
    """A point source that records each `answered_points` lookup it receives."""

    def __init__(self, source) -> None:
        self._source = source
        self.answered_calls: list[set[str]] = []

    def list_match_points(self, user):
        return self._source.list_match_points(user)

    def answered_points(self, user, point_ids):
        ids = set(point_ids)
        self.answered_calls.append(ids)
        return self._source.answered_points(user, point_ids)


@dataclass
class Quiz:
    """Stored quiz sets and their results, as the quiz store reports them."""

    sets: list[QuizSet] = field(default_factory=list)
    results: dict[str, dict[int, QuizResult]] = field(default_factory=dict)
    # Results by set id, reported at the chapter the set is placed in, like the real stores.
    scores: dict[str, QuizResult] = field(default_factory=dict)

    def list_sets(self, _user, task_id):
        return [quiz_set for quiz_set in self.sets if quiz_set.task_id == task_id]

    def place_sets(self, _user, placements):
        self.sets = [placed_at(s, placements[s.id]) if s.id in placements else s for s in self.sets]

    def chapter_results(self, _user, task_ids):
        results = {task_id: dict(self.results[task_id]) for task_id in task_ids if task_id in self.results}
        for quiz_set in self.sets:
            if quiz_set.id in self.scores and quiz_set.task_id in task_ids and quiz_set.chapter_index is not None:
                results.setdefault(quiz_set.task_id, {}).setdefault(
                    quiz_set.chapter_index, self.scores[quiz_set.id]
                )
        return results


def quiz_set(task_id: str, chapter_index: int, chapters, set_id: str = "s1") -> QuizSet:
    place = chapter_place(chapters[chapter_index], chapters)
    return QuizSet(
        id=set_id,
        task_id=task_id,
        chapter_index=chapter_index,
        chapter_title=place.title,
        chapter_digest=place.digest,
        placed_title=place.title,
        placed_digest=place.digest,
        placed_outline=place.outline,
        example=None,
        dropped=0,
        model="m",
        created_at=NOW,
        questions=(),
    )


@pytest.fixture
def quiz() -> Quiz:
    return Quiz()


class Clock:
    def __init__(self) -> None:
        self.now = NOW

    def __call__(self) -> datetime:
        return self.now


@pytest.fixture
def directory() -> Directory:
    directory = Directory()
    directory.add("lecture-1", NOTE, "Lecture 1")
    return directory


@pytest.fixture
def points(monkeypatch) -> Points:
    source = Points(
        [
            match_point("p-tlb", "TLB", 80, step=1, due=NOW + timedelta(days=10)),
            match_point("p-page", "page table"),
            match_point("p-lru", "LRU", 100, step=2, due=NOW - timedelta(days=1)),
            match_point("p-none", "Unrelated term"),
        ]
    )
    monkeypatch.setattr(knowledge_backend, "get_suggestion_store", lambda: source)
    return source


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def service(progress_store, users, directory, points, quiz, clock) -> ProgressService:
    return ProgressService(progress_store, points, directory, quiz, users[0], clock)


@pytest.fixture
def stranger(progress_store, users, directory, points, quiz, clock) -> ProgressService:
    return ProgressService(progress_store, points, directory, quiz, users[1], clock)


def read(
    service,
    task="lecture-1",
    *,
    furthest=1.0,
    chapters=(1.0, 1.0),
    digest=NOTE_DIGEST,
    chapter_count=None,
    relink=False,
):
    service.save_reading(
        task,
        furthest_fraction=furthest,
        reads={index: fraction for index, fraction in enumerate(chapters)},
        note_digest=digest,
        chapter_count=len(chapters) if chapter_count is None else chapter_count,
        relink=relink,
    )


def test_progress_uses_the_notes_abbreviations_across_chapters(service, points):
    points.points.append(match_point("p-buffer", "Translation lookaside buffer"))
    points.by_note["lecture-1"] = {"tlb": "p-buffer", "lru": ""}
    read(service)
    first, second = service.note("lecture-1").chapters
    assert [p.term for p in first.points] == ["Translation lookaside buffer", "page table"]
    assert second.points == ()


def test_progress_links_only_confirmed_common_aliases(service, points):
    points.points = [replace(match_point("p", "Cache policy"), aliases=("caches", "used"))]
    points.by_note["lecture-1"] = {"caches": "p"}
    read(service)
    first, second = service.note("lecture-1").chapters
    assert [p.term for p in first.points] == ["Cache policy"]
    assert second.points == ()


def test_the_first_report_links_each_chapter_to_the_points_inside_it(service):
    read(service, chapters=(0.5, 0.0))

    note = service.note("lecture-1")

    assert [c.title for c in note.chapters] == ["Paging", "Replacement"]
    assert [[p.term for p in c.points] for c in note.chapters] == [["TLB", "page table"], ["LRU"]]
    assert note.opened is True and note.furthest_fraction == 1.0
    assert note.note_digest == NOTE_DIGEST


def test_the_intro_before_the_first_chapter_belongs_to_no_chapter(service):
    service.save_reading("lecture-1", furthest_fraction=0.1, reads={}, note_digest=NOTE_DIGEST, chapter_count=2)

    assert "TLB" in [p.term for p in service.note("lecture-1").chapters[0].points]
    assert [p.term for p in service.note("lecture-1").chapters[1].points] == ["LRU"]


def test_a_note_the_user_does_not_have_cannot_be_reported_or_read(service, directory):
    with pytest.raises(NoteNotFoundError):
        service.save_reading(
            "someone-elses", furthest_fraction=0.5, reads={0: 0.5}, note_digest=NOTE_DIGEST, chapter_count=2
        )
    with pytest.raises(NoteNotFoundError):
        service.note("someone-elses")


def test_a_rejected_first_report_stores_nothing(service, progress_store, users):
    with pytest.raises(NoteNotFoundError):
        service.save_reading(
            "someone-elses", furthest_fraction=0.5, reads={0: 0.5}, note_digest=NOTE_DIGEST, chapter_count=2
        )

    assert progress_store.get_note_progress(users[0], "someone-elses") is None


def test_later_reports_do_not_reread_the_note(service, directory):
    read(service, chapters=(0.2, 0.0))
    reads_after_first = len(directory.reads)

    read(service, chapters=(0.6, 0.1))

    assert len(directory.reads) == reads_after_first
    assert [c.read_fraction for c in service.note("lecture-1").chapters] == [0.6, 0.1]


def test_a_report_after_the_relink_period_refreshes_the_structure(service, directory, points, clock):
    read(service, chapters=(0.2, 0.0))
    points.points.append(match_point("p-new", "Replacement"))
    clock.now = NOW + RELINK_AFTER + timedelta(minutes=1)

    read(service, chapters=(0.2, 0.0))

    assert "Replacement" in [p.term for p in service.note("lecture-1").chapters[1].points]


def test_a_relink_report_refreshes_the_structure_at_once(service, directory, points):
    read(service, chapters=(0.2, 0.0))
    points.points.append(match_point("p-new", "Replacement"))
    text = NOTE + "\n## Extra\ntext\n"
    directory.notes["lecture-1"] = NoteText("lecture-1", "Lecture 1", text)

    read(service, chapters=(0.2, 0.0, 0.0), digest=note_digest(text), relink=True)

    note = service.note("lecture-1")
    assert [c.title for c in note.chapters] == ["Paging", "Replacement", "Extra"]
    assert "Replacement" in [p.term for p in note.chapters[1].points]


def test_reading_alone_leaves_chapters_to_verify_and_capped(service, points):
    points.points[:] = [match_point("p-page", "page table")]  # in the first chapter, never answered

    service.save_reading(
        "lecture-1", furthest_fraction=1.0, reads={0: 1.0, 1: 1.0}, note_digest=NOTE_DIGEST, chapter_count=2
    )

    note = service.note("lecture-1")
    first, second = note.chapters
    assert first.completion.to_verify is True and first.completion.completion == pytest.approx(0.5)
    assert second.completion.to_verify is True and second.completion.completion == pytest.approx(0.5)
    assert note.summary.to_verify is True


def test_answered_points_verify_their_chapters_and_overdue_ones_decay(service, points):
    points.answered = {"p-tlb", "p-lru"}
    service.save_reading(
        "lecture-1", furthest_fraction=1.0, reads={0: 1.0, 1: 1.0}, note_digest=NOTE_DIGEST, chapter_count=2
    )

    first, second = service.note("lecture-1").chapters

    assert first.completion.to_verify is False  # TLB has recorded answers
    assert first.completion.mastery_score == pytest.approx(0.4)  # TLB 80 and the unanswered page table 0
    assert second.completion.to_verify is False  # LRU too
    # LRU is mastered but one day into a 14 day interval overdue: 100 -> 96.
    assert second.completion.mastery_score == pytest.approx(0.96)


def _real_point(store, user: str, term: str) -> str:
    point, _ = store.create_point(user, term=term, term_key=term.lower(), kind=None, definition=None)
    return point.id


def _choice(stem: str) -> AnswerInput:
    verdict = grade_closed(QuestionType.CHOICE, "B", "B")
    return AnswerInput(
        question_type=QuestionType.CHOICE,
        stem=stem,
        expected_answer="B",
        user_answer="B",
        verdict=verdict,
    )


def _read_chapter(
    progress_store, source, directory, user: str, clock: Clock, task: str, text: str, digest: str
) -> ProgressService:
    directory.add(task, text, task)
    service = ProgressService(progress_store, source, directory, Quiz(), user, clock)
    service.save_reading(task, furthest_fraction=1.0, reads={0: 1.0}, note_digest=digest, chapter_count=1)
    return service


def test_a_card_review_alone_keeps_the_chapter_to_verify_and_capped(
    progress_store, store, users, directory, clock
):
    user = users[0]
    task = "lecture-3"
    ids = {term: _real_point(store, user, term) for term in ("Alpha", "Beta", "Gamma")}
    service = _read_chapter(
        progress_store, store, directory, user, clock, task, THREE_POINTS, THREE_POINTS_DIGEST
    )
    knowledge = KnowledgeService(store, clock)
    knowledge.mark_mastered(user, ids["Alpha"])
    knowledge.mark_mastered(user, ids["Beta"])
    card = next(card for card in knowledge.due_reviews(user) if card.point.id == ids["Gamma"])
    knowledge.grade_review(user, card.review_id, card.point.id, Grade.GOOD, card.card_version, "UTC")

    chapter = service.note(task).chapters[0]

    assert {point.id for point in chapter.points} == set(ids.values())
    assert chapter.completion.to_verify is True
    assert chapter.completion.completion <= UNVERIFIED_CAP
    assert chapter.completion.status is not ProgressStatus.DONE


def test_a_real_answer_verifies_the_chapter(progress_store, store, users, directory, clock):
    user = users[0]
    task = "lecture-3"
    ids = {term: _real_point(store, user, term) for term in ("Alpha", "Beta", "Gamma")}
    service = _read_chapter(
        progress_store, store, directory, user, clock, task, THREE_POINTS, THREE_POINTS_DIGEST
    )
    KnowledgeService(store, clock).record_answer(
        user, ids["Alpha"], _choice("Which structure caches translations?")
    )

    chapter = service.note(task).chapters[0]

    verified = {point.id: point.verified for point in chapter.points}
    assert chapter.completion.to_verify is False
    assert verified == {ids["Alpha"]: True, ids["Beta"]: False, ids["Gamma"]: False}


@pytest.mark.parametrize("action", ["void", "reset"])
def test_voiding_or_resetting_the_only_answer_returns_the_chapter_to_verify(
    progress_store, store, users, directory, clock, action
):
    user = users[0]
    task = "lecture-3"
    alpha = _real_point(store, user, "Alpha")
    service = _read_chapter(
        progress_store, store, directory, user, clock, task, ONE_POINT, ONE_POINT_DIGEST
    )
    knowledge = KnowledgeService(store, clock)
    outcome = knowledge.record_answer(user, alpha, _choice("Which structure caches translations?"))
    assert service.note(task).chapters[0].completion.to_verify is False

    clock.now += timedelta(seconds=1)
    if action == "void":
        knowledge.void_answer(user, alpha, outcome.answer.id)
    else:
        knowledge.reset(user, alpha)

    assert service.note(task).chapters[0].completion.to_verify is True


def test_course_views_look_up_answered_points_once_for_every_lesson(
    progress_store, store, users, directory, clock
):
    user = users[0]
    ids = {term: _real_point(store, user, term) for term in ("TLB", "page table", "LRU")}
    directory.add("lecture-2", NOTE, "Lecture 2")
    counting = CountingPoints(store)
    service = ProgressService(progress_store, counting, directory, Quiz(), user, clock)
    read(service, "lecture-1")
    read(service, "lecture-2")
    assert counting.answered_calls == []

    course = service.courses()[0]

    assert [lesson.task_id for lesson in course.lessons] == ["lecture-1", "lecture-2"]
    assert len(counting.answered_calls) == 1
    assert counting.answered_calls[0] == set(ids.values())


def test_a_note_without_any_point_never_passes_half(service, points):
    points.points.clear()

    read(service, chapters=(1.0, 1.0))
    note = service.note("lecture-1")

    assert note.summary.completion == pytest.approx(0.5)
    assert note.summary.to_verify is True
    assert note.summary.status is ProgressStatus.IN_PROGRESS


def test_overdue_points_decay_and_enter_the_review_queue(service):
    read(service)

    note = service.note("lecture-1")

    queued = {p.term: p.review for p in note.review_queue}
    assert queued == {"LRU": ReviewStatus.DUE}
    assert note.due_count == 1 and note.at_risk_count == 0
    lru = note.chapters[1].points[0]
    assert lru.mastery == 100 and lru.effective_mastery < 100


def test_at_risk_points_join_the_queue_after_due_ones(service, points):
    points.points.append(match_point("p-soon", "page table", 70, step=1, due=NOW + timedelta(days=2)))
    points.points.remove(next(p for p in points.points if p.id == "p-page"))
    read(service)

    note = service.note("lecture-1")

    assert [(p.term, p.review) for p in note.review_queue] == [("LRU", ReviewStatus.DUE), ("page table", ReviewStatus.AT_RISK)]
    assert (note.due_count, note.at_risk_count) == (1, 1)


def test_a_deleted_point_drops_out_of_the_chapter(service, points):
    read(service)
    points.points.clear()

    note = service.note("lecture-1")

    assert [c.points for c in note.chapters] == [(), ()]


def test_the_course_aggregates_its_lessons_and_counts_unopened_ones_as_zero(service, directory):
    directory.add("lecture-2", "# Two\n\n## A\ntext\n", "Lecture 2")
    read(service, "lecture-1")

    course = service.course(COURSE)

    assert [lesson.title for lesson in course.lessons] == ["Lecture 1", "Lecture 2"]
    first, second = course.lessons
    assert first.opened is True and second.opened is False
    assert second.last_read_at is None
    assert second.summary.completion == 0 and second.summary.status is ProgressStatus.UNREAD
    assert course.summary.completion == pytest.approx(first.summary.completion / 2)
    assert course.summary.total == 2
    assert [item.point.term for item in course.review_queue] == ["LRU"]
    assert course.review_queue[0].task_id == "lecture-1"


@pytest.mark.parametrize("furthest, chapters", [(0.5, (0, 0)), (0, (0, 0.2))])
def test_last_read_tracks_progress_until_a_reset(service, progress_store, users, furthest, chapters):
    read(service, furthest=furthest, chapters=chapters)
    record = progress_store.get_note_progress(users[0], "lecture-1")

    assert record.updated_at.utcoffset() == timedelta(0)
    assert service.note("lecture-1").last_read_at == record.updated_at
    assert service.courses()[0].lessons[0].last_read_at == record.updated_at

    service.reset_reading("lecture-1")
    lesson = service.courses()[0].lessons[0]
    assert lesson.opened and lesson.last_read_at is None


def test_a_manual_mark_alone_counts_as_reading(service):
    read(service, furthest=0, chapters=(0, 0))
    assert service.note("lecture-1").last_read_at is None

    marked = service.set_chapter_complete("lecture-1", 1, True, NOTE_DIGEST, 2)
    assert marked.last_read_at is not None
    assert service.courses()[0].lessons[0].last_read_at == marked.last_read_at


def test_lessons_sort_by_the_numbers_in_their_titles(service, directory):
    for number in (10, 2, 1):
        directory.add(f"l{number}", "text", f"Lecture {number}")

    titles = [lesson.title for lesson in service.course(COURSE).lessons]

    assert titles == ["Lecture 1", "Lecture 1", "Lecture 2", "Lecture 10"]


def test_notes_outside_the_course_are_not_its_lessons(service, directory):
    directory.add("loose", "text", "Loose", course=None)
    directory.add("other", "text", "Other course", course="another")

    assert [lesson.title for lesson in service.course(COURSE).lessons] == ["Lecture 1"]


def test_an_empty_course_is_unread_with_no_lessons(service):
    course = service.course(EMPTY_COURSE)

    assert (course.summary.completion, course.summary.total) == (0.0, 0)
    assert course.summary.status is ProgressStatus.UNREAD and course.lessons == ()


def test_an_unknown_course_is_not_found(service):
    with pytest.raises(CourseNotFoundError):
        service.course("c0000000-0000-4000-8000-0000000000ff")


def test_all_courses_come_in_display_order(service):
    read(service)

    cards = service.courses()

    assert [c.name for c in cards] == ["OS", "Empty"]
    assert cards[0].summary.completion > 0 and cards[1].summary.completion == 0


def test_progress_belongs_to_the_reader(service, stranger):
    read(service)

    other = stranger.note("lecture-1")

    assert other.opened is False and other.chapters == ()
    assert stranger.course(COURSE).summary.completion == 0


def test_course_cards_share_one_lesson_budget(service, directory):
    for number in range(MAX_LESSONS - 2):
        directory.add(f"bulk-{number}", "text", f"Bulk {number}")
    directory.add("next-1", NOTE, "Lecture 1", course=EMPTY_COURSE)
    directory.add("next-2", NOTE, "Lecture 2", course=EMPTY_COURSE)
    read(service, "next-1")

    first, second = service.courses()

    assert len(first.lessons) == MAX_LESSONS - 1
    assert [lesson.task_id for lesson in second.lessons] == ["next-1"]
    assert second.lessons[0].last_read_at is not None
    assert second.truncated is True


def test_quiz_results_enter_the_chapter_in_note_and_course_views(service, quiz, points):
    points.points.clear()
    read(service)
    quiz.results["lecture-1"] = {0: QuizResult(correct=1, total=4)}

    note = service.note("lecture-1")
    course = service.course(COURSE)

    first, second = note.chapters
    # Reading 1.0 weighs 0.4 and the quiz 0.25 weighs 0.2.
    assert (first.completion.quiz_score, first.completion.completion) == (0.25, pytest.approx(0.75))
    assert first.completion.to_verify is False
    assert (second.completion.quiz_score, second.completion.to_verify) == (None, True)
    assert course.lessons[0].summary.completion == note.summary.completion


def test_a_relink_moves_quiz_sets_with_their_chapters(service, quiz, directory):
    chapters = note_chapters(NOTE, "Lecture 1")
    origin = chapter_place(chapters[0], chapters)
    quiz.sets.append(
        QuizSet(
            id="s1",
            task_id="lecture-1",
            chapter_index=0,
            chapter_title=origin.title,
            chapter_digest=origin.digest,
            placed_title=origin.title,
            placed_digest=origin.digest,
            placed_outline=origin.outline,
            example=None,
            dropped=0,
            model="m",
            created_at=NOW,
            questions=(),
        )
    )
    text = NOTE.replace("## Paging", "## New\ntext\n\n## Paging")
    directory.notes["lecture-1"] = NoteText("lecture-1", "Lecture 1", text)

    read(service, chapters=(0.0, 0.0, 0.0), digest=note_digest(text), relink=True)

    assert quiz.sets[0].chapter_index == 1


def test_a_relink_unplaces_a_set_whose_chapter_was_deleted(service, quiz, directory):
    chapters = note_chapters(NOTE, "Lecture 1")
    origin = chapter_place(chapters[0], chapters)
    quiz.sets.append(
        QuizSet(
            id="s1",
            task_id="lecture-1",
            chapter_index=0,
            chapter_title=origin.title,
            chapter_digest=origin.digest,
            placed_title=origin.title,
            placed_digest=origin.digest,
            placed_outline=origin.outline,
            example=None,
            dropped=0,
            model="m",
            created_at=NOW,
            questions=(),
        )
    )
    text = "## Replacement\nLRU evicts the least recently used page.\n"
    directory.notes["lecture-1"] = NoteText("lecture-1", "Lecture 1", text)

    read(service, chapters=(0.0,), digest=note_digest(text), relink=True)

    assert quiz.sets[0].chapter_index is None
    assert quiz.sets[0].placed_title == origin.title


# --- place progress and quiz results through note edits ---


def _set_note(directory: Directory, chapters: tuple[tuple[str, str], ...], task: str = "lecture-1") -> str:
    text = note_of(*chapters)
    directory.notes[task] = NoteText(task, "Lecture 1", text)
    return note_digest(text)


def _report_new_text(service: ProgressService, directory: Directory, chapters: tuple[tuple[str, str], ...]) -> None:
    digest = _set_note(directory, chapters)
    service.save_reading("lecture-1", furthest_fraction=0.8, reads={}, note_digest=digest, chapter_count=len(chapters))


def _progress_by_title(service: ProgressService) -> dict[str, tuple[float, bool, float | None]]:
    return {
        chapter.title: (chapter.read_fraction, chapter.manual_complete, chapter.completion.quiz_score)
        for chapter in service.note("lecture-1").chapters
    }


@pytest.fixture
def placement_quizzes(progress_store: ProgressStore, users: tuple[str, str]) -> Iterator[QuizStore]:
    """Exercise placement and scoring on the same backend as reading progress."""
    if isinstance(progress_store, DataApiProgressStore):
        migrations = sorted(set(MIGRATIONS).union(SQL_DIRECTORY.glob("*_quiz*.sql")))
        with scratch_data_api_database(*migrations) as database:
            yield DataApiQuizStore(database)
        return
    store = get_quiz_store()
    yield store
    store.delete_note(users[0], "lecture-1")


@dataclass(frozen=True)
class _LegacyMultiplication:
    progress: ProgressService
    quizzes: QuizService
    task: str
    body: str
    other: tuple[str, str]
    digest: str
    mark: ChapterMark
    outline: Outline
    old: QuizSet


def _legacy_multiplication(
    progress_store: ProgressStore, quiz_store: QuizStore, users: tuple[str, str],
    points: Points, directory: Directory, clock: Clock, *, title: str = "Multiplication",
) -> _LegacyMultiplication:
    """Read, complete and answer a chapter before the chapter digests moved to the new format."""
    task = "lecture-1"
    body = "Read the following code.\n\n```python\nvalue = a * b\n```"
    other = ("Other", "other")
    digest = _set_note(directory, ((title, body), other))
    progress = ProgressService(progress_store, points, directory, quiz_store, users[0], clock)
    quizzes = QuizService(
        quiz_store, None, points, directory, Learner(users[0], "reader"),
        choose_model=lambda: None, link_progress=lambda _: None,
    )
    read(progress, chapters=(1.0, 0.0), digest=digest)
    progress.set_chapter_complete(task, 0, True, digest, 2)
    outline = outline_of(note_chapters(directory.notes[task].text, "Lecture 1"), legacy=True)
    mark = outline[0]
    stored_title = legacy_title(Chapter(0, title, body))

    def original_progress(state: NoteProgressState | None) -> NoteProgressState:
        assert state is not None
        return replace(state, outline=outline, reads=(replace(state.reads[0], origin_digest=mark.digest),))

    progress_store.update(users[0], task, original_progress)
    old = make_set(
        task=task, chapter_title=stored_title, placed_title=stored_title,
        chapter_digest=mark.digest, placed_digest=mark.digest, placed_outline=outline,
    )
    quiz_store.add_set(users[0], old)
    quizzes.answer(old.questions[0].id, "A")
    return _LegacyMultiplication(progress, quizzes, task, body, other, digest, mark, outline, old)


def test_replacing_multiplication_with_exponentiation_leaves_the_new_chapter_unread(
    progress_store: ProgressStore, placement_quizzes: QuizStore, users: tuple[str, str],
    points: Points, directory: Directory, clock: Clock,
) -> None:
    setup = _legacy_multiplication(progress_store, placement_quizzes, users, points, directory, clock)
    task, quiz_store = setup.task, placement_quizzes
    progress, quizzes = setup.progress, setup.quizzes
    body = setup.body
    read(progress, chapters=(), chapter_count=2, digest=setup.digest, relink=True)
    [stored] = quiz_store.list_sets(users[0], task)
    assert stored.chapter_digest == stored.placed_digest == chapter_digest(body)
    [current] = quizzes.current_sets(task)
    assert not current.stale
    assert _progress_by_title(progress)["Multiplication"] == (1.0, True, 1.0)
    _report_new_text(progress, directory, (setup.other, ("Exponentiation", body.replace("*", "**"))))
    assert _progress_by_title(progress)["Exponentiation"] == (0.0, False, None)
    assert quizzes.current_sets(task) == []
    [hidden] = quiz_store.list_sets(users[0], task)
    assert hidden.chapter_index is None
    assert hidden.chapter_digest == hidden.placed_digest == chapter_digest(body)


def test_reading_completion_and_quiz_follow_their_chapters_through_edits_and_a_restore(
    service, directory, quiz
):
    base = (("Intro", "intro"), ("Paging", "paging"), ("Replacement", "replacement"))
    digest = _set_note(directory, base)
    read(service, furthest=0.8, chapters=(0.2, 0.6, 0.0), digest=digest)
    chapters = note_chapters(directory.notes["lecture-1"].text, "Lecture 1")
    quiz.sets.append(quiz_set("lecture-1", 1, chapters))
    quiz.scores["s1"] = QuizResult(1, 2)
    marked = service.set_chapter_complete("lecture-1", 1, True, digest, len(base))
    assert marked.chapters[1].manual_complete is True

    inserted = (("New", "new"), *base)
    _report_new_text(service, directory, inserted)
    assert _progress_by_title(service) == {
        "New": (0.0, False, None),
        "Intro": (0.2, False, None),
        "Paging": (0.6, True, 0.5),
        "Replacement": (0.0, False, None),
    }

    swapped = (inserted[0], inserted[1], inserted[3], inserted[2])
    _report_new_text(service, directory, swapped)
    assert _progress_by_title(service) == {
        "New": (0.0, False, None),
        "Intro": (0.2, False, None),
        "Replacement": (0.0, False, None),
        "Paging": (0.6, True, 0.5),
    }

    renamed = (swapped[0], swapped[1], swapped[2], ("Memory", "paging"))
    _report_new_text(service, directory, renamed)
    assert _progress_by_title(service) == {
        "New": (0.0, False, None),
        "Intro": (0.2, False, None),
        "Replacement": (0.0, False, None),
        "Memory": (0.6, True, 0.5),
    }

    edited = (renamed[0], renamed[1], renamed[2], ("Memory", "paging v2"))
    _report_new_text(service, directory, edited)
    assert _progress_by_title(service) == {
        "New": (0.0, False, None),
        "Intro": (0.2, False, None),
        "Replacement": (0.0, False, None),
        "Memory": (0.6, True, 0.5),
    }

    deleted = (edited[0], edited[1], edited[2])
    _report_new_text(service, directory, deleted)
    assert _progress_by_title(service) == {
        "New": (0.0, False, None),
        "Intro": (0.2, False, None),
        "Replacement": (0.0, False, None),
    }
    assert quiz.sets[0].chapter_index is None

    _report_new_text(service, directory, edited)
    assert _progress_by_title(service) == {
        "New": (0.0, False, None),
        "Intro": (0.2, False, None),
        "Replacement": (0.0, False, None),
        "Memory": (0.6, True, 0.5),
    }


COUNT_CASES = json.loads(Path(__file__).with_name("chapter_count_cases.json").read_text(encoding="utf-8"))


def test_server_chapter_counts_match_the_cases_shared_with_the_frontend():
    for case in COUNT_CASES:
        assert len(note_chapters(case["markdown"], "lecture-1")) == case["server_count"], case["name"]


def test_client_count_must_match_for_every_read_and_completion(service, directory, learner, monkeypatch):
    task = "lecture-1"
    text = COUNT_CASES[0]["markdown"]
    count = COUNT_CASES[0]["server_count"]
    directory.add(task, text)
    monkeypatch.setitem(app.dependency_overrides, get_progress_service, lambda: service)
    client = learner.client()
    url = f"/api/progress/notes/{task}"
    digest = note_digest(text)

    def report(size, fraction):
        body = {
            "note_digest": digest,
            "chapter_count": size,
            "furthest_fraction": fraction,
            "chapters": [{"index": i, "read_fraction": fraction} for i in range(size)],
        }
        return client.put(f"{url}/reading", json=body)

    def mark(index, size, complete):
        return client.put(
            f"{url}/chapters/{index}/completion",
            json={"note_digest": digest, "chapter_count": size, "complete": complete},
        )

    for size in (count + 1, count - 1):
        rejected = report(size, 1.0)
        assert rejected.status_code == 200, rejected.text
        assert rejected.json() == {
            "success": True,
            "note_digest": digest,
            "furthest_fraction": 0.0,
            "chapters": [{"index": i, "read_fraction": 0.0} for i in range(count)],
        }
        for index in range(count):
            assert mark(index, size, True).status_code == 409
        assert all(not c.manual_complete for c in service.note(task).chapters)

    accepted = report(count, 0.6)
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["furthest_fraction"] == 0.6
    for index in range(count):
        assert mark(index, count, True).status_code == 200
    for size in (count - 1, count + 1):
        for index in range(count):
            assert mark(index, size, False).status_code == 409
        assert all(c.manual_complete and c.read_fraction == 0.6 for c in service.note(task).chapters)
    for index in range(count):
        assert mark(index, count, False).status_code == 200
    assert all(not c.manual_complete and c.read_fraction == 0.6 for c in service.note(task).chapters)


@pytest.mark.parametrize(
    ("old_count", "new_count", "expected", "furthest"),
    [
        (2, 2, [0, 0.4, 0.6], 0.2),
        (3, 3, [0.9, 0, 0.2], 0.9),
        (3, 2, [0, 0, 0.2], 0.2),
    ],
)
def test_counts_are_checked_per_text_while_refreshing_progress_and_quizzes(
    service, directory, quiz, old_count, new_count, expected, furthest
):
    task = "lecture-1"
    original = (("Intro", "intro"), ("Paging", "paging"))
    old = _set_note(directory, original)
    read(service, furthest=0.2, chapters=(0, 0.2), digest=old)
    service.set_chapter_complete(task, 1, True, old, 2)
    quiz.sets.append(quiz_set(task, 1, note_chapters(note_of(*original), task)))
    new = _set_note(directory, (("New", "new"), *original))

    saved = service.save_reading(
        task,
        furthest_fraction=0.9,
        reads={0: 0.9},
        note_digest=new,
        chapter_count=new_count,
        earlier=[ReadBatch(old, old_count, {0: 0.4, 1: 0.6})],
    )
    assert saved.note_digest == new
    assert saved.furthest_fraction == furthest
    assert [c.read_fraction for c in saved.chapters] == expected
    assert [c.manual_complete for c in saved.chapters] == [False, False, True]
    assert quiz.sets[0].chapter_index == 2

    retry = service.save_reading(task, furthest_fraction=1, reads={1: 1}, note_digest=new, chapter_count=3)
    assert retry.furthest_fraction == 1
    assert [c.read_fraction for c in retry.chapters] == [expected[0], 1, expected[2]]


def test_reports_of_unrefreshed_old_text_land_on_old_chapters_until_relink_then_drop(
    service, directory
):
    old = note_of(("Intro", "intro"), ("Paging", "paging"))
    old_digest = _set_note(directory, (("Intro", "intro"), ("Paging", "paging")))
    read(service, chapters=(0.2, 0.0), digest=old_digest)

    new = note_of(("New", "new"), ("Intro", "intro"), ("Paging", "paging"))
    new_digest = note_digest(new)
    directory.notes["lecture-1"] = NoteText("lecture-1", "Lecture 1", new)
    assert old != new

    still_old = service.save_reading(
        "lecture-1", furthest_fraction=0.5, reads={0: 0.5, 1: 0.8}, note_digest=old_digest, chapter_count=2
    )
    assert still_old.note_digest == old_digest
    note = service.note("lecture-1")
    assert [c.title for c in note.chapters] == ["Intro", "Paging"]
    assert [c.read_fraction for c in note.chapters] == [0.5, 0.8]

    refreshed = service.save_reading(
        "lecture-1", furthest_fraction=0.5, reads={}, note_digest=new_digest, chapter_count=3
    )
    assert refreshed.note_digest == new_digest
    note = service.note("lecture-1")
    assert [c.title for c in note.chapters] == ["New", "Intro", "Paging"]
    assert [c.read_fraction for c in note.chapters] == [0.0, 0.5, 0.8]

    dropped = service.save_reading(
        "lecture-1", furthest_fraction=0.5, reads={0: 1.0, 1: 1.0}, note_digest=old_digest, chapter_count=2
    )
    assert dropped.note_digest == new_digest
    note = service.note("lecture-1")
    assert [c.read_fraction for c in note.chapters] == [0.0, 0.5, 0.8]


def test_earlier_batches_place_old_reads_before_following_and_drop_two_versions_old(
    service, directory
):
    old = note_of(("Intro", "intro"), ("Paging", "paging"))
    old_digest = _set_note(directory, (("Intro", "intro"), ("Paging", "paging")))
    read(service, furthest=0.2, chapters=(0.0, 0.2), digest=old_digest)
    assert old_digest == note_digest(old)
    new_digest = _set_note(
        directory, (("New", "new"), ("Intro", "intro"), ("Paging", "paging"))
    )

    saved = service.save_reading(
        "lecture-1",
        furthest_fraction=0.3,
        reads={0: 0.3},
        note_digest=new_digest,
        chapter_count=3,
        earlier=[
            ReadBatch(old_digest, 2, {0: 0.4, 1: 0.6}),
            ReadBatch("f" * 64, 3, {0: 1.0, 2: 1.0}),
        ],
    )

    assert saved.note_digest == new_digest
    note = service.note("lecture-1")
    assert [c.title for c in note.chapters] == ["New", "Intro", "Paging"]
    assert [c.read_fraction for c in note.chapters] == [0.3, 0.4, 0.6]
    assert note.furthest_fraction == 0.3


def test_regenerating_with_the_same_titles_keeps_reads_and_marks_on_those_chapters(
    service, directory
):
    text = _set_note(directory, (("Intro", "old intro"), ("Paging", "old paging")))
    read(service, chapters=(0.2, 0.6), digest=text)
    service.set_chapter_complete("lecture-1", 1, True, text, 2)

    _report_new_text(service, directory, (("Intro", "all new intro"), ("Paging", "all new paging")))

    note = service.note("lecture-1")
    assert [c.title for c in note.chapters] == ["Intro", "Paging"]
    assert [(c.read_fraction, c.manual_complete) for c in note.chapters] == [
        (0.2, False),
        (0.6, True),
    ]


def test_restoring_an_earlier_version_keeps_its_reads_on_the_restored_chapters(
    service, directory
):
    first = _set_note(directory, (("Intro", "intro"), ("Paging", "paging")))
    read(service, chapters=(0.2, 0.6), digest=first)
    service.set_chapter_complete("lecture-1", 1, True, first, 2)

    _report_new_text(service, directory, (("Intro", "intro"), ("Paging", "paging v2")))
    _report_new_text(service, directory, (("Intro", "intro"), ("Paging", "paging")))

    note = service.note("lecture-1")
    assert [c.title for c in note.chapters] == ["Intro", "Paging"]
    assert [(c.read_fraction, c.manual_complete) for c in note.chapters] == [
        (0.2, False),
        (0.6, True),
    ]


def test_regenerating_the_last_chapter_with_a_new_title_keeps_its_progress_and_quiz(
    service, directory, quiz
):
    text = _set_note(directory, (("Intro", "old intro"), ("Paging", "old paging")))
    read(service, furthest=0.6, chapters=(0.2, 0.6), digest=text)
    service.set_chapter_complete("lecture-1", 1, True, text, 2)
    chapters = note_chapters(directory.notes["lecture-1"].text, "Lecture 1")
    quiz.sets.append(quiz_set("lecture-1", 1, chapters))
    quiz.scores["s1"] = QuizResult(1, 2)

    _report_new_text(service, directory, (("Intro", "new intro"), ("Questions", "new questions")))

    note = service.note("lecture-1")
    assert [c.title for c in note.chapters] == ["Intro", "Questions"]
    assert [(c.read_fraction, c.manual_complete) for c in note.chapters] == [
        (0.2, False),
        (0.6, True),
    ]
    assert note.chapters[1].completion.quiz_score == 0.5
    assert quiz.sets[0].chapter_index == 1


def test_rewriting_the_only_chapter_keeps_its_progress_and_quiz(service, directory, quiz):
    text = _set_note(directory, (("Only", "old body"),))
    read(service, furthest=0.5, chapters=(0.5,), digest=text)
    service.set_chapter_complete("lecture-1", 0, True, text, 1)
    chapters = note_chapters(directory.notes["lecture-1"].text, "Lecture 1")
    quiz.sets.append(quiz_set("lecture-1", 0, chapters))

    _report_new_text(service, directory, (("Whole", "new body"),))

    note = service.note("lecture-1")
    assert [c.title for c in note.chapters] == ["Whole"]
    assert [(c.read_fraction, c.manual_complete) for c in note.chapters] == [(0.5, True)]
    assert quiz.sets[0].chapter_index == 0


def test_rewriting_every_chapters_title_and_body_unplaces_progress_until_the_text_returns(
    service, directory, quiz
):
    original = (("Alpha", "alpha body"), ("Beta", "beta body"))
    text = _set_note(directory, original)
    read(service, furthest=0.9, chapters=(0.35, 0.9), digest=text)
    service.set_chapter_complete("lecture-1", 1, True, text, 2)
    chapters = note_chapters(directory.notes["lecture-1"].text, "Lecture 1")
    quiz.sets.append(quiz_set("lecture-1", 1, chapters))

    _report_new_text(service, directory, (("One", "one body"), ("Two", "two body")))

    note = service.note("lecture-1")
    assert [(c.read_fraction, c.manual_complete) for c in note.chapters] == [
        (0.0, False),
        (0.0, False),
    ]
    assert quiz.sets[0].chapter_index is None

    _report_new_text(service, directory, original)

    restored = service.note("lecture-1")
    assert [(c.read_fraction, c.manual_complete) for c in restored.chapters] == [
        (0.35, False),
        (0.9, True),
    ]
    assert quiz.sets[0].chapter_index == 1


def test_reset_then_inserting_a_chapter_starts_with_every_mark_and_read_cleared(
    service, directory
):
    digest = _set_note(directory, (("Intro", "intro"), ("Paging", "paging")))
    read(service, chapters=(0.4, 0.8), digest=digest)
    service.set_chapter_complete("lecture-1", 1, True, digest, 2)
    service.reset_reading("lecture-1")

    _report_new_text(service, directory, (("New", "new"), ("Intro", "intro"), ("Paging", "paging")))

    note = service.note("lecture-1")
    assert [c.title for c in note.chapters] == ["New", "Intro", "Paging"]
    assert [(c.read_fraction, c.manual_complete) for c in note.chapters] == [
        (0.0, False),
        (0.0, False),
        (0.0, False),
    ]


def test_two_browsers_holding_old_and_new_text_do_not_contaminate_each_other(
    service, directory
):
    old = note_of(("Intro", "intro"), ("Paging", "paging"))
    old_digest = _set_note(directory, (("Intro", "intro"), ("Paging", "paging")))
    read(service, chapters=(0.2, 0.1), digest=old_digest)

    new = note_of(("New", "new"), ("Intro", "intro"), ("Paging", "paging"))
    new_digest = note_digest(new)
    directory.notes["lecture-1"] = NoteText("lecture-1", "Lecture 1", new)
    assert old != new

    service.save_reading("lecture-1", furthest_fraction=0.5, reads={0: 0.5}, note_digest=new_digest, chapter_count=3)
    assert [c.read_fraction for c in service.note("lecture-1").chapters] == [0.5, 0.2, 0.1]

    dropped = service.save_reading(
        "lecture-1", furthest_fraction=0.9, reads={0: 0.9, 1: 0.9}, note_digest=old_digest, chapter_count=2
    )
    assert dropped.note_digest == new_digest
    assert [c.read_fraction for c in service.note("lecture-1").chapters] == [0.5, 0.2, 0.1]

    service.save_reading("lecture-1", furthest_fraction=0.7, reads={1: 0.7}, note_digest=new_digest, chapter_count=3)
    assert [c.read_fraction for c in service.note("lecture-1").chapters] == [0.5, 0.7, 0.1]

    dropped = service.save_reading(
        "lecture-1", furthest_fraction=1.0, reads={0: 1.0, 1: 1.0}, note_digest=old_digest, chapter_count=2
    )
    assert dropped.note_digest == new_digest
    assert [c.read_fraction for c in service.note("lecture-1").chapters] == [0.5, 0.7, 0.1]


def test_marking_complete_with_another_digest_raises_and_writes_nothing(service):
    read(service)

    with pytest.raises(ChaptersChangedError, match="changed"):
        service.set_chapter_complete("lecture-1", 0, True, "f" * 64, 2)

    assert [c.manual_complete for c in service.note("lecture-1").chapters] == [False, False]
    with pytest.raises(ChapterNotFoundError):
        service.set_chapter_complete("lecture-1", 9, True, NOTE_DIGEST, 2)


HISTORY_AT = NOW - timedelta(minutes=30)


def _seed_migrated(progress_store, user, task, old_markdown, reads, complete=(), *, linked_at=HISTORY_AT):
    chapters = note_chapters(old_markdown, task)
    records = tuple(
        ChapterRecord(
            index=chapter.index,
            title=chapter.title,
            read_fraction=reads.get(chapter.index, 0.0),
            point_ids=(),
            manual_complete=chapter.index in complete,
        )
        for chapter in chapters
    )
    state = NoteProgressState(
        furthest_fraction=max(reads.values(), default=0.0),
        chapters=records,
        linked_at=linked_at,
        note_digest="",
        reads=tuple(
            ReadRecord(c.index, c.index, "", c.read_fraction, c.manual_complete)
            for c in records
            if c.read_fraction or c.manual_complete
        ),
    )
    saved = progress_store.update(user, task, lambda _: state)
    assert saved is not None


@pytest.mark.parametrize(
    ("old_chapters", "new_chapters", "expected_index"),
    [
        pytest.param(
            (("A", "Alpha"), ("B", "Beta")),
            (("A", "New"), ("C", "Alpha"), ("B", "Beta")),
            1,
            id="rename-and-insert",
        ),
        pytest.param(
            (("Alpha", "alpha body"), ("Beta", "beta body")),
            (("Beta", "alpha body"), ("Alpha", "beta body")),
            0,
            id="swap-titles",
        ),
        pytest.param(
            (("Review", "Alpha"), ("Review", "Beta")),
            (("Review", "Beta"), ("Review", "Alpha")),
            1,
            id="swap-namesakes",
        ),
        pytest.param(
            (("A", "Alpha"), ("B", "Beta")),
            (("A", "Beta"), ("B", "Alpha")),
            1,
            id="swap-bodies",
        ),
    ],
)
def test_a_migrated_row_follows_its_chapters_from_the_history_at_its_link_time(
    service, directory, progress_store, users, old_chapters, new_chapters, expected_index
):
    old_markdown = note_of(*old_chapters)
    new_markdown = note_of(*new_chapters)
    task = "lecture-1"
    _seed_migrated(progress_store, users[0], task, old_markdown, {0: 0.95}, complete=(0,))
    directory.add(task, new_markdown, "Lecture 1")
    directory.history[task] = [(HISTORY_AT, old_markdown)]

    service.save_reading(
        task, furthest_fraction=0.0, reads={}, note_digest=note_digest(new_markdown), chapter_count=len(new_chapters)
    )

    note = service.note(task)
    assert [
        (index, chapter.read_fraction, chapter.manual_complete)
        for index, chapter in enumerate(note.chapters)
        if chapter.read_fraction or chapter.manual_complete
    ] == [(expected_index, 0.95, True)]


def test_a_migrated_row_without_history_does_not_place_its_progress_on_a_changed_chapter(
    service, directory, progress_store, users
):
    old_markdown = note_of(("A", "Alpha"), ("B", "Beta"))
    new_markdown = note_of(("A", "New"), ("C", "Alpha"), ("B", "Beta"))
    task = "lecture-1"
    _seed_migrated(progress_store, users[0], task, old_markdown, {0: 0.95}, complete=(0,))
    directory.add(task, new_markdown, "Lecture 1")

    service.save_reading(
        task, furthest_fraction=0.0, reads={}, note_digest=note_digest(new_markdown), chapter_count=3
    )

    note = service.note(task)
    assert all(
        chapter.read_fraction == 0.0 and not chapter.manual_complete
        for chapter in note.chapters
    )


@pytest.mark.parametrize("history", ["unchanged", "amended"])
def test_migrated_reads_need_the_original_body_even_when_titles_match(
    progress_store, points, quiz, learner, history, request
):
    task = "lecture-1"
    old = note_of(("Review", "Alpha"), ("Review", "Beta"))
    new = note_of(("Review", "Beta"), ("Review", "Alpha"))
    # Backdate creation so a real amendment lands after the link without sleeping.
    linked = datetime.now(UTC) - timedelta(seconds=10)
    if history == "amended":
        note_store.save_note(learner.username, task, old, source="edit", now=linked - timedelta(seconds=10))
        note_store.save_note(learner.username, task, new, source="edit")
    else:
        learner.put_note(task, old)
        linked = datetime.now(UTC) + timedelta(seconds=1)
    user = learner.clerk_user_id
    request.addfinalizer(lambda: progress_store.delete_note(user, task))
    _seed_migrated(progress_store, user, task, old, {0: 0.95}, complete=(0,), linked_at=linked)
    notes = UserNotes(learner.current_user)
    service = ProgressService(progress_store, points, notes, quiz, user)
    digest = note_digest(old if history == "unchanged" else new)
    read(service, chapter_count=2, chapters=(), furthest=0, digest=digest)
    note = service.note(task)
    assert note.furthest_fraction == 0.95
    assert [(c.read_fraction, c.manual_complete) for c in note.chapters] == [
        (0.95, True) if history == "unchanged" else (0.0, False),
        (0.0, False),
    ]

    def check_reads(state):
        assert [(r.chapter_index, r.read_fraction, r.manual_complete) for r in state.reads] == [
            (0 if history == "unchanged" else None, 0.95, True)
        ]

    progress_store.update(user, task, check_reads)


def _contend(monkeypatch, owner, method, first, second):
    """Pause the first operation until the second encounters its held task lock."""
    paused, resume, waiting = threading.Event(), threading.Event(), threading.Event()
    original = getattr(owner, method)
    get_lock = note_helpers._get_task_lock

    def pause_once(*args, **kwargs):
        if not paused.is_set():
            paused.set()
            assert resume.wait(timeout=10)
        return original(*args, **kwargs)

    def observe_lock(username, task_id):
        lock = get_lock(username, task_id)
        if lock.acquire(blocking=False):
            lock.release()
        else:
            waiting.set()
        return lock

    with ThreadPoolExecutor(max_workers=2) as pool, monkeypatch.context() as patch:
        patch.setattr(owner, method, pause_once)
        before = pool.submit(first)
        try:
            assert paused.wait(timeout=10)
            patch.setattr(note_helpers, "_get_task_lock", observe_lock)
            after = pool.submit(second)
            assert waiting.wait(timeout=5)
            assert not after.done()
        finally:
            resume.set()
        return before.result(timeout=10), after.result(timeout=10)


@pytest.mark.parametrize("title", ["New", "Intro"])
def test_an_old_report_waits_for_the_new_structure_even_with_a_prepended_copy(
    service, directory, points, monkeypatch, title
):
    old = note_of(("Intro", "intro"), ("Paging", "paging"))
    new = note_of((title, title.lower()), ("Intro", "intro"), ("Paging", "paging"))
    directory.add("lecture-1", new, "Lecture 1")
    digest = note_digest(new)
    read(service, furthest=0.95, chapter_count=3, chapters=(0.95,), digest=digest)
    service.set_chapter_complete("lecture-1", 0, True, digest, 3)
    _contend(
        monkeypatch, points, "list_match_points",
        lambda: read(service, furthest=0.95, chapter_count=3, chapters=(0.95,), digest=digest, relink=True),
        lambda: read(service, furthest=0.2, chapter_count=2, chapters=(0.6,), digest=note_digest(old)),
    )
    read(service, furthest=0, chapter_count=3, chapters=(), digest=digest, relink=True)
    note = service.note("lecture-1")
    assert note.note_digest == digest
    assert note.furthest_fraction == 0.95
    assert [chapter.title for chapter in note.chapters] == [title, "Intro", "Paging"]
    assert [(c.read_fraction, c.manual_complete) for c in note.chapters] == [
        (0.95, True), (0.0, False), (0.0, False)
    ]


def test_saving_a_note_waits_for_the_refresh_to_place_quizzes(
    progress_store, points, quiz, learner, monkeypatch, request
):
    task = "lecture-1"
    new = note_of(("New", "new"), ("Paging", "paging"), ("Replacement", "replacement"))
    learner.put_note(task, NOTE)
    request.addfinalizer(lambda: progress_store.delete_note(learner.clerk_user_id, task))
    service = ProgressService(progress_store, points, UserNotes(learner.current_user), quiz, learner.clerk_user_id)
    quiz.sets = [quiz_set(task, 0, note_chapters(NOTE, task))]
    _contend(
        monkeypatch, quiz, "list_sets",
        lambda: read(service, furthest=0.5, chapters=(0.0, 0.5)),
        lambda: note_store.save_note(learner.username, task, new, source="replace"),
    )
    assert quiz.sets[0].chapter_index == 0
    assert service.note(task).note_digest == NOTE_DIGEST
    read(service, furthest=0.95, chapter_count=3, chapters=(0.95,), digest=note_digest(new))
    assert quiz.sets[0].chapter_index == 1
    note = service.note(task)
    assert note.note_digest == note_digest(new)
    assert [c.read_fraction for c in note.chapters] == [0.95, 0.0, 0.5]


def test_refreshes_place_quizzes_in_the_same_order_as_progress(
    service, directory, quiz, monkeypatch
):
    task = "lecture-1"
    original = note_of(("A", "a"), ("B", "b"))
    middle = note_of(("A", "c"), ("B", "c"))
    latest = note_of(("A", "a"), ("B", "c"), ("C", "a"))
    directory.add(task, original)
    quiz.sets = [quiz_set(task, 0, note_chapters(original, task))]
    quiz.scores["s1"] = QuizResult(1, 1)
    read(service, chapter_count=2, chapters=(0.95,), digest=note_digest(original))
    service.set_chapter_complete(task, 0, True, note_digest(original), 2)
    directory.add(task, middle)

    def refresh_latest():
        directory.add(task, latest)
        read(service, chapter_count=3, chapters=(), digest=note_digest(latest), relink=True)

    _contend(
        monkeypatch, quiz, "list_sets",
        lambda: read(service, chapter_count=2, chapters=(), digest=note_digest(middle), relink=True),
        refresh_latest,
    )
    assert quiz.sets[0].chapter_index == 0
    assert service.note(task).note_digest == note_digest(latest)
    assert _progress_by_title(service) == {
        "A": (0.95, True, 1.0), "B": (0.0, False, None), "C": (0.0, False, None)
    }


def test_a_quiz_read_rechecks_both_text_and_sets_after_waiting_for_a_refresh(
    service, users, directory, points, quiz, monkeypatch
):
    task = "lecture-1"
    quiz.sets = [quiz_set(task, 0, note_chapters(NOTE, task))]
    quiz.scores["s1"] = QuizResult(1, 1)
    latest = "## New\nnew\n" + NOTE[NOTE.index("## Paging"):]
    directory.add(task, latest)
    links = []

    def link(task_id):
        links.append((task_id, locking.active_transaction()))

    quizzes = QuizService(
        quiz, None, points, directory, Learner(users[0], "reader"),
        choose_model=lambda: None, link_progress=link,
    )

    # The optimistic read sees another text and the set at 0. After the refresh
    # the current text puts the set at 1, and that placement is already stored.
    other = "## Other\nother\n" + latest
    latest_note = directory.notes[task]

    def get_quizzes():
        snapshots = iter([NoteText(task, task, other), latest_note])
        monkeypatch.setattr(directory, "note", lambda _: next(snapshots))
        return quizzes.current_sets(task)

    _, current = _contend(
        monkeypatch, quiz, "list_sets",
        lambda: read(service, chapter_count=3, chapters=(), digest=note_digest(latest)), get_quizzes,
    )
    assert [(s.quiz_set.id, s.chapter_index) for s in current] == [("s1", 1)]
    assert quiz.sets[0].chapter_index == 1
    assert links == []

    monkeypatch.setattr(directory, "note", lambda _: NoteText(task, task, other))
    assert quizzes.current_sets(task)[0].chapter_index == 2
    assert links == [(task, None)]


def test_a_quiz_and_read_lost_before_the_upgrade_wait_for_their_own_chapter(
    progress_store: ProgressStore, placement_quizzes: QuizStore, users: tuple[str, str],
    points: Points, directory: Directory, clock: Clock,
) -> None:
    setup = _legacy_multiplication(progress_store, placement_quizzes, users, points, directory, clock)
    task = setup.task
    # Before the upgrade the note lost Multiplication: only Other remained.
    other_digest = _set_note(directory, (setup.other,))
    read(setup.progress, chapters=(), chapter_count=1, digest=other_digest, relink=True)

    def keep_old_outline(state: NoteProgressState | None) -> NoteProgressState:
        assert state is not None
        [stored] = state.reads
        return replace(state, reads=(replace(stored, outline=setup.outline),))

    progress_store.update(users[0], task, keep_old_outline)

    # Opening the note leaves both lost records waiting for their own chapter.
    assert _progress_by_title(setup.progress) == {"Other": (0.0, False, None)}
    [lost] = placement_quizzes.list_sets(users[0], task)
    assert lost.chapter_index is None
    assert lost.chapter_title == lost.placed_title == "Multiplication"
    assert lost.chapter_digest == lost.placed_digest == setup.mark.digest
    assert lost.placed_outline == setup.outline

    # Exponentiation has the same old digest but another title, so it stays empty.
    _report_new_text(
        setup.progress, directory, (setup.other, ("Exponentiation", setup.body.replace("*", "**")))
    )
    assert _progress_by_title(setup.progress) == {
        "Other": (0.0, False, None),
        "Exponentiation": (0.0, False, None),
    }
    assert setup.quizzes.current_sets(task) == []
    [waiting] = placement_quizzes.list_sets(users[0], task)
    assert waiting.chapter_index is None
    assert waiting.chapter_digest == waiting.placed_digest == setup.mark.digest

    # Restoring Multiplication gives its read, completion mark and quiz score back.
    _report_new_text(setup.progress, directory, (("Multiplication", setup.body), setup.other))
    assert _progress_by_title(setup.progress)["Multiplication"] == (1.0, True, 1.0)
    [current] = setup.quizzes.current_sets(task)
    assert not current.stale


def test_a_renamed_legacy_record_returns_to_its_restored_original(
    progress_store: ProgressStore, placement_quizzes: QuizStore, users: tuple[str, str],
    points: Points, directory: Directory, clock: Clock,
) -> None:
    setup = _legacy_multiplication(progress_store, placement_quizzes, users, points, directory, clock)
    task = setup.task
    products = (
        ("Intro", "Overview"),
        ("Products", setup.body + "\n\nExample: 2 × 3 = 6."),
        setup.other,
    )
    products_digest = _set_note(directory, products)
    chapters = note_chapters(directory.notes[task].text, "Lecture 1")
    legacy = outline_of(chapters, legacy=True)
    records = (
        ChapterRecord(0, "Intro", 0.0, ()),
        ChapterRecord(1, "Products", 1.0, (), True),
        ChapterRecord(2, "Other", 0.0, ()),
    )

    def before_upgrade(state: NoteProgressState | None) -> NoteProgressState:
        assert state is not None
        return replace(
            state,
            chapters=records,
            reads=(ReadRecord(0, 1, setup.mark.digest, 1.0, True),),
            note_digest=products_digest,
            outline=legacy,
            chapters_digest=chapters_digest(chapters),
        )

    progress_store.update(users[0], task, before_upgrade)
    placement_quizzes.place_sets(
        users[0], {setup.old.id: ChapterPlace(1, "Products", legacy[1].digest, legacy)}
    )

    read(setup.progress, chapters=(), chapter_count=3, digest=products_digest, relink=True)
    assert _progress_by_title(setup.progress)["Products"] == (1.0, True, 1.0)
    [opened] = placement_quizzes.list_sets(users[0], task)
    assert opened.chapter_index == 1
    assert opened.chapter_digest == setup.mark.digest

    _report_new_text(setup.progress, directory, (("Multiplication", setup.body), setup.other))
    assert _progress_by_title(setup.progress)["Multiplication"] == (1.0, True, 1.0)
    [current] = setup.quizzes.current_sets(task)
    assert not current.stale


def test_a_code_title_quiz_and_read_wait_through_two_candidate_chapters(
    progress_store: ProgressStore, placement_quizzes: QuizStore, users: tuple[str, str],
    points: Points, directory: Directory, clock: Clock,
) -> None:
    setup = _legacy_multiplication(
        progress_store, placement_quizzes, users, points, directory, clock, title="`a * b`"
    )
    task = setup.task
    other_digest = _set_note(directory, (setup.other,))
    read(setup.progress, chapters=(), chapter_count=1, digest=other_digest, relink=True)
    [lost] = placement_quizzes.list_sets(users[0], task)
    assert lost.chapter_index is None
    assert lost.chapter_digest == lost.placed_digest == setup.mark.digest

    both = (setup.other, ("Multiplication", setup.body), ("`a ** b`", setup.body.replace("*", "**")))
    _report_new_text(setup.progress, directory, both)
    assert _progress_by_title(setup.progress) == {
        "Other": (0.0, False, None),
        "Multiplication": (0.0, False, None),
        "a ** b": (0.0, False, None),
    }
    assert setup.quizzes.current_sets(task) == []
    [waiting] = placement_quizzes.list_sets(users[0], task)
    assert waiting.chapter_index is None
    assert waiting.chapter_digest == waiting.placed_digest == setup.mark.digest

    _report_new_text(setup.progress, directory, (("`a * b`", setup.body), setup.other))
    assert _progress_by_title(setup.progress)["a * b"] == (1.0, True, 1.0)
    [current] = setup.quizzes.current_sets(task)
    assert not current.stale


@pytest.mark.parametrize("way", ["both_pasted", "added_before_open", "retitled"])
def test_a_waiting_legacy_record_rejoins_its_chapter_beside_a_new_read(
    progress_store: ProgressStore, placement_quizzes: QuizStore, users: tuple[str, str],
    points: Points, directory: Directory, clock: Clock, way: str,
) -> None:
    title = "Multiplication" if way == "retitled" else "`a * b`"
    setup = _legacy_multiplication(
        progress_store, placement_quizzes, users, points, directory, clock, title=title
    )
    task = setup.task
    if way in ("both_pasted", "retitled"):
        other_digest = _set_note(directory, (setup.other,))
        read(setup.progress, chapters=(), chapter_count=1, digest=other_digest, relink=True)
    if way == "both_pasted":
        middle = (setup.other, ("Multiplication", setup.body), ("`a ** b`", setup.body.replace("*", "**")))
        reported = 1
    elif way == "added_before_open":
        middle = ((title, setup.body), setup.other, ("`a ** b`", setup.body.replace("*", "**")))
        reported = 0
    else:
        middle = (("Products", setup.body), setup.other)
        reported = 0
    middle_digest = _set_note(directory, middle)
    readings = tuple(0.4 if index == reported else 0.0 for index in range(len(middle)))
    read(setup.progress, chapters=readings, chapter_count=len(middle), digest=middle_digest, relink=True)
    read(setup.progress, chapters=readings, chapter_count=len(middle), digest=middle_digest)
    middle_titles = [chapter.title for chapter in note_chapters(note_of(*middle), "Lecture 1")]
    assert _progress_by_title(setup.progress) == {
        chapter_title: (0.4 if index == reported else 0.0, False, None)
        for index, chapter_title in enumerate(middle_titles)
    }
    assert setup.quizzes.current_sets(task) == []

    restored_chapters = ((title, setup.body), setup.other)
    restored_digest = _set_note(directory, restored_chapters)
    _report_new_text(setup.progress, directory, restored_chapters)
    restored_titles = [chapter.title for chapter in note_chapters(note_of(*restored_chapters), "Lecture 1")]
    expected_restored = {
        restored_titles[0]: (1.0, True, 1.0),
        restored_titles[1]: (0.0, False, None),
    }
    assert _progress_by_title(setup.progress) == expected_restored
    [current] = setup.quizzes.current_sets(task)
    assert not current.stale

    read(setup.progress, chapters=(), chapter_count=2, digest=restored_digest, relink=True)
    assert _progress_by_title(setup.progress) == expected_restored
    [again] = setup.quizzes.current_sets(task)
    assert not again.stale
