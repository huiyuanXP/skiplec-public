"""Manage a caller's knowledge points, match them in text and record answers."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime
from functools import partial
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, Field, model_validator

from app.kernel import operations as ops
from app.kernel.note_source import NoteText, UserNoteSource
from app.learning import knowledge_backend
from app.learning.explanations import (
    ExplanationResponse,
    ExplanationUnavailableError,
    NoEarlierExplanationError,
    PointExplanations,
    PointGoneError,
)
from app.learning.grading import GradingInputError, Verdict, grade_closed
from app.learning.mastery import MasteryLevel, mastery_level
from app.learning.model_call import ModelReplyError, note_generation_model
from app.learning.models import ErrorCause, Grade, KnowledgeKind, KnowledgePoint, QuestionType
from app.learning.point_changes import UndoableEdit
from app.learning.service import (
    AnswerInput,
    AnswerView,
    DuplicateQuestionError,
    InvalidInputError,
    KnowledgeService,
    MatchResult,
    PointDetail,
    PointInTrashError,
    PointListing,
    PointNotFoundError,
    PointView,
    SubmissionConflictError,
    SuggestionConflictError,
)
from app.learning.store import UNSET, PointQuery, PointSort, StalePointError, TermTakenError, Unset
from app.learning.suggestions import DefinitionSource, Suggestion, SuggestionState
from app.notes.course_store import get_course_store
from app.persistence.access_tokens import personal_token_labels
from app.shared.logger import get_logger

logger = get_logger(__name__)

MAX_MATCH_TEXT_CHARS = 500_000
MAX_LIST_PAGE = 100


class CreatePointRequest(BaseModel):
    term: str = Field(..., min_length=1, max_length=256)
    kind: KnowledgeKind | None = None
    definition: str | None = Field(default=None, max_length=2000)
    course_id: str | None = Field(default=None, max_length=64, description="An owned course id, or null for no course.")
    source_task_id: str | None = Field(default=None, min_length=1, max_length=256, pattern=r"^[^\x00]*$")
    submission_id: str | None = Field(
        default=None,
        min_length=1,
        max_length=64,
        pattern=r"^[^\x00]*$",
        description="Reuse the same value when retrying.",
    )


class UpdatePointRequest(BaseModel):
    """Fields left out stay unchanged."""

    base_version: str = Field(min_length=1, max_length=64, description="The version of the point you read.")
    term: str | None = Field(default=None, min_length=1, max_length=256)
    kind: KnowledgeKind | None = None
    definition: str | None = Field(default=None, max_length=2000)
    course_id: str | None = Field(
        default=None, max_length=64, description="An owned course id, or null to clear; leave out to keep."
    )


class SuggestionResponse(BaseModel):
    id: str
    term: str
    kind: KnowledgeKind
    definition: str
    aliases: list[str]
    source_url: str | None
    definition_source: DefinitionSource


class PointResponse(SuggestionResponse):
    source_task_id: str | None
    course_id: str | None
    mastery: int
    mastery_level: MasteryLevel
    mastery_source: str
    needs_attention: bool
    review_step: int
    next_review_at: str | None
    created_at: str
    updated_at: str
    # Changes with the term, kind, definition or course; an edit names the version it was based on.
    version: str


class PointEditResponse(PointResponse):
    # The recorded change to undo, or None when the edit changed nothing.
    change_id: str | None


class PointChangeSummary(BaseModel):
    change_id: str
    at: str
    writer_label: str | None
    by_user: bool
    before: dict[str, str | None]
    after: dict[str, str | None]
    point_count: int


class PointListItem(BaseModel):
    """A row of the point table; the full definition comes from the single-point endpoint."""

    id: str
    term: str
    kind: KnowledgeKind
    definition_excerpt: str
    course_id: str | None
    mastery: int
    mastery_source: str
    needs_attention: bool
    review_step: int
    next_review_at: str | None
    last_answered_at: str | None
    updated_at: str


class PointListResponse(BaseModel):
    items: list[PointListItem]
    # Points matching the filters across all pages.
    total: int
    limit: int
    offset: int


class AnswerResponse(BaseModel):
    id: str
    question_type: QuestionType
    stem: str
    expected_answer: str
    user_answer: str
    correct: bool
    grade: Grade
    error_cause: ErrorCause | None
    task_id: str | None
    source_sentence: str | None
    source_start: int | None
    source_end: int | None
    answered_at: str
    voided_at: str | None = None
    counts_toward_mastery: bool


class ExplainRequest(BaseModel):
    replaces: str | None
    task_id: str | None = Field(default=None, min_length=1, max_length=256, pattern=r"^[^\x00]*$")
    language: Literal["en", "zh"] | None = None


class RestoreExplanationRequest(BaseModel):
    replaces: str


class PointDetailResponse(PointResponse):
    # The newest answers; `answers_truncated` marks that older ones exist.
    answers: list[AnswerResponse]
    answers_truncated: bool
    explanation: ExplanationResponse | None
    explanation_unavailable: bool
    # True while a request is writing this point's explanation.
    explaining: bool
    changes: list[PointChangeSummary]


class MatchRequest(BaseModel):
    text: str = Field(..., max_length=MAX_MATCH_TEXT_CHARS)
    task_id: str | None = Field(
        default=None,
        min_length=1,
        max_length=256,
        pattern=r"^[^\x00]*$",
        description="Match abbreviations using their meanings in this note.",
    )


class Occurrence(BaseModel):
    start: int
    end: int


class MatchedPointResponse(BaseModel):
    id: str
    term: str
    kind: KnowledgeKind
    mastery: int
    needs_attention: bool


class MatchResponseItem(BaseModel):
    point: MatchedPointResponse
    occurrences: list[Occurrence]


class SuggestionMatchItem(BaseModel):
    suggestion: SuggestionResponse
    occurrences: list[Occurrence]


class MatchResponse(BaseModel):
    point_count: int
    matches: list[MatchResponseItem]
    suggestion_count: int = Field(description="Total suggestions awaiting a decision across all notes.")
    suggestions: list[SuggestionMatchItem]


class SuggestionDecisionRequest(BaseModel):
    decision: Literal["accept", "ignore", "restore"]


class DecideSuggestion(SuggestionDecisionRequest, ops.OperationInput):
    suggestion_id: str = Field(min_length=1, pattern=r"^[^\x00]*$")


class SuggestionDecisionResponse(BaseModel):
    suggestion_id: str
    state: SuggestionState
    point: PointResponse | None


class NoteSuggestionScanRequest(BaseModel):
    changed: bool
    enable: bool = False


class SuggestFromNote(NoteSuggestionScanRequest, ops.OperationInput):
    task_id: str = Field(min_length=1, max_length=256, pattern=r"^[^\x00]*$")
    changed: bool = False


class SuggestionScanResponse(BaseModel):
    state: Literal["idle", "running", "off"]
    job_id: str | None
    error: str | None = None


def iso(value: datetime | None) -> str | None:
    return None if value is None else value.isoformat()


def point_response(view: PointView) -> PointResponse:
    point = view.point
    return PointResponse(
        id=point.id,
        term=point.term,
        kind=point.kind,
        definition=point.definition,
        aliases=list(point.aliases),
        source_url=point.source_url,
        definition_source=DefinitionSource(point.definition_source),
        source_task_id=point.source_task_id,
        course_id=point.course_id,
        mastery=point.mastery,
        mastery_level=mastery_level(point.mastery),
        mastery_source=point.mastery_source.value,
        needs_attention=view.needs_attention,
        review_step=point.review_step,
        next_review_at=iso(point.next_review_at),
        created_at=point.created_at.isoformat(),
        updated_at=point.updated_at.isoformat(),
        version=point.version,
    )


def _listing_response(listing: PointListing, limit: int, offset: int) -> PointListResponse:
    return PointListResponse(
        items=[
            PointListItem(
                id=view.summary.id,
                term=view.summary.term,
                kind=view.summary.kind,
                definition_excerpt=view.summary.definition_excerpt,
                course_id=view.summary.course_id,
                mastery=view.summary.mastery,
                mastery_source=view.summary.mastery_source.value,
                needs_attention=view.needs_attention,
                review_step=view.summary.review_step,
                next_review_at=iso(view.summary.next_review_at),
                last_answered_at=iso(view.summary.last_answered_at),
                updated_at=view.summary.updated_at.isoformat(),
            )
            for view in listing.items
        ],
        total=listing.total,
        limit=limit,
        offset=offset,
    )


def answer_response(view: AnswerView) -> AnswerResponse:
    record = view.record
    return AnswerResponse(
        id=record.id,
        question_type=record.question_type,
        stem=record.stem,
        expected_answer=record.expected_answer,
        user_answer=record.user_answer,
        correct=record.correct,
        grade=record.grade,
        error_cause=record.error_cause,
        task_id=record.task_id,
        source_sentence=record.source_sentence,
        source_start=record.source_start,
        source_end=record.source_end,
        answered_at=record.answered_at.isoformat(),
        voided_at=record.voided_at.isoformat() if record.voided_at is not None else None,
        counts_toward_mastery=view.counts_toward_mastery,
    )


def _detail_response(
    detail: PointDetail, username: str, changes: list[PointChangeSummary]
) -> PointDetailResponse:
    point = detail.view.point
    explanations = PointExplanations(username)
    unavailable = False
    try:
        entry = explanations.read(point)
    except ExplanationUnavailableError:
        logger.warning(
            "Could not read knowledge point explanation",
            extra={"event_domain": "learning", "event_action": "read_explanation", "point_id": point.id},
            exc_info=True,
        )
        entry, unavailable = None, True
    # Checked after reading the explanation: a client joins a running write by passing the id
    # from this response as `replaces`, so reading the id first lets it get the saved result
    # once the write finishes instead of writing again.
    explaining = explanations.writing(point.id)
    return PointDetailResponse(
        **point_response(detail.view).model_dump(),
        answers=[answer_response(answer) for answer in detail.answers],
        answers_truncated=detail.answers_truncated,
        explanation=entry,
        explanation_unavailable=unavailable,
        explaining=explaining,
        changes=changes,
    )


def _change_summaries(user_id: str, edits: Sequence[UndoableEdit]) -> list[PointChangeSummary]:
    labels: dict[str, str] | None = None
    summaries: list[PointChangeSummary] = []
    for edit in edits:
        writer = edit.writer
        # Agents write as their user; a token or chat session writer id tells them apart.
        agent = writer is not None and (writer.writer_id or "").startswith(("token:", "session:"))
        by_user = writer is None or (writer.writer_type == "user" and not agent)
        writer_label = None
        if not by_user and writer is not None and writer.writer_id:
            if labels is None:
                labels = personal_token_labels(user_id)
            writer_label = labels.get(writer.writer_id)
        summaries.append(
            PointChangeSummary(
                change_id=edit.id,
                at=edit.created_at.isoformat(),
                writer_label=writer_label,
                by_user=by_user,
                before=dict(edit.fields.before),
                after=dict(edit.fields.after),
                point_count=edit.point_count,
            )
        )
    return summaries


def _match_response(result: MatchResult) -> MatchResponse:
    return MatchResponse(
        point_count=result.point_count,
        matches=[
            MatchResponseItem(
                point=MatchedPointResponse(
                    id=match.view.point.id,
                    term=match.view.point.term,
                    kind=match.view.point.kind,
                    mastery=match.view.point.mastery,
                    needs_attention=match.view.needs_attention,
                ),
                occurrences=[Occurrence(start=start, end=end) for start, end in match.occurrences],
            )
            for match in result.matches
        ],
        suggestion_count=result.suggestion_count,
        suggestions=[
            SuggestionMatchItem(
                suggestion=SuggestionResponse.model_validate(match.suggestion, from_attributes=True),
                occurrences=[Occurrence(start=start, end=end) for start, end in match.occurrences],
            )
            for match in result.suggestions
        ],
    )


def parse_point_id(raw: str) -> str:
    """Ids are UUIDs; anything else cannot name a point."""
    try:
        return str(UUID(raw))
    except ValueError:
        raise point_not_found() from None


def point_not_found() -> ops.OperationError:
    return ops.not_found("Knowledge point not found")


def require_owned_course(user_id: str, course_id: str) -> str:
    """A course named by a request must be a live course of the caller."""
    try:
        parsed = str(UUID(course_id))
    except ValueError:
        raise ops.not_found("Course not found") from None
    if not get_course_store().course_exists(user_id, parsed):
        raise ops.not_found("Course not found")
    return parsed


class MatchText(MatchRequest, ops.OperationInput):
    pass


class ListPoints(ops.OperationInput):
    q: str = Field(default="", max_length=256, description="Substring of the term or definition")
    kind: KnowledgeKind | None = None
    min_mastery: int | None = Field(default=None, ge=0, le=100)
    max_mastery: int | None = Field(default=None, ge=0, le=100)
    due: bool = Field(default=False, description="Only points whose review is due")
    course_id: str | None = Field(
        default=None, max_length=64, description="An owned course id, or none for points outside every course."
    )
    sort: PointSort = PointSort.TERM
    descending: bool = False
    limit: int = Field(default=50, ge=1, le=MAX_LIST_PAGE)
    offset: int = Field(default=0, ge=0)


class GetPoint(ops.OperationInput):
    point_id: str


class ExplainPoint(ExplainRequest, GetPoint):
    pass


class RestoreExplanation(RestoreExplanationRequest, GetPoint):
    pass


class CreatePoint(CreatePointRequest, ops.OperationInput):
    pass


class UpdatePoint(UpdatePointRequest, GetPoint):
    pass


class CreatedPoint(BaseModel):
    point: PointResponse
    created: bool


class RecordAnswer(GetPoint):
    point_id: str = Field(pattern=r"^[^\x00]*$")
    submission_id: str = Field(
        min_length=1,
        max_length=64,
        pattern=r"^[^\x00]*$",
        description="Use a new ID for each answer and reuse it when retrying, so the answer is recorded only once.",
    )
    question_type: QuestionType
    stem: str = Field(min_length=1, max_length=2000, pattern=r"^[^\x00]*$")
    expected_answer: str = Field(min_length=1, max_length=2000, pattern=r"^[^\x00]*$")
    user_answer: str = Field(max_length=4000, pattern=r"^[^\x00]*$")
    correct: bool | None = None
    error_cause: ErrorCause | None = None
    decimals: int | None = Field(default=None, ge=0, le=12, description="Rounding precision for numeric questions.")
    task_id: str | None = Field(
        default=None, min_length=1, max_length=256, pattern=r"^[^\x00]*$", description="The note the answer is based on."
    )

    @model_validator(mode="after")
    def validate_submission(self) -> RecordAnswer:
        if not self.submission_id.strip() or not self.stem.strip():
            raise ValueError("The submission ID or question is blank")
        if self.question_type is QuestionType.OPEN:
            if self.correct is None:
                raise ValueError("Open questions require correct")
            if self.correct and not self.user_answer.strip():
                raise ValueError("A blank answer cannot be correct")
        elif "correct" in self.model_fields_set:
            raise ValueError("Only open questions accept correct")
        return self


class RecordedAnswer(BaseModel):
    point: PointResponse
    answer: AnswerResponse
    created: bool


_knowledge_read = partial(
    ops.operation,
    scope="knowledge:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
)


@_knowledge_read(
    "knowledge.match",
    description=(
        "Find knowledge points and pending suggestions in text, with occurrence offsets and point mastery. "
        "Use knowledge.decide_suggestion to act on a suggestion."
    ),
    input=MatchText,
    output=MatchResponse,
    resolve=ops.own_account,
)
def match_text(request: MatchText, call: ops.OperationCall) -> MatchResponse:
    service = knowledge_backend.get_knowledge_service()
    return _match_response(service.match_text(call.caller.user.clerk_user_id, request.text, request.task_id))


def _list_target(request: ListPoints, caller: ops.OperationCaller) -> str:
    if request.course_id is not None and request.course_id != "none":
        require_owned_course(caller.user.clerk_user_id, request.course_id)
    return caller.user.clerk_user_id


@_knowledge_read(
    "knowledge.list",
    description=(
        "Filter and sort your knowledge points by text, kind, mastery, due state or course to get a page of "
        "summaries and the total match count. Use knowledge.get with a point ID for the full definition and answers."
    ),
    input=ListPoints,
    output=PointListResponse,
    resolve=_list_target,
)
def list_points(request: ListPoints, call: ops.OperationCall) -> PointListResponse:
    if (
        request.min_mastery is not None
        and request.max_mastery is not None
        and request.min_mastery > request.max_mastery
    ):
        raise HTTPException(status_code=422, detail="min_mastery cannot exceed max_mastery")
    user_id = call.caller.user.clerk_user_id
    course_id: str | None = None
    outside_courses: tuple[str, ...] | None = None
    if request.course_id == "none":
        outside_courses = tuple(course.id for course in get_course_store().list_courses(user_id))
    elif request.course_id is not None:
        course_id = str(UUID(request.course_id))
    query = PointQuery(
        text=request.q.strip(),
        kind=request.kind,
        min_mastery=request.min_mastery,
        max_mastery=request.max_mastery,
        due_by=datetime.now(UTC) if request.due else None,
        sort=request.sort,
        descending=request.descending,
        limit=request.limit,
        offset=request.offset,
        course_id=course_id,
        outside_courses=outside_courses,
    )
    service = knowledge_backend.get_knowledge_service()
    listing = service.search_points(user_id, query)
    return _listing_response(listing, request.limit, request.offset)


def _owned_point(request: GetPoint, caller: ops.OperationCaller) -> PointDetail:
    point_id = parse_point_id(request.point_id)
    service = knowledge_backend.get_knowledge_service()
    try:
        return service.get_point(caller.user.clerk_user_id, point_id)
    except PointNotFoundError:
        raise point_not_found() from None


def _get_target(request: GetPoint, caller: ops.OperationCaller) -> tuple[PointDetail, list[UndoableEdit]]:
    detail = _owned_point(request, caller)
    service = knowledge_backend.get_knowledge_service()
    return detail, service.undoable_edits(caller.user.clerk_user_id, detail.view.point.id)


@_knowledge_read(
    "knowledge.get",
    description=(
        "Read one of your knowledge points by ID, including its definition, course, explanation, mastery, recent "
        "answers and the recent edits that can still be undone. Use knowledge.list to find other points by term or "
        "definition."
    ),
    input=GetPoint,
    output=PointDetailResponse,
    resolve=_get_target,
)
def get_point(request: GetPoint, call: ops.OperationCall) -> PointDetailResponse:
    detail, edits = call.target
    summaries = _change_summaries(call.caller.user.clerk_user_id, edits)
    return _detail_response(detail, call.caller.user.username, summaries)


_knowledge_write = partial(
    ops.operation,
    scope="knowledge:write",
    side_effect="write",
    idempotent=True,
    mode="sync",
)


def _write_conflict(service: KnowledgeService, exc: TermTakenError | StalePointError) -> ops.OperationError:
    """A refused write names why and carries the point the caller has to look at."""
    if isinstance(exc, StalePointError):
        point, reason = exc.current, "version_changed"
        message = "This knowledge point changed since it was loaded"
    elif exc.trashed:
        point, reason = exc.holder, "term_in_trash"
        message = "A knowledge point in the trash holds this term; restore it or choose another term"
    else:
        point, reason = exc.holder, "term_exists"
        message = "You already have a knowledge point with this term; it was left unchanged"
    details = {"reason": reason, "point": point_response(service.view(point)).model_dump(mode="json")}
    return ops.OperationError("conflict", 409, message, details=details)


def _owned_note(task_id: str | None, caller: ops.OperationCaller) -> NoteText | None:
    if task_id is None:
        return None
    note = UserNoteSource(caller.user).note(task_id)
    if note is None:
        raise ops.not_found("Note not found")
    return note


def _explanation_point(
    request: GetPoint, caller: ops.OperationCaller, *, original: KnowledgePoint | None = None
) -> KnowledgePoint:
    point_id = parse_point_id(request.point_id)
    point = knowledge_backend.get_knowledge_store().get_point(caller.user.clerk_user_id, point_id)
    # A merge can change the key on the same row, while a re-created term can reuse its id.
    if point is None or (original is not None and point.created_at != original.created_at):
        raise point_not_found()
    return point


def _explain_target(request: ExplainPoint, caller: ops.OperationCaller) -> tuple[KnowledgePoint, NoteText | None]:
    return _explanation_point(request, caller), _owned_note(request.task_id, caller)


@_knowledge_write(
    "knowledge.explain",
    description=(
        "Call a model (billed) to explain a knowledge point. The explanation is saved separately from "
        "your definition. Pass null for replaces initially. Only passing the current explanation ID as "
        "replaces regenerates it. Otherwise the saved explanation is returned without a model call."
    ),
    input=ExplainPoint,
    output=ExplanationResponse,
    undo="none",
    resolve=_explain_target,
)
def explain_point(request: ExplainPoint, call: ops.OperationCall) -> ExplanationResponse:
    point, note = call.target
    user = call.caller.user
    try:
        return PointExplanations(user.username).explain(
            point.id,
            read_point=lambda: _explanation_point(request, call.caller, original=point),
            replaces=request.replaces,
            language=request.language,
            note=note,
            choose_model=lambda: note_generation_model(user),
        )
    except PointGoneError:
        raise point_not_found() from None
    except ModelReplyError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except ExplanationUnavailableError as exc:
        raise ops.OperationError("unavailable", 503, str(exc)) from exc


@_knowledge_write(
    "knowledge.restore_explanation",
    description=(
        "Cycle to the next earlier explanation without calling a model. Pass the current explanation ID as "
        "replaces. If it changed, return the current explanation."
    ),
    input=RestoreExplanation,
    output=ExplanationResponse,
    undo="none",
    resolve=_explanation_point,
)
def restore_explanation(request: RestoreExplanation, call: ops.OperationCall) -> ExplanationResponse:
    try:
        return PointExplanations(call.caller.user.username).restore(
            call.target.id,
            read_point=lambda: _explanation_point(request, call.caller, original=call.target),
            replaces=request.replaces,
        )
    except NoEarlierExplanationError as exc:
        raise ops.not_found(str(exc)) from exc
    except ExplanationUnavailableError as exc:
        raise ops.OperationError("unavailable", 503, str(exc)) from exc


def _create_target(request: CreatePoint, caller: ops.OperationCaller) -> str:
    _owned_note(request.source_task_id, caller)
    if request.course_id is not None:
        require_owned_course(caller.user.clerk_user_id, request.course_id)
    return caller.user.clerk_user_id


@_knowledge_write(
    "knowledge.create",
    description=(
        "Create a knowledge point, optionally in one of your courses. A term you already hold returns a conflict "
        "carrying that point, which stays unchanged; use knowledge.update to change it. created=false means this "
        "submission was already recorded. When created=true, use knowledge.delete with the point ID to undo creation."
    ),
    input=CreatePoint,
    output=CreatedPoint,
    undo="trash",
    resolve=_create_target,
)
def create_point(request: CreatePoint, call: ops.OperationCall) -> CreatedPoint:
    service = knowledge_backend.get_knowledge_service()
    try:
        view, created = service.create_point(
            call.target,
            source_task_id=request.source_task_id,
            term=request.term,
            kind=request.kind,
            definition=request.definition,
            submission_id=request.submission_id,
            course_id=request.course_id,
        )
    except InvalidInputError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except TermTakenError as exc:
        raise _write_conflict(service, exc) from exc
    except SuggestionConflictError as exc:
        raise ops.conflict(str(exc)) from exc
    return CreatedPoint(point=point_response(view), created=created)


def _owned_suggestion(request: DecideSuggestion, caller: ops.OperationCaller) -> Suggestion:
    item = knowledge_backend.get_suggestion_store().get(caller.user.clerk_user_id, request.suggestion_id)
    if item is None:
        raise ops.not_found("Knowledge suggestion not found")
    return item


@_knowledge_write(
    "knowledge.decide_suggestion",
    description=(
        "Accept a suggestion from knowledge.match as a knowledge point, ignore it, or restore an ignored suggestion. "
        "Move the point to the trash to undo acceptance. Use restore to undo ignore and ignore to undo restore."
    ),
    input=DecideSuggestion,
    output=SuggestionDecisionResponse,
    undo="trash",
    resolve=_owned_suggestion,
)
def decide_suggestion(request: DecideSuggestion, call: ops.OperationCall) -> SuggestionDecisionResponse:
    state = {
        "accept": SuggestionState.ACCEPTED,
        "ignore": SuggestionState.IGNORED,
        "restore": SuggestionState.SUGGESTED,
    }[request.decision]
    service = knowledge_backend.get_knowledge_service()
    try:
        view = service.decide_suggestion(call.target, state)
    except InvalidInputError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except TermTakenError as exc:
        raise _write_conflict(service, exc) from exc
    except SuggestionConflictError as exc:
        raise ops.conflict(str(exc)) from exc
    return SuggestionDecisionResponse(
        suggestion_id=request.suggestion_id, state=state, point=point_response(view) if view else None
    )


@_knowledge_write(
    "knowledge.suggest_from_note",
    description=(
        "Propose knowledge points from a note's text. enable=true turns on automatic annotation for "
        "this note and starts a scan. state=off means automatic annotation is disabled for this note. "
        "With annotation enabled, changed=true starts a scan after generation or an edit. "
        "changed=false resumes an existing scan."
    ),
    input=SuggestFromNote,
    output=SuggestionScanResponse,
    undo="none",
    resolve=ops.own_account,
)
def suggest_from_note(request: SuggestFromNote, call: ops.OperationCall) -> SuggestionScanResponse:
    from app.document_parsing.helpers import check_negative_balance
    from app.learning.suggestion_tasks import NoteNotFoundError, request_scan

    if request.enable:
        check_negative_balance(call.caller.user.clerk_user_id)
    try:
        status = request_scan(call.caller.user, request.task_id, changed=request.changed, enable=request.enable)
    except NoteNotFoundError:
        raise ops.not_found("Note not found") from None
    return SuggestionScanResponse(state=status.state, job_id=status.job_id, error=status.error)


def _update_target(request: UpdatePoint, caller: ops.OperationCaller) -> str:
    point_id = parse_point_id(request.point_id)
    user_id = caller.user.clerk_user_id
    store = knowledge_backend.get_knowledge_store()
    # A point in the trash is still owned here; the service reports that state as a conflict.
    if store.get_point(user_id, point_id) is None and store.trashed_point(user_id, point_id) is None:
        raise point_not_found()
    if "course_id" in request.model_fields_set and request.course_id is not None:
        require_owned_course(user_id, request.course_id)
    return point_id


def _trash_conflict(service: KnowledgeService, point: KnowledgePoint) -> ops.OperationError:
    details = {"reason": "in_trash", "point": point_response(service.view(point)).model_dump(mode="json")}
    return ops.OperationError("conflict", 409, "This knowledge point is in the trash", details=details)


@_knowledge_write(
    "knowledge.update",
    description=(
        "Change the term, kind, definition or course of one of your knowledge points; fields left out stay "
        "unchanged and course_id null clears the course. Read its version with knowledge.get first and pass it as "
        "base_version. Returns the point and the change_id to undo with knowledge.undo. A conflict returns the latest "
        "point, the point that already holds the new term, or the point in the trash."
    ),
    input=UpdatePoint,
    output=PointEditResponse,
    undo="change",
    resolve=_update_target,
)
def update_point(request: UpdatePoint, call: ops.OperationCall) -> PointEditResponse:
    service = knowledge_backend.get_knowledge_service()
    course: str | None | Unset = (
        request.course_id if "course_id" in request.model_fields_set else UNSET
    )
    try:
        result = service.update_point(
            call.caller.user.clerk_user_id,
            call.target,
            base_version=request.base_version,
            term=request.term,
            kind=request.kind,
            definition=request.definition,
            course_id=course,
        )
    except PointInTrashError as exc:
        raise _trash_conflict(service, exc.point) from exc
    except PointNotFoundError:
        raise point_not_found() from None
    except InvalidInputError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except (TermTakenError, StalePointError) as exc:
        raise _write_conflict(service, exc) from exc
    return PointEditResponse(**point_response(result.view).model_dump(), change_id=result.change_id)


def _answer_target(request: RecordAnswer, caller: ops.OperationCaller) -> str:
    detail = _owned_point(request, caller)
    _owned_note(request.task_id, caller)
    return detail.view.point.id


@_knowledge_write(
    "knowledge.record_answer",
    description=(
        "Record an answer and recompute mastery. The server grades choice and numeric questions. "
        "Supply correct for open questions. Void the returned answer.id to undo the submission."
    ),
    input=RecordAnswer,
    output=RecordedAnswer,
    undo="void",
    resolve=_answer_target,
)
def record_answer(request: RecordAnswer, call: ops.OperationCall) -> RecordedAnswer:
    service = knowledge_backend.get_knowledge_service()
    try:
        if request.question_type is QuestionType.OPEN:
            assert request.correct is not None
            verdict = Verdict(request.correct, "caller_judgement")
        else:
            verdict = grade_closed(
                request.question_type, request.user_answer, request.expected_answer, decimals=request.decimals
            )
        result = service.submit_answer(
            call.caller.user.clerk_user_id,
            call.target,
            request.submission_id,
            AnswerInput(
                question_type=request.question_type,
                stem=request.stem,
                expected_answer=request.expected_answer,
                user_answer=request.user_answer,
                verdict=verdict,
                error_cause=request.error_cause,
                task_id=request.task_id,
            ),
        )
    except PointNotFoundError:
        raise point_not_found() from None
    except (GradingInputError, InvalidInputError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except (DuplicateQuestionError, SubmissionConflictError) as exc:
        raise ops.conflict(str(exc)) from exc
    return RecordedAnswer(
        point=point_response(result.view), answer=answer_response(result.answer), created=result.created
    )
