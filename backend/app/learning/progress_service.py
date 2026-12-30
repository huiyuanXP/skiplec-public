"""Progress use cases: record reading, and report completion per note, lesson list and course.

The terms are the project's: a course holds lessons (Markdown notes), a lesson holds
chapters (its H2 sections), a chapter holds knowledge points (the user's terms that appear
in it). `completion.py` owns the arithmetic; this module joins it with storage:

- the reader reports how far each chapter was read, tagged with the digest of the note text the
  chapter numbers refer to (`save_reading`); `progress_merge.py` follows each stored read and
  manual mark to its chapter after the note changes. When the note text digest moved away from
  the stored one, `save_reading` reads the note text once to refresh the chapter structure, the
  points inside each chapter and the chapter each quiz set belongs to;
- the same refresh runs on the first report of a note, on `relink`, and after `RELINK_AFTER`, so
  every aggregate afterwards reads the database only;
- notes the learner never opened have no chapters and count as 0, unread, to verify.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping, Sequence
from contextlib import AbstractContextManager, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from typing import Protocol

from app.learning import knowledge_backend
from app.learning.chapters import Chapter, chapter_terms, note_chapters
from app.learning.completion import (
    Aggregate,
    ChapterCompletion,
    PointInput,
    PointProgress,
    ProgressStatus,
    QuizResult,
    ReviewStatus,
    aggregate,
    assess_point,
    chapter_completion,
)
from app.learning.models import MatchPoint
from app.learning.progress_merge import (
    NoteStructure,
    ReadBatch,
    matches_chapters,
    merge_report,
    reset_reading,
    set_complete,
)
from app.learning.progress_merge import (
    note_digest as text_digest,
)
from app.learning.progress_store import (
    MAX_POINTS_PER_CHAPTER,
    NoteProgressRecord,
    NoteProgressState,
    ProgressStore,
    from_permille,
    to_permille,
)
from app.learning.quiz_placement import current_sets, moved_sets, place
from app.learning.quiz_store import ChapterPlace, QuizSet
from app.learning.service import PointNames

# The chapter structure is re-derived from the note text at most this often while reading.
RELINK_AFTER = timedelta(hours=1)
# Notes considered per request (a course page, the course cards).
MAX_LESSONS = 300
QUEUE_LIMIT = 20


_Meanings = dict[str, dict[str, str]]
_quiz_meanings: ContextVar[dict[str, _Meanings] | None] = ContextVar("quiz_meanings", default=None)


@contextmanager
def shared_quiz_meanings() -> Iterator[None]:
    """A quiz and its progress refresh use the same meanings even across a model call."""
    token = _quiz_meanings.set({})
    try:
        yield
    finally:
        _quiz_meanings.reset(token)


def chapter_meanings(user: str) -> _Meanings:
    snapshot = _quiz_meanings.get()
    if snapshot is None:
        return knowledge_backend.get_suggestion_store().meanings(user)
    if user not in snapshot:
        snapshot[user] = knowledge_backend.get_suggestion_store().meanings(user)
    return snapshot[user]


class NoteNotFoundError(LookupError):
    """The user has no such Markdown note."""


class CourseNotFoundError(LookupError):
    """The user has no such course."""


class ChapterNotFoundError(LookupError):
    """The note has no stored chapter with this index."""


class ChaptersChangedError(ValueError):
    """The reported text or chapter count differs from the stored chapters."""


@dataclass(frozen=True)
class NoteText:
    task_id: str
    title: str
    text: str


@dataclass(frozen=True)
class LessonRef:
    task_id: str
    title: str
    course_id: str | None
    sort_order: int = 0


@dataclass(frozen=True)
class CourseRef:
    id: str
    name: str


class PointSource(Protocol):
    def list_match_points(self, clerk_user_id: str) -> list[MatchPoint]: ...

    def answered_points(self, clerk_user_id: str, point_ids: Collection[str]) -> set[str]: ...


class QuizSource(Protocol):
    def list_sets(self, clerk_user_id: str, task_id: str) -> list[QuizSet]: ...

    def place_sets(self, clerk_user_id: str, places: Mapping[str, ChapterPlace]) -> None: ...

    def chapter_results(
        self, clerk_user_id: str, task_ids: Collection[str]
    ) -> dict[str, dict[int, QuizResult]]: ...


class NoteDirectory(Protocol):
    """The user's notes and courses; a note or course of someone else is simply absent."""

    def locked(self, task_id: str) -> AbstractContextManager[None]: ...

    def note(self, task_id: str) -> NoteText | None: ...

    def text_at(self, task_id: str, when: datetime) -> str | None:
        """The note's text at ``when``; None when no reliable version names it."""
        ...

    def lessons(self) -> list[LessonRef]:
        """The user's Markdown notes."""
        ...

    def courses(self) -> list[CourseRef]:
        """The user's courses in display order."""
        ...


@dataclass(frozen=True)
class ChapterQuiz:
    """The chapter's current quiz set: its size, what was closed or answered correctly, and staleness."""

    total: int
    closed: int
    correct: int
    stale: bool


@dataclass(frozen=True)
class ChapterView:
    index: int
    title: str
    read_fraction: float
    completion: ChapterCompletion
    points: tuple[PointProgress, ...]
    manual_complete: bool = False
    quiz: ChapterQuiz | None = None


@dataclass(frozen=True)
class QueuedPoint:
    point: PointProgress
    task_id: str
    lesson_title: str


@dataclass(frozen=True)
class NoteView:
    task_id: str
    title: str
    opened: bool
    last_read_at: datetime | None
    note_digest: str
    furthest_fraction: float
    summary: Aggregate
    chapters: tuple[ChapterView, ...]
    due_count: int
    at_risk_count: int
    review_queue: tuple[PointProgress, ...]


@dataclass(frozen=True)
class LessonView:
    task_id: str
    title: str
    opened: bool
    last_read_at: datetime | None
    summary: Aggregate
    due_count: int
    at_risk_count: int


@dataclass(frozen=True)
class PaperProgressView:
    paper_id: str
    read_fraction: float
    opened: bool


@dataclass(frozen=True)
class LessonScore:
    """A lesson seen by its course: the note's aggregate as one scored child."""

    completion: float
    to_verify: bool
    status: ProgressStatus

    @classmethod
    def of(cls, note: NoteView) -> LessonScore:
        return cls(note.summary.completion, note.summary.to_verify, note.summary.status)


@dataclass(frozen=True)
class CourseView:
    id: str
    name: str
    summary: Aggregate
    lessons: tuple[LessonView, ...]
    due_count: int
    at_risk_count: int
    review_queue: tuple[QueuedPoint, ...]
    truncated: bool


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _natural_key(title: str) -> list[object]:
    return [int(part) if part.isdigit() else part.casefold() for part in re.split(r"(\d+)", title)]


def _input(point: MatchPoint, answered: bool) -> PointInput:
    return PointInput(
        id=point.id,
        term=point.term,
        kind=point.kind,
        mastery=point.mastery,
        mastery_source=point.mastery_source,
        review_step=point.review_step,
        next_review_at=point.next_review_at,
        answered=answered,
    )


def _linked_point_ids(
    records: Iterable[NoteProgressRecord | None], points: Mapping[str, MatchPoint]
) -> set[str]:
    return {
        point_id
        for record in records
        if record is not None
        for chapter in record.chapters
        for point_id in chapter.point_ids
        if point_id in points
    }


def _queue_order(point: PointProgress) -> tuple[int, datetime]:
    due_first = 0 if point.review is ReviewStatus.DUE else 1
    return due_first, point.next_review_at or datetime.max.replace(tzinfo=timezone.utc)


def _last_read_at(record: NoteProgressRecord | None) -> datetime | None:
    # A reset updates the timestamp and keeps the chapter structure.
    if record and (
        record.furthest_fraction > 0 or any(c.read_fraction > 0 or c.manual_complete for c in record.chapters)
    ):
        return record.updated_at
    return None


class ProgressService:
    def __init__(
        self,
        progress: ProgressStore,
        knowledge: PointSource,
        notes: NoteDirectory,
        quiz: QuizSource,
        clerk_user_id: str,
        clock: Callable[[], datetime] = _utc_now,
    ) -> None:
        self._progress = progress
        self._knowledge = knowledge
        self._notes = notes
        self._quiz = quiz
        self._user = clerk_user_id
        self._clock = clock

    # --- reading ---

    def save_reading(
        self,
        task_id: str,
        *,
        furthest_fraction: float,
        reads: Mapping[int, float],
        note_digest: str | None = None,
        chapter_count: int | None = None,
        relink: bool = False,
        earlier: Sequence[ReadBatch] = (),
    ) -> NoteProgressRecord:
        """Merge a report and return everything read of the note so far."""
        batches = [*earlier, ReadBatch(note_digest, chapter_count, reads)]

        def merge(state: NoteProgressState | None, structure: NoteStructure | None = None) -> NoteProgressState:
            return merge_report(state, furthest_fraction=furthest_fraction, batches=batches, structure=structure)

        if not relink:
            now = self._clock()

            def merge_if_fresh(state: NoteProgressState | None) -> NoteProgressState | None:
                if (
                    state is None
                    or not state.note_digest
                    or state.linked_at is None
                    or now - state.linked_at > RELINK_AFTER
                    or (note_digest is not None and note_digest != state.note_digest)
                ):
                    return None
                return merge(state)

            saved = self._progress.update(self._user, task_id, merge_if_fresh)
            if saved is not None:
                return saved

        # Release the row lock before waiting for the note. A refresh takes the note lock first.
        with self._notes.locked(task_id):
            stored = self._progress.get_note_progress(self._user, task_id)
            note = self._notes.note(task_id)
            if note is None:
                raise NoteNotFoundError(task_id)
            chapters = note_chapters(note.text, note.title)
            structure = self._structure(note, chapters, self._clock(), stored)
            saved = self._progress.update(self._user, task_id, lambda state: merge(state, structure))
            assert saved is not None
            self._place_quiz(task_id, chapters)
            return saved

    def reset_reading(self, task_id: str) -> None:
        """Set one note's reading progress back to zero; ownership is checked first."""
        if self._notes.note(task_id) is None:
            raise NoteNotFoundError(task_id)
        self._progress.update(self._user, task_id, reset_reading)

    def set_chapter_complete(
        self, task_id: str, chapter_index: int, complete: bool, note_digest: str, chapter_count: int
    ) -> NoteView:
        """Mark one stored chapter complete or clear the mark, then return the refreshed note view."""
        note = self._notes.note(task_id)
        if note is None:
            raise NoteNotFoundError(task_id)
        record = self._progress.update(
            self._user,
            task_id,
            lambda state: set_complete(state, chapter_index, complete, note_digest, chapter_count),
        )
        if record is None:
            stored = self._progress.get_note_progress(self._user, task_id)
            if stored is not None and not matches_chapters(stored, note_digest, chapter_count):
                raise ChaptersChangedError("The note's chapters changed since they were read")
            raise ChapterNotFoundError(f"{task_id}:{chapter_index}")
        return self._view(note, record)

    def _place_quiz(self, task_id: str, chapters: Sequence[Chapter]) -> None:
        """Move each quiz set to the chapter it belongs to in the text just read."""
        sets = self._quiz.list_sets(self._user, task_id)
        if moved := moved_sets(sets, place(sets, chapters)):
            self._quiz.place_sets(self._user, moved)

    def _structure(
        self,
        note: NoteText,
        chapters: Sequence[Chapter],
        linked_at: datetime,
        stored: NoteProgressRecord | None,
    ) -> NoteStructure:
        names = PointNames(self._knowledge.list_match_points(self._user), chapter_meanings(self._user))
        point_ids = tuple(
            tuple(chapter_terms(chapter, names, note.task_id)[:MAX_POINTS_PER_CHAPTER]) for chapter in chapters
        )
        baseline = None
        if (
            stored is not None
            and stored.note_digest == ""
            and stored.chapters
            and stored.linked_at is not None
        ):
            text = self._notes.text_at(note.task_id, stored.linked_at)
            if text is not None:
                baseline = tuple(note_chapters(text, stored.chapters[0].title))
        return NoteStructure(
            text_digest(note.text), tuple(chapters), point_ids, linked_at, baseline
        )

    # --- reports ---

    def note(self, task_id: str) -> NoteView:
        note = self._notes.note(task_id)
        if note is None:
            raise NoteNotFoundError(task_id)
        return self._view(note, self._progress.get_note_progress(self._user, task_id))

    def _view(self, note: NoteText, record: NoteProgressRecord | None) -> NoteView:
        points = self._points_by_id()
        answered = self._knowledge.answered_points(self._user, _linked_point_ids([record], points))
        quiz = self._quiz.chapter_results(self._user, [note.task_id]).get(note.task_id, {})
        summaries = self._quiz_summaries(note)
        return self._note_view(
            note.task_id, note.title, record, points, answered, quiz, self._clock(), summaries
        )

    def _quiz_summaries(self, note: NoteText) -> dict[int, ChapterQuiz]:
        sets = self._quiz.list_sets(self._user, note.task_id)
        if not sets:
            return {}
        chapters = note_chapters(note.text, note.title)
        placed = current_sets(sets, place(sets, chapters))
        summaries: dict[int, ChapterQuiz] = {}
        for index, chapter_set in placed.items():
            questions = chapter_set.quiz_set.questions
            settled = [question for question in questions if question.settlement is not None]
            summaries[index] = ChapterQuiz(
                total=len(questions),
                closed=len(settled),
                correct=sum(
                    1
                    for question in settled
                    if question.settlement is not None and question.settlement.correct is True and not question.voided
                ),
                stale=chapter_set.stale,
            )
        return summaries

    # --- papers ---

    def paper_progress(self, paper_id: str) -> PaperProgressView:
        """The paper's stored furthest fraction; an untouched paper is unopened at zero."""
        record = self._progress.get_note_progress(self._user, paper_id)
        return PaperProgressView(
            paper_id,
            record.furthest_fraction if record is not None else 0.0,
            record is not None,
        )

    def save_paper_reading(self, paper_id: str, furthest_fraction: float) -> PaperProgressView:
        """Keep the larger of the stored and reported fractions; opening a paper creates its row."""
        value = from_permille(to_permille(furthest_fraction))

        def change(state: NoteProgressState | None) -> NoteProgressState:
            if state is None:
                return NoteProgressState(furthest_fraction=value)
            if value <= state.furthest_fraction:
                return state
            return replace(state, furthest_fraction=value)

        record = self._progress.update(self._user, paper_id, change)
        assert record is not None
        return PaperProgressView(paper_id, record.furthest_fraction, True)

    def course(self, course_id: str) -> CourseView:
        course = next((c for c in self._notes.courses() if c.id == course_id), None)
        if course is None:
            raise CourseNotFoundError(course_id)
        return self._course_views([course])[0]

    def courses(self) -> list[CourseView]:
        return self._course_views(self._notes.courses())

    def _points_by_id(self) -> dict[str, MatchPoint]:
        return {point.id: point for point in self._knowledge.list_match_points(self._user)}

    def _lessons_by_course(self) -> dict[str, list[LessonRef]]:
        grouped: dict[str, list[LessonRef]] = {}
        for lesson in sorted(self._notes.lessons(), key=lambda item: (item.sort_order, _natural_key(item.title))):
            if lesson.course_id:
                grouped.setdefault(lesson.course_id, []).append(lesson)
        return grouped

    def _course_views(self, courses: Sequence[CourseRef]) -> list[CourseView]:
        grouped = self._lessons_by_course()
        budget = MAX_LESSONS
        chosen: dict[str, list[LessonRef]] = {}
        for course in courses:
            lessons = grouped.get(course.id, [])
            chosen[course.id] = lessons[:budget]
            budget -= len(chosen[course.id])
        task_ids = [lesson.task_id for lessons in chosen.values() for lesson in lessons]
        records = self._progress.list_note_progress(self._user, task_ids) if task_ids else {}
        results = self._quiz.chapter_results(self._user, task_ids) if task_ids else {}
        points = self._points_by_id()
        answered = self._knowledge.answered_points(
            self._user, _linked_point_ids(records.values(), points)
        )
        now = self._clock()
        views: list[CourseView] = []
        for course in courses:
            notes = [
                self._note_view(
                    lesson.task_id,
                    lesson.title,
                    records.get(lesson.task_id),
                    points,
                    answered,
                    results.get(lesson.task_id, {}),
                    now,
                )
                for lesson in chosen[course.id]
            ]
            queue: dict[str, QueuedPoint] = {}
            for note in notes:
                for point in note.review_queue:
                    queue.setdefault(point.id, QueuedPoint(point, note.task_id, note.title))
            ordered = sorted(queue.values(), key=lambda item: _queue_order(item.point))
            views.append(
                CourseView(
                    id=course.id,
                    name=course.name,
                    summary=aggregate(LessonScore.of(note) for note in notes),
                    lessons=tuple(
                        LessonView(
                            note.task_id,
                            note.title,
                            note.opened,
                            note.last_read_at,
                            note.summary,
                            note.due_count,
                            note.at_risk_count,
                        )
                        for note in notes
                    ),
                    due_count=sum(item.point.review is ReviewStatus.DUE for item in ordered),
                    at_risk_count=sum(item.point.review is ReviewStatus.AT_RISK for item in ordered),
                    review_queue=tuple(ordered[:QUEUE_LIMIT]),
                    truncated=len(chosen[course.id]) < len(grouped.get(course.id, [])),
                )
            )
        return views

    @staticmethod
    def _note_view(
        task_id: str,
        title: str,
        record: NoteProgressRecord | None,
        points: Mapping[str, MatchPoint],
        answered: Collection[str],
        quiz: Mapping[int, QuizResult],
        now: datetime,
        quiz_summaries: Mapping[int, ChapterQuiz] | None = None,
    ) -> NoteView:
        chapters: list[ChapterView] = []
        queue: dict[str, PointProgress] = {}
        for chapter in record.chapters if record else ():
            assessed = tuple(
                assess_point(_input(points[pid], pid in answered), now)
                for pid in chapter.point_ids
                if pid in points
            )
            chapters.append(
                ChapterView(
                    chapter.index,
                    chapter.title,
                    chapter.read_fraction,
                    chapter_completion(
                        chapter.read_fraction,
                        assessed,
                        quiz.get(chapter.index),
                        manual_complete=chapter.manual_complete,
                    ),
                    assessed,
                    chapter.manual_complete,
                    (quiz_summaries or {}).get(chapter.index),
                )
            )
            for point in assessed:
                if point.review in (ReviewStatus.DUE, ReviewStatus.AT_RISK):
                    queue.setdefault(point.id, point)
        ordered = sorted(queue.values(), key=_queue_order)
        return NoteView(
            task_id=task_id,
            title=title,
            opened=record is not None,
            last_read_at=_last_read_at(record),
            note_digest=record.note_digest if record else "",
            furthest_fraction=record.furthest_fraction if record else 0.0,
            summary=aggregate(chapter.completion for chapter in chapters),
            chapters=tuple(chapters),
            due_count=sum(point.review is ReviewStatus.DUE for point in ordered),
            at_risk_count=sum(point.review is ReviewStatus.AT_RISK for point in ordered),
            review_queue=tuple(ordered),
        )
