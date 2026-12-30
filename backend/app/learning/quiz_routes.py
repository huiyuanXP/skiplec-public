"""Quick Check API: the quiz at the end of each chapter of a Markdown note.

Mounted at `/api/quiz`. Every route is scoped to the authenticated user; a note or question
that belongs to someone else, or whose note is in the trash, answers 404. An open question's
response carries no answer key, explanation, key points or source sentence.

  GET  /notes/{task_id}                                 The current set of each chapter
  POST /notes/{task_id}/chapters/{chapter_index}/sets   Write a chapter's set (billed like note generation)
  POST /questions/{question_id}/answer                  Answer one question once
  POST /questions/{question_id}/reveal                  Show the answer instead

The routes are synchronous: writing and judging wait for a model in the thread pool.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from app.auth.dependencies import CurrentUser, get_current_user
from app.cheatsheet.sources import UserNoteSource
from app.kernel.artifacts import OpContext, write_context
from app.learning.grading import choice_labels, key_unit
from app.learning.knowledge_backend import get_knowledge_service, get_knowledge_store
from app.learning.model_call import note_generation_model
from app.learning.models import ErrorCause, QuestionType
from app.learning.progress_routes import ChapterCount, get_progress_service
from app.learning.progress_service import ChapterNotFoundError, ChaptersChangedError, NoteNotFoundError
from app.learning.quiz_backend import get_quiz_store
from app.learning.quiz_generation import QuizMalformedError, QuizUngroundedError
from app.learning.quiz_judge import JudgementUnusableError
from app.learning.quiz_service import (
    AnswerConflictError,
    Answered,
    Learner,
    PlacedSet,
    QuestionNotFoundError,
    QuizService,
)
from app.learning.quiz_store import QuizQuestion, QuizStage
from app.notes import trash

router = APIRouter(route_class=trash.NoteRoute)

MAX_ANSWER_CHARS = 4_000


def get_quiz_service(current_user: CurrentUser = Depends(get_current_user)) -> QuizService:
    def link_progress(task_id: str) -> None:
        get_progress_service(current_user).save_reading(task_id, furthest_fraction=0.0, reads={}, relink=True)

    return QuizService(
        get_quiz_store(),
        get_knowledge_service(),
        get_knowledge_store(),
        UserNoteSource(current_user),
        Learner(current_user.clerk_user_id, current_user.username),
        choose_model=lambda: note_generation_model(current_user),
        link_progress=link_progress,
    )


# --- Request / response models ---


class CreateSetRequest(BaseModel):
    note_digest: str
    chapter_count: ChapterCount
    # The set the caller saw for this chapter; another current set is returned instead of written over.
    replaces: str | None = Field(default=None, max_length=64)


class AnswerRequest(BaseModel):
    # Choice answers are comma-separated labels; PostgreSQL text columns cannot store NUL.
    answer: str = Field(..., max_length=MAX_ANSWER_CHARS, pattern=r"^[^\x00]*$")


class ExampleStepResponse(BaseModel):
    step: str
    reason: str


class ExampleResponse(BaseModel):
    stem: str
    steps: list[ExampleStepResponse]
    answer: str


class OptionResponse(BaseModel):
    label: str
    text: str


class ResultResponse(BaseModel):
    """How a closed question ended, with everything the question kept back."""

    user_answer: str | None
    correct: bool | None
    reason: str | None
    error_cause: ErrorCause | None
    feedback: str
    expected_answer: str
    explanation: str
    key_points: list[str]
    source_sentence: str
    source_start: int
    source_end: int
    answered_at: str | None
    revealed_at: str | None


class QuestionResponse(BaseModel):
    id: str
    position: int
    stage: QuizStage
    question_type: QuestionType
    stem: str
    options: list[OptionResponse]
    multiple: bool
    decimals: int | None
    # The unit of a numeric answer; None for a pure number and for the other types.
    unit: str | None
    status: Literal["open", "answered", "revealed"]
    # None while the question is open.
    result: ResultResponse | None


class QuizSetResponse(BaseModel):
    id: str
    chapter_index: int
    chapter_title: str
    stale: bool
    created_at: str
    model: str
    dropped: int
    example: ExampleResponse | None
    questions: list[QuestionResponse]


class NoteQuizResponse(BaseModel):
    task_id: str
    chapters: list[QuizSetResponse]


class MasteryResponse(BaseModel):
    point_id: str
    term: str
    before: int
    after: int


class AnswerResultResponse(BaseModel):
    question: QuestionResponse
    mastery: MasteryResponse | None
    restated: bool


class RevealResponse(BaseModel):
    question: QuestionResponse


# --- Conversions ---


def _iso(value: datetime | None) -> str | None:
    return None if value is None else value.isoformat()


def _question(question: QuizQuestion) -> QuestionResponse:
    settlement = question.settlement
    result = None
    status: Literal["open", "answered", "revealed"] = "open"
    if settlement is not None:
        status = "answered" if settlement.answered_at is not None else "revealed"
        result = ResultResponse(
            user_answer=settlement.user_answer,
            correct=settlement.correct,
            reason=settlement.reason,
            error_cause=settlement.error_cause,
            feedback=settlement.feedback,
            expected_answer=question.expected_answer,
            explanation=question.explanation,
            key_points=list(question.key_points),
            source_sentence=question.source_sentence,
            source_start=question.source_start,
            source_end=question.source_end,
            answered_at=_iso(settlement.answered_at),
            revealed_at=_iso(settlement.revealed_at),
        )
    return QuestionResponse(
        id=question.id,
        position=question.position,
        stage=question.stage,
        question_type=question.question_type,
        stem=question.stem,
        options=[OptionResponse(label=option.label, text=option.text) for option in question.options],
        multiple=question.question_type is QuestionType.CHOICE and len(choice_labels(question.expected_answer)) > 1,
        decimals=question.decimals,
        unit=(key_unit(question.expected_answer) or None) if question.question_type is QuestionType.NUMERIC else None,
        status=status,
        result=result,
    )


def _set(placed: PlacedSet) -> QuizSetResponse:
    quiz_set, example = placed.quiz_set, placed.quiz_set.example
    return QuizSetResponse(
        id=quiz_set.id,
        chapter_index=placed.chapter_index,
        chapter_title=quiz_set.chapter_title,
        stale=placed.stale,
        created_at=quiz_set.created_at.isoformat(),
        model=quiz_set.model,
        dropped=quiz_set.dropped,
        example=None
        if example is None
        else ExampleResponse(
            stem=example.stem,
            steps=[ExampleStepResponse(step=item.step, reason=item.reason) for item in example.steps],
            answer=example.answer,
        ),
        questions=[_question(question) for question in quiz_set.questions],
    )


def _answered(answered: Answered) -> AnswerResultResponse:
    change = answered.mastery
    return AnswerResultResponse(
        question=_question(answered.question),
        mastery=None
        if change is None
        else MasteryResponse(point_id=change.point_id, term=change.term, before=change.before, after=change.after),
        restated=answered.restated,
    )


# A reply that nothing may be written from, by the code the client reads.
_UNUSABLE_REPLIES = {
    QuizMalformedError: "quiz_malformed",
    QuizUngroundedError: "quiz_ungrounded",
    JudgementUnusableError: "judgement_unusable",
}


@contextmanager
def _errors() -> Iterator[None]:
    try:
        yield
    except NoteNotFoundError:
        raise HTTPException(status_code=404, detail="Note not found") from None
    except ChaptersChangedError:
        raise HTTPException(status_code=409, detail="The note's chapters changed; reload and try again") from None
    except ChapterNotFoundError:
        raise HTTPException(status_code=404, detail="Chapter not found") from None
    except QuestionNotFoundError:
        raise HTTPException(status_code=404, detail="Question not found") from None
    except AnswerConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except tuple(_UNUSABLE_REPLIES) as exc:
        raise HTTPException(status_code=502, detail={"code": _UNUSABLE_REPLIES[type(exc)], "message": str(exc)}) from exc


def _question_id(raw: str) -> str:
    """Ids are UUIDs; anything else cannot name a question."""
    try:
        return str(UUID(raw))
    except ValueError:
        raise HTTPException(status_code=404, detail="Question not found") from None


# --- Routes ---


@router.get("/notes/{task_id}", response_model=NoteQuizResponse)
def get_note_quiz(task_id: str, service: QuizService = Depends(get_quiz_service)) -> NoteQuizResponse:
    with _errors():
        return NoteQuizResponse(task_id=task_id, chapters=[_set(item) for item in service.current_sets(task_id)])


@router.post("/notes/{task_id}/chapters/{chapter_index}/sets", response_model=QuizSetResponse, status_code=201)
def create_quiz_set(
    task_id: str,
    chapter_index: int,
    body: CreateSetRequest,
    response: Response,
    service: QuizService = Depends(get_quiz_service),
) -> QuizSetResponse:
    """201 with a new set, or 200 with the chapter's current set when `replaces` names another one."""
    with _errors():
        made = service.create_set(task_id, chapter_index, body.replaces, body.note_digest, body.chapter_count)
    if not made.created:
        response.status_code = 200
    return _set(made.placed)


@router.post("/questions/{question_id}/answer", response_model=AnswerResultResponse)
def answer_question(
    question_id: str,
    body: AnswerRequest,
    service: QuizService = Depends(get_quiz_service),
    current_user: CurrentUser = Depends(get_current_user),
) -> AnswerResultResponse:
    with _errors(), write_context(OpContext("user", current_user.username)):
        return _answered(service.answer(_question_id(question_id), body.answer))


@router.post("/questions/{question_id}/reveal", response_model=RevealResponse)
def reveal_question(question_id: str, service: QuizService = Depends(get_quiz_service)) -> RevealResponse:
    with _errors():
        return RevealResponse(question=_question(service.reveal(_question_id(question_id))))
