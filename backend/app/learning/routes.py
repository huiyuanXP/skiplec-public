"""Knowledge-point API: terms the user is learning, their evidence, mastery overrides, note matching.

Mounted at `/api/knowledge`. Every route is scoped to the authenticated user;
another user's point answers 404.
"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, Path, Query, Response, UploadFile
from pydantic import AwareDatetime, BaseModel, Field

from app.auth.dependencies import CurrentUser, get_current_user
from app.kernel.artifacts import OpContext, write_context
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.learning.answer_log import MAX_PAGE
from app.learning.card_import import MAX_IMPORT_BYTES, ImportInputError, ImportTooLargeError
from app.learning.knowledge_backend import get_knowledge_service
from app.learning.knowledge_change_operations import (
    BulkDeleteRequest,
    BulkDeleteResponse,
    BulkRestoreRequest,
    BulkRestoreResponse,
    BulkUpdateRequest,
    BulkUpdateResponse,
    ChangeUndoResponse,
    ExportRequest,
    ExportResponse,
    KnowledgeAnswersResponse,
    MergeRequest,
    VoidAnswerBody,
    VoidAnswerResponse,
)
from app.learning.knowledge_operations import (
    MAX_LIST_PAGE,
    CreatePointRequest,
    ExplainRequest,
    ExplanationResponse,
    MatchRequest,
    MatchResponse,
    PointDetailResponse,
    PointEditResponse,
    PointListResponse,
    PointResponse,
    RestoreExplanationRequest,
    SuggestionDecisionRequest,
    SuggestionDecisionResponse,
    SuggestionScanResponse,
    UpdatePointRequest,
    iso,
    parse_point_id,
    point_not_found,
    point_response,
    require_owned_course,
)
from app.learning.models import Grade, KnowledgeKind, MasterySource
from app.learning.service import (
    ImportIdReusedError,
    ImportOutcome,
    ImportPlanChangedError,
    ImportStatus,
    InvalidInputError,
    KnowledgeService,
    MasteryChangedError,
    MasteryUndo,
    OnExisting,
    PointNotFoundError,
    PointView,
    ReviewOutcome,
    ReviewStatsView,
)
from app.learning.store import (
    CardChangedError,
    DailyLimitReachedError,
    PointSort,
    PointState,
    ReviewConflictError,
    ReviewNotOwnedError,
)
from app.notes.course_store import get_course_store

router = APIRouter()

# --- Request / response models ---


class NoteSuggestionScanRequest(BaseModel):
    changed: bool


class MasteryRequest(BaseModel):
    action: Literal["mark_mastered", "reset"]


class MasteryState(BaseModel):
    mastery: int = Field(ge=0, le=100)
    mastery_source: MasterySource
    reset_at: AwareDatetime | None
    review_step: int = Field(ge=-1, description="Zero-based review step, or -1 when no review is scheduled.")
    next_review_at: AwareDatetime | None


class MasteryUndoRequest(BaseModel):
    before: MasteryState
    after: MasteryState


class MasteryResponse(PointResponse):
    undo: MasteryUndoRequest


class ReviewCardResponse(BaseModel):
    review_id: str
    card_version: str
    point: PointResponse
    is_new: bool


class ReviewDueResponse(BaseModel):
    items: list[ReviewCardResponse]
    course_id: str | None
    limit: int


class GradeReviewRequest(BaseModel):
    point_id: str
    grade: Grade
    card_version: str = Field(min_length=1)
    tz: str = Field(max_length=64)


class ReviewRecordResponse(BaseModel):
    id: str
    point_id: str | None
    grade: Grade
    review_step: int
    reviewed_at: str
    next_review_at: str | None


class GradeReviewResponse(BaseModel):
    review_id: str
    point: PointResponse
    review: ReviewRecordResponse
    created: bool


class ReviewDayResponse(BaseModel):
    date: str
    count: int


class ReviewStatsResponse(BaseModel):
    timezone: str
    today: str
    current_streak: int
    longest_streak: int
    total_reviews: int
    days: list[ReviewDayResponse]


class ImportRowResponse(BaseModel):
    line: int
    term: str
    definition: str
    tags: str
    status: ImportStatus
    course: str | None = None
    kind: KnowledgeKind | None = None


class ImportErrorResponse(BaseModel):
    line: int
    message: str


class ImportPlanResponse(BaseModel):
    plan_version: str
    course_id: str | None
    unknown_courses: list[str]
    total_rows: int
    new_rows: int
    update_rows: int
    restore_rows: int
    kept_rows: int
    trashed_rows: int
    duplicate_rows: int
    error_rows: int
    rows: list[ImportRowResponse]
    errors: list[ImportErrorResponse]


class ImportResultResponse(BaseModel):
    plan: ImportPlanResponse
    created: int
    updated: int
    imported: int


# --- Conversion ---


def _review_response(outcome: ReviewOutcome, review_id: str) -> GradeReviewResponse:
    review = outcome.review
    return GradeReviewResponse(
        review_id=review_id,
        point=point_response(outcome.view),
        review=ReviewRecordResponse(
            id=review.id,
            point_id=review.point_id,
            grade=review.grade,
            review_step=review.review_step,
            reviewed_at=review.reviewed_at.isoformat(),
            next_review_at=iso(review.next_review_at),
        ),
        created=outcome.created,
    )


def _stats_response(view: ReviewStatsView) -> ReviewStatsResponse:
    summary = view.summary
    return ReviewStatsResponse(
        timezone=view.timezone,
        today=summary.today.isoformat(),
        current_streak=summary.current_streak,
        longest_streak=summary.longest_streak,
        total_reviews=summary.total_reviews,
        days=[ReviewDayResponse(date=day.day.isoformat(), count=day.count) for day in summary.days],
    )


def _import_response(outcome: ImportOutcome) -> ImportResultResponse:
    plan = outcome.plan
    return ImportResultResponse(
        plan=ImportPlanResponse(
            plan_version=plan.plan_version,
            course_id=plan.course_id,
            unknown_courses=list(plan.unknown_courses),
            total_rows=plan.total_rows,
            new_rows=plan.new_rows,
            update_rows=plan.update_rows,
            restore_rows=plan.restore_rows,
            kept_rows=plan.kept_rows,
            trashed_rows=plan.trashed_rows,
            duplicate_rows=plan.duplicate_rows,
            error_rows=plan.error_rows,
            rows=[
                ImportRowResponse(
                    line=row.line,
                    term=row.term,
                    definition=row.definition,
                    tags=row.tags,
                    status=row.status,
                    course=row.course,
                    kind=row.kind,
                )
                for row in plan.rows
            ],
            errors=[ImportErrorResponse(line=error.line, message=error.message) for error in plan.errors],
        ),
        created=outcome.created,
        updated=outcome.updated,
        imported=outcome.imported,
    )


def _write_point(name: str, payload: dict, current_user: CurrentUser):
    """Run a point write; a conflict answers with its reason and point next to the message."""
    try:
        return execute_operation(name, payload, OperationCaller.session(current_user))
    except OperationError as exc:
        if exc.status_code == 409 and exc.details:
            raise HTTPException(status_code=409, detail={"message": exc.detail, **exc.details}) from exc
        raise


# --- Endpoints ---


@router.get("/points", response_model=PointListResponse)
def list_points(
    q: str = Query(default="", max_length=256, description="Substring of the term or definition"),
    kind: KnowledgeKind | None = None,
    min_mastery: int | None = Query(default=None, ge=0, le=100),
    max_mastery: int | None = Query(default=None, ge=0, le=100),
    due: bool = Query(default=False, description="Only points whose review is due"),
    course_id: str | None = Query(default=None, max_length=64, description="Course id, or none for points without a course"),
    sort: PointSort = PointSort.TERM,
    descending: bool = False,
    limit: int = Query(default=50, ge=1, le=MAX_LIST_PAGE),
    offset: int = Query(default=0, ge=0),
    current_user: CurrentUser = Depends(get_current_user),
) -> PointListResponse:
    """One page of the caller's points with the total number of matches."""
    payload = {
        "q": q,
        "kind": kind,
        "min_mastery": min_mastery,
        "max_mastery": max_mastery,
        "due": due,
        "course_id": course_id,
        "sort": sort,
        "descending": descending,
        "limit": limit,
        "offset": offset,
    }
    return execute_operation("knowledge.list", payload, OperationCaller.session(current_user))


@router.post("/points", response_model=PointResponse, status_code=201)
def create_point(
    body: CreatePointRequest,
    response: Response,
    current_user: CurrentUser = Depends(get_current_user),
) -> PointResponse:
    """Create the point for a new term (201); a repeat of the same submission answers 200, a held term 409."""
    result = _write_point("knowledge.create", body.model_dump(exclude_unset=True), current_user)
    if not result.created:
        response.status_code = 200
    return result.point


@router.get("/points/{point_id}", response_model=PointDetailResponse)
def get_point(
    point_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> PointDetailResponse:
    return execute_operation("knowledge.get", {"point_id": point_id}, OperationCaller.session(current_user))


@router.post("/points/{point_id}/explanation", response_model=ExplanationResponse)
def explain_point(
    point_id: str,
    body: ExplainRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> ExplanationResponse:
    return execute_operation(
        "knowledge.explain", {**body.model_dump(), "point_id": point_id}, OperationCaller.session(current_user)
    )


@router.post("/points/{point_id}/explanation/restore", response_model=ExplanationResponse)
def restore_explanation(
    point_id: str,
    body: RestoreExplanationRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> ExplanationResponse:
    return execute_operation(
        "knowledge.restore_explanation",
        {**body.model_dump(), "point_id": point_id},
        OperationCaller.session(current_user),
    )


@router.patch("/points/{point_id}", response_model=PointEditResponse)
def update_point(
    point_id: str,
    body: UpdatePointRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> PointEditResponse:
    """Edit term, kind, definition or course; a stale version, held term or trashed point answers 409."""
    return _write_point(
        "knowledge.update", {**body.model_dump(exclude_unset=True), "point_id": point_id}, current_user
    )


@router.delete("/points/{point_id}")
def delete_point(
    point_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> dict:
    """Move the point to the trash; it stays restorable for seven days."""
    result: BulkDeleteResponse = execute_operation(
        "knowledge.delete", {"ids": [point_id]}, OperationCaller.session(current_user)
    )
    if not result.deleted:
        raise point_not_found()
    return {
        "success": True,
        "message": "Knowledge point moved to Trash",
        "restorable": True,
        "point_id": result.deleted[0],
    }


@router.post("/points/bulk-delete", response_model=BulkDeleteResponse)
def delete_points(
    body: BulkDeleteRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> BulkDeleteResponse:
    """Move the listed points to the trash and report the IDs that were already missing."""
    return _write_point("knowledge.delete", body.model_dump(), current_user)


@router.post("/points/bulk-restore", response_model=BulkRestoreResponse)
def restore_points(
    body: BulkRestoreRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> BulkRestoreResponse:
    """Restore the listed points from the trash and report the IDs that are missing."""
    return _write_point("knowledge.restore", body.model_dump(), current_user)


@router.post("/points/bulk-update", response_model=BulkUpdateResponse)
def bulk_update_points(
    body: BulkUpdateRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> BulkUpdateResponse:
    """Set the kind or course of the listed points and report the updated and missing IDs."""
    return _write_point("knowledge.bulk_update", body.model_dump(exclude_unset=True), current_user)


@router.post("/points/{point_id}/merge", response_model=PointEditResponse)
def merge_point(
    point_id: str,
    body: MergeRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> PointEditResponse:
    """Fold a duplicate into this point: self-merge 422, unknown or foreign point 404, relation cycle 409."""
    return _write_point(
        "knowledge.merge", {"point_id": point_id, "source_id": body.source_id}, current_user
    )


@router.post("/points/{point_id}/answers/{answer_id}/void", response_model=VoidAnswerResponse)
def void_answer(
    point_id: str,
    answer_id: str,
    body: VoidAnswerBody | None = None,
    current_user: CurrentUser = Depends(get_current_user),
) -> VoidAnswerResponse:
    """Void one recorded answer or count it again; it stays in history but stops counting toward mastery."""
    payload = {"point_id": point_id, "answer_id": answer_id}
    if body is not None:
        payload.update(body.model_dump(exclude_unset=True))
    return _write_point("knowledge.void_answer", payload, current_user)


@router.post("/changes/{change_id}/undo", response_model=ChangeUndoResponse)
def undo_change(
    change_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> ChangeUndoResponse:
    """Undo a recorded edit, bulk change or merge; 404 when it was undone or older than 7 days."""
    return _write_point("knowledge.undo", {"change_id": change_id}, current_user)


@router.post("/export", response_model=ExportResponse)
def export_points(
    body: ExportRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> ExportResponse:
    """Export all points or the listed IDs as CSV; IDs already gone are reported as missing."""
    return execute_operation(
        "knowledge.export", body.model_dump(exclude_unset=True), OperationCaller.session(current_user)
    )


@router.get("/answers", response_model=KnowledgeAnswersResponse)
def list_answers(
    point_id: str | None = Query(default=None),
    wrong_only: bool = Query(default=True),
    limit: int = Query(default=MAX_PAGE, ge=1, le=MAX_PAGE),
    offset: int = Query(default=0, ge=0),
    current_user: CurrentUser = Depends(get_current_user),
) -> KnowledgeAnswersResponse:
    """Answers of active points newest first, including voided ones, optionally one point or wrong answers only."""
    payload = {"point_id": point_id, "wrong_only": wrong_only, "limit": limit, "offset": offset}
    return execute_operation("knowledge.list_answers", payload, OperationCaller.session(current_user))


@router.post("/points/{point_id}/mastery", response_model=MasteryResponse)
def override_mastery(
    point_id: str,
    body: MasteryRequest,
    current_user: CurrentUser = Depends(get_current_user),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> MasteryResponse:
    apply = service.mark_mastered if body.action == "mark_mastered" else service.reset
    try:
        view, undo = apply(current_user.clerk_user_id, parse_point_id(point_id))
    except PointNotFoundError:
        raise point_not_found() from None
    return MasteryResponse(
        **point_response(view).model_dump(),
        undo=MasteryUndoRequest.model_validate(undo, from_attributes=True),
    )


@router.post("/points/{point_id}/mastery/undo", response_model=PointResponse)
def undo_mastery(
    point_id: str,
    body: MasteryUndoRequest,
    current_user: CurrentUser = Depends(get_current_user),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> PointResponse:
    undo = MasteryUndo(PointState(**body.before.model_dump()), PointState(**body.after.model_dump()))
    try:
        return point_response(service.undo_mastery(current_user.clerk_user_id, parse_point_id(point_id), undo))
    except PointNotFoundError:
        raise point_not_found() from None
    except MasteryChangedError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/suggestions/{suggestion_id}/decision", response_model=SuggestionDecisionResponse)
def decide_suggestion(
    suggestion_id: str,
    body: SuggestionDecisionRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> SuggestionDecisionResponse:
    return _write_point(
        "knowledge.decide_suggestion", {**body.model_dump(), "suggestion_id": suggestion_id}, current_user
    )


@router.post("/notes/{task_id}/suggestions", response_model=SuggestionScanResponse)
def suggest_from_note(
    task_id: str,
    body: NoteSuggestionScanRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> SuggestionScanResponse:
    """Queue extraction of knowledge points from a note; opening an old note stays idle."""
    return execute_operation(
        "knowledge.suggest_from_note",
        {"task_id": task_id, "changed": body.changed},
        OperationCaller.session(current_user),
    )


@router.post("/match", response_model=MatchResponse)
def match_text(
    body: MatchRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> MatchResponse:
    """Find the user's knowledge points in a note's text; deterministic, no model call."""
    return execute_operation("knowledge.match", body.model_dump(), OperationCaller.session(current_user))


# --- Review sessions, statistics and import ---


@router.get("/reviews/due", response_model=ReviewDueResponse)
def due_reviews(
    course_id: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=100),
    tz: str = Query(default="UTC", max_length=64),
    current_user: CurrentUser = Depends(get_current_user),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> ReviewDueResponse:
    """The user's due cards followed by today's new cards, optionally limited to one owned course."""
    if course_id is not None:
        course_id = _require_course(current_user.clerk_user_id, course_id)
    try:
        cards = service.due_reviews(
            current_user.clerk_user_id, course_id=course_id, limit=limit, tz_name=tz
        )
    except InvalidInputError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return ReviewDueResponse(
        items=[
            ReviewCardResponse(
                review_id=card.review_id,
                card_version=card.card_version,
                point=point_response(PointView(card.point, True)),
                is_new=card.is_new,
            )
            for card in cards
        ],
        course_id=course_id,
        limit=limit,
    )


@router.post("/reviews/{review_id}/grade", response_model=GradeReviewResponse)
def grade_review(
    body: GradeReviewRequest,
    review_id: str = Path(..., min_length=1, max_length=64),
    current_user: CurrentUser = Depends(get_current_user),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> GradeReviewResponse:
    """Grade one presented card; repeats of the same review id return the stored result."""
    point_id = parse_point_id(body.point_id)
    try:
        outcome = service.grade_review(
            current_user.clerk_user_id, review_id, point_id, body.grade, body.card_version, body.tz
        )
    except InvalidInputError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except PointNotFoundError:
        raise point_not_found() from None
    except ReviewNotOwnedError:
        raise point_not_found() from None
    except (CardChangedError, DailyLimitReachedError) as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
    except ReviewConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return _review_response(outcome, review_id)


@router.get("/reviews/stats", response_model=ReviewStatsResponse)
def review_stats(
    tz: str = Query(default="UTC", max_length=64),
    current_user: CurrentUser = Depends(get_current_user),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> ReviewStatsResponse:
    """A year of daily review counts in the user's timezone and the streaks they imply."""
    try:
        view = service.review_stats(current_user.clerk_user_id, tz)
    except InvalidInputError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _stats_response(view)


def _require_course(user_id: str, course_id: str) -> str:
    return require_owned_course(user_id, course_id)


@router.post("/import", response_model=ImportResultResponse)
def import_cards(
    file: UploadFile = File(...),
    course_id: str | None = Form(default=None, max_length=64),
    commit: bool = Form(default=False),
    on_existing: OnExisting = Form(default="keep"),
    import_id: str | None = Form(default=None, min_length=1, max_length=64),
    plan_version: str | None = Form(default=None, max_length=64),
    current_user: CurrentUser = Depends(get_current_user),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> ImportResultResponse:
    """Preview or commit a CSV/Anki card file into one owned course or the file's courses; bad rows
    are reported per line.

    With `course_id` every row goes into that owned course. Without it, files with course columns
    place each row in the existing course whose id or unique trimmed name matches, report unmatched
    course labels in `unknown_courses` (existing points keep their course, new ones have none), and
    give rows with an empty course no course; a file without course columns answers 422
    `Choose a course for this file`.

    A preview lists every row's status and `plan_version`. A commit requires `import_id` and
    `plan_version` (422 when either is missing): it verifies the recomputed plan matches the
    preview, answers 409 `import_plan_changed` without writing when the knowledge points or
    courses changed since, and writes exactly the previewed rows. A resend of the same
    confirmation returns the stored receipt's result; reusing `import_id` for another request
    answers 409 `import_id_reused`. Existing points are kept unless `on_existing` is "update".
    """
    user_id = current_user.clerk_user_id
    course_id = _require_course(user_id, course_id) if course_id else None
    courses = {course.id: course.name for course in get_course_store().list_courses(user_id)}
    content = file.file.read(MAX_IMPORT_BYTES + 1)
    try:
        with write_context(OpContext("user", current_user.username)):
            outcome = service.import_cards(
                user_id,
                course_id,
                content,
                courses=courses,
                commit=commit,
                on_existing=on_existing,
                import_id=import_id,
                plan_version=plan_version,
            )
    except ImportTooLargeError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from exc
    except (ImportInputError, InvalidInputError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except (ImportPlanChangedError, ImportIdReusedError) as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
    return _import_response(outcome)
