"""Progress API: report reading, read completion per note, paper, course and for every course.

Mounted at `/api/progress`. Every route is scoped to the authenticated user; a note, paper
or course that belongs to someone else answers 404, the same as one that does not exist.
An unreadable store answers 503 so the reader can retry instead of treating the document
as gone.

  PUT /notes/{task_id}/reading   Merge a reading report of the current text and any earlier
                                 texts still undelivered (furthest fraction and chapter reads)
  POST /notes/{task_id}/reading/reset   Set one note's reading progress back to zero
  PUT /notes/{task_id}/chapters/{chapter_index}/completion   Mark or unmark a chapter complete
  GET /notes/{task_id}           Chapters, knowledge points and current quiz summary of one note
  PUT /papers/{paper_id}/reading Keep the furthest read fraction of a paper
  GET /papers/{paper_id}         The furthest read fraction of a paper
  GET /courses                   One card per course: completion, last read and a preview of its lessons
  GET /courses/{course_id}       The course's lessons with completion and its review queue
"""

from __future__ import annotations

import re
from contextlib import AbstractContextManager
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, model_validator
from sqlmodel import Session

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.kernel.note_source import UserNoteSource
from app.kernel.operations import OperationCaller, execute_operation
from app.learning.chapters import MAX_CHAPTERS
from app.learning.completion import Aggregate, ChapterCompletion, PointProgress, read_status
from app.learning.knowledge_backend import get_knowledge_store
from app.learning.progress_merge import ReadBatch
from app.learning.progress_service import (
    ChapterNotFoundError,
    ChapterQuiz,
    ChaptersChangedError,
    CourseNotFoundError,
    CourseRef,
    CourseView,
    LessonRef,
    LessonView,
    NoteDirectory,
    NoteNotFoundError,
    NoteText,
    NoteView,
    PaperProgressView,
    ProgressService,
    QueuedPoint,
)
from app.learning.progress_store import ProgressStore
from app.learning.quiz_backend import get_quiz_store
from app.learning.sqlalchemy_progress_store import SqlAlchemyProgressStore
from app.notes import note_store, trash
from app.notes.course_store import get_course_store
from app.notes.routes import list_user_notes
from app.persistence.reading_progress import DataApiProgressStore

router = APIRouter(route_class=trash.NoteRoute)

# Lessons shown on a course card; the lesson list shows them all.
CARD_PREVIEW_LESSONS = 6
_UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")


def get_progress_store() -> ProgressStore:
    """The store of the configured persistence backend."""
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        return DataApiProgressStore()
    return SqlAlchemyProgressStore(lambda: Session(engine))


class UserNotes:
    """The signed-in user's notes and courses, read from their own namespace."""

    def __init__(self, user: CurrentUser) -> None:
        self._user = user
        self._source = UserNoteSource(user, strict=True)

    def locked(self, task_id: str) -> AbstractContextManager[None]:
        return note_store.note_lock(self._user.username, task_id)

    def note(self, task_id: str) -> NoteText | None:
        found = self._source.note(task_id)
        return None if found is None else NoteText(found.task_id, found.title, found.text)

    def text_at(self, task_id: str, when: datetime) -> str | None:
        return note_store.text_at(self._user.username, task_id, when)

    def lessons(self) -> list[LessonRef]:
        return [
            LessonRef(item.task_id, item.display_name or item.task_id, item.course_id, item.sort_order)
            for item in list_user_notes(self._user)
            if item.note_type == "markdown"
        ]

    def courses(self) -> list[CourseRef]:
        return [CourseRef(course.id, course.name) for course in get_course_store().list_courses(self._user.clerk_user_id)]


def get_progress_service(current_user: CurrentUser = Depends(get_current_user)) -> ProgressService:
    directory: NoteDirectory = UserNotes(current_user)
    return ProgressService(
        get_progress_store(), get_knowledge_store(), directory, get_quiz_store(), current_user.clerk_user_id
    )


# --- Request / response models ---


ChapterCount = Annotated[int, Field(strict=True, ge=1, le=MAX_CHAPTERS)]


class ChapterRead(BaseModel):
    index: int = Field(..., ge=0, lt=MAX_CHAPTERS)
    read_fraction: float = Field(..., ge=0, le=1)


class EarlierReads(BaseModel):
    # Reads measured on an earlier text of the same note, not yet delivered.
    note_digest: str = Field(..., pattern=r"^[0-9a-f]{64}$")
    chapter_count: ChapterCount
    chapters: list[ChapterRead] = Field(default_factory=list, max_length=MAX_CHAPTERS)


class ReadingReport(BaseModel):
    furthest_fraction: float = Field(..., ge=0, le=1)
    chapters: list[ChapterRead] = Field(default_factory=list, max_length=MAX_CHAPTERS)
    # The digest of the note text the chapter indexes refer to.
    note_digest: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    chapter_count: ChapterCount | None = None
    # Ask the server to re-derive chapter titles and knowledge-point links from the note text.
    relink: bool = False
    # Reports of earlier texts, oldest first; the server applies them before this one.
    earlier: list[EarlierReads] = Field(default_factory=list, max_length=20)

    @model_validator(mode="after")
    def _identify_chapters(self) -> ReadingReport:
        if self.chapters and (self.note_digest is None or self.chapter_count is None):
            raise ValueError("note_digest and chapter_count are required with chapters")
        return self


class ChapterCompletionRequest(BaseModel):
    complete: bool
    # Empty for a migrated note that has not been opened with its text digest yet.
    note_digest: str
    chapter_count: ChapterCount


class PaperReadingReport(BaseModel):
    furthest_fraction: float = Field(..., ge=0, le=1)


class PaperProgressResponse(BaseModel):
    paper_id: str
    read_fraction: float
    opened: bool


class ReadingSaved(BaseModel):
    """What is stored after a report: the reader seeds its chapter status from it."""

    success: bool = True
    furthest_fraction: float
    chapters: list[ChapterRead]
    note_digest: str


class SummaryResponse(BaseModel):
    completion: float
    status: str
    to_verify: bool
    total: int
    done: int
    started: int
    to_verify_count: int


class PointResponse(BaseModel):
    id: str
    term: str
    kind: str
    mastery: int
    effective_mastery: int
    verified: bool
    mastery_source: str
    review: str
    next_review_at: str | None


class QuizSummaryResponse(BaseModel):
    total: int
    closed: int
    correct: int
    stale: bool


class ChapterResponse(BaseModel):
    index: int
    title: str
    read_fraction: float
    read_status: str
    completion: float
    status: str
    to_verify: bool
    mastery_score: float | None
    quiz_score: float | None
    due_count: int
    at_risk_count: int
    manual_complete: bool
    quiz: QuizSummaryResponse | None
    points: list[PointResponse]


class NoteProgressResponse(BaseModel):
    task_id: str
    title: str
    opened: bool
    note_digest: str
    furthest_fraction: float
    summary: SummaryResponse
    chapters: list[ChapterResponse]
    due_count: int
    at_risk_count: int
    review_queue: list[PointResponse]


class LessonResponse(BaseModel):
    task_id: str
    title: str
    opened: bool
    last_read_at: str | None
    summary: SummaryResponse
    due_count: int
    at_risk_count: int


class QueuedPointResponse(BaseModel):
    task_id: str
    lesson_title: str
    point: PointResponse


class CourseProgressResponse(BaseModel):
    id: str
    name: str
    summary: SummaryResponse
    lessons: list[LessonResponse]
    due_count: int
    at_risk_count: int
    review_queue: list[QueuedPointResponse]
    truncated: bool


class CardLessonResponse(BaseModel):
    task_id: str
    title: str
    completion: float
    status: str


class CardLastReadResponse(BaseModel):
    task_id: str
    title: str
    completion: float
    at: str


class CourseCardResponse(BaseModel):
    id: str
    name: str
    summary: SummaryResponse
    lesson_count: int
    due_count: int
    at_risk_count: int
    lessons: list[CardLessonResponse]
    last_read: CardLastReadResponse | None


# --- Conversions ---


def _iso(value: datetime | None) -> str | None:
    return None if value is None else value.isoformat()


def _summary(summary: Aggregate) -> SummaryResponse:
    return SummaryResponse(
        completion=summary.completion,
        status=summary.status.value,
        to_verify=summary.to_verify,
        total=summary.total,
        done=summary.done,
        started=summary.started,
        to_verify_count=summary.to_verify_count,
    )


def _point(point: PointProgress) -> PointResponse:
    return PointResponse(
        id=point.id,
        term=point.term,
        kind=point.kind.value,
        mastery=point.mastery,
        effective_mastery=point.effective_mastery,
        verified=point.verified,
        mastery_source=point.mastery_source.value,
        review=point.review.value,
        next_review_at=_iso(point.next_review_at),
    )


def _quiz_summary(quiz: ChapterQuiz | None) -> QuizSummaryResponse | None:
    if quiz is None:
        return None
    return QuizSummaryResponse(
        total=quiz.total,
        closed=quiz.closed,
        correct=quiz.correct,
        stale=quiz.stale,
    )


def _chapter(
    index: int,
    title: str,
    read_fraction: float,
    completion: ChapterCompletion,
    points,
    manual_complete: bool = False,
    quiz: ChapterQuiz | None = None,
) -> ChapterResponse:
    return ChapterResponse(
        index=index,
        title=title,
        read_fraction=read_fraction,
        read_status=read_status(read_fraction).value,
        completion=completion.completion,
        status=completion.status.value,
        to_verify=completion.to_verify,
        mastery_score=completion.mastery_score,
        quiz_score=completion.quiz_score,
        due_count=completion.due_count,
        at_risk_count=completion.at_risk_count,
        manual_complete=manual_complete,
        quiz=_quiz_summary(quiz),
        points=[_point(point) for point in points],
    )


def _note(view: NoteView) -> NoteProgressResponse:
    return NoteProgressResponse(
        task_id=view.task_id,
        title=view.title,
        opened=view.opened,
        note_digest=view.note_digest,
        furthest_fraction=view.furthest_fraction,
        summary=_summary(view.summary),
        chapters=[
            _chapter(c.index, c.title, c.read_fraction, c.completion, c.points, c.manual_complete, c.quiz)
            for c in view.chapters
        ],
        due_count=view.due_count,
        at_risk_count=view.at_risk_count,
        review_queue=[_point(point) for point in view.review_queue],
    )


def _paper(view: PaperProgressView) -> PaperProgressResponse:
    return PaperProgressResponse(
        paper_id=view.paper_id,
        read_fraction=view.read_fraction,
        opened=view.opened,
    )


def _lesson(view: LessonView) -> LessonResponse:
    return LessonResponse(
        task_id=view.task_id,
        title=view.title,
        opened=view.opened,
        last_read_at=_iso(view.last_read_at),
        summary=_summary(view.summary),
        due_count=view.due_count,
        at_risk_count=view.at_risk_count,
    )


def _queued(item: QueuedPoint) -> QueuedPointResponse:
    return QueuedPointResponse(task_id=item.task_id, lesson_title=item.lesson_title, point=_point(item.point))


def _course(view: CourseView) -> CourseProgressResponse:
    return CourseProgressResponse(
        id=view.id,
        name=view.name,
        summary=_summary(view.summary),
        lessons=[_lesson(lesson) for lesson in view.lessons],
        due_count=view.due_count,
        at_risk_count=view.at_risk_count,
        review_queue=[_queued(item) for item in view.review_queue],
        truncated=view.truncated,
    )


def _last_read(view: CourseView) -> CardLastReadResponse | None:
    latest = max(
        ((lesson.last_read_at, lesson) for lesson in view.lessons if lesson.last_read_at is not None),
        key=lambda item: item[0],
        default=None,
    )
    if latest is None:
        return None
    when, lesson = latest
    at = _iso(when)
    assert at is not None
    return CardLastReadResponse(
        task_id=lesson.task_id, title=lesson.title, completion=lesson.summary.completion, at=at
    )


def _card(view: CourseView) -> CourseCardResponse:
    return CourseCardResponse(
        id=view.id,
        name=view.name,
        summary=_summary(view.summary),
        lesson_count=len(view.lessons),
        last_read=_last_read(view),
        due_count=view.due_count,
        at_risk_count=view.at_risk_count,
        lessons=[
            CardLessonResponse(
                task_id=lesson.task_id,
                title=lesson.title,
                completion=lesson.summary.completion,
                status=lesson.summary.status.value,
            )
            for lesson in view.lessons[:CARD_PREVIEW_LESSONS]
        ],
    )


# --- Routes ---


@router.put("/notes/{task_id}/reading", response_model=ReadingSaved)
def report_reading(
    task_id: str,
    body: ReadingReport,
    service: ProgressService = Depends(get_progress_service),
) -> ReadingSaved:
    reads = {chapter.index: chapter.read_fraction for chapter in body.chapters}
    earlier = [
        ReadBatch(
            report.note_digest,
            report.chapter_count,
            {chapter.index: chapter.read_fraction for chapter in report.chapters},
        )
        for report in body.earlier
    ]
    try:
        saved = service.save_reading(
            task_id,
            furthest_fraction=body.furthest_fraction,
            reads=reads,
            note_digest=body.note_digest,
            chapter_count=body.chapter_count,
            relink=body.relink,
            earlier=earlier,
        )
    except NoteNotFoundError:
        raise HTTPException(status_code=404, detail="Note not found") from None
    return ReadingSaved(
        furthest_fraction=saved.furthest_fraction,
        chapters=[ChapterRead(index=c.index, read_fraction=c.read_fraction) for c in saved.chapters],
        note_digest=saved.note_digest,
    )


@router.put("/papers/{paper_id}/reading", response_model=PaperProgressResponse)
def report_paper_reading(
    paper_id: str,
    body: PaperReadingReport,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperProgressResponse:
    return execute_operation(
        "progress.report_paper_reading",
        {"paper_id": paper_id, "furthest_fraction": body.furthest_fraction},
        OperationCaller.session(current_user),
    )


@router.get("/papers/{paper_id}", response_model=PaperProgressResponse)
def get_paper_progress(
    paper_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperProgressResponse:
    return execute_operation("progress.get_paper", {"paper_id": paper_id}, OperationCaller.session(current_user))


@router.post("/notes/{task_id}/reading/reset", response_model=NoteProgressResponse)
def reset_note_reading(
    task_id: str,
    service: ProgressService = Depends(get_progress_service),
) -> NoteProgressResponse:
    """Set a note's reading progress back to zero while keeping its chapter structure."""
    try:
        service.reset_reading(task_id)
        return _note(service.note(task_id))
    except NoteNotFoundError:
        raise HTTPException(status_code=404, detail="Note not found") from None


@router.put("/notes/{task_id}/chapters/{chapter_index}/completion", response_model=NoteProgressResponse)
def set_chapter_completion(
    task_id: str,
    chapter_index: int,
    body: ChapterCompletionRequest,
    service: ProgressService = Depends(get_progress_service),
) -> NoteProgressResponse:
    """Mark one chapter complete by hand or clear that mark; returns the refreshed note progress."""
    if chapter_index < 0 or chapter_index >= MAX_CHAPTERS:
        raise HTTPException(status_code=404, detail="Chapter not found")
    try:
        return _note(
            service.set_chapter_complete(task_id, chapter_index, body.complete, body.note_digest, body.chapter_count)
        )
    except NoteNotFoundError:
        raise HTTPException(status_code=404, detail="Note not found") from None
    except ChaptersChangedError:
        raise HTTPException(status_code=409, detail="The note's chapters changed; reload and try again") from None
    except ChapterNotFoundError:
        raise HTTPException(status_code=404, detail="Chapter not found") from None


@router.get("/notes/{task_id}", response_model=NoteProgressResponse)
def get_note_progress(
    task_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> NoteProgressResponse:
    return execute_operation("progress.get", {"task_id": task_id}, OperationCaller.session(current_user))


@router.get("/courses", response_model=list[CourseCardResponse])
def list_course_progress(service: ProgressService = Depends(get_progress_service)) -> list[CourseCardResponse]:
    return [_card(view) for view in service.courses()]


@router.get("/courses/{course_id}", response_model=CourseProgressResponse)
def get_course_progress(
    course_id: str,
    service: ProgressService = Depends(get_progress_service),
) -> CourseProgressResponse:
    if not _UUID.fullmatch(course_id):
        raise HTTPException(status_code=404, detail="Course not found")
    try:
        return _course(service.course(course_id))
    except CourseNotFoundError:
        raise HTTPException(status_code=404, detail="Course not found") from None
