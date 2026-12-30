"""Bulk knowledge point changes, change undo, export and the answer log as Operations."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from datetime import UTC, datetime
from functools import partial
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

from app.auth.dependencies import CurrentUser
from app.kernel import operations as ops
from app.learning import knowledge_backend
from app.learning.answer_log import MAX_PAGE
from app.learning.card_export import export_cards
from app.learning.explanations import ExplanationUnavailableError, PointExplanations
from app.learning.knowledge_operations import (
    AnswerResponse,
    PointEditResponse,
    PointResponse,
    answer_response,
    parse_point_id,
    point_not_found,
    point_response,
    require_owned_course,
)
from app.learning.models import KnowledgeKind
from app.learning.point_changes import ChangeConflictError, ChangeNotFoundError, UndoResult
from app.learning.relations import RelationCycleError
from app.learning.service import AnswerView, InvalidInputError, PointNotFoundError
from app.learning.store import UNSET, Unset
from app.notes.course_store import get_course_store

MAX_BULK_IDS = 2000


class BulkUpdateRequest(BaseModel):
    ids: list[str] = Field(..., min_length=1, max_length=MAX_BULK_IDS)
    kind: KnowledgeKind | None = None
    course_id: str | None = Field(default=None, max_length=64, description="An owned course id, or null to clear.")


class BulkDeleteRequest(BaseModel):
    ids: list[str] = Field(..., min_length=1, max_length=MAX_BULK_IDS)


class BulkRestoreRequest(BaseModel):
    ids: list[str] = Field(..., min_length=1, max_length=MAX_BULK_IDS)


class MergeRequest(BaseModel):
    """The duplicate that is folded into the point named in the path."""

    source_id: str


class ExportRequest(BaseModel):
    ids: list[str] | None = Field(default=None, min_length=1, max_length=MAX_BULK_IDS)


class VoidAnswerBody(BaseModel):
    voided: bool = True


class BulkUpdateResponse(BaseModel):
    change_id: str | None
    updated: list[str]
    missing: list[str]


class BulkDeleteResponse(BaseModel):
    deleted: list[str]
    missing: list[str]


class BulkRestoreResponse(BaseModel):
    restored: list[str]
    missing: list[str]


class ChangeUndoResponse(BaseModel):
    kind: Literal["edit", "merge"]
    change_id: str | None
    restored: list[str]
    changed: list[str]
    missing: list[str]


class ExportResponse(BaseModel):
    filename: str
    content: str
    count: int
    missing: list[str]


class LoggedAnswerResponse(AnswerResponse):
    point_id: str
    term: str


class KnowledgeAnswersResponse(BaseModel):
    items: list[LoggedAnswerResponse]
    total: int


class VoidAnswerResponse(BaseModel):
    point: PointResponse
    answer_id: str
    voided: bool


class BulkUpdatePoints(BulkUpdateRequest, ops.OperationInput):
    pass


class DeletePoints(BulkDeleteRequest, ops.OperationInput):
    pass


class RestorePoints(BulkRestoreRequest, ops.OperationInput):
    pass


class MergePoints(MergeRequest, ops.OperationInput):
    point_id: str


class UndoChange(ops.OperationInput):
    change_id: str


class ExportPoints(ExportRequest, ops.OperationInput):
    pass


class ListAnswers(ops.OperationInput):
    point_id: str | None = None
    wrong_only: bool = True
    limit: int = Field(default=MAX_PAGE, ge=1, le=MAX_PAGE)
    offset: int = Field(default=0, ge=0)


class VoidAnswer(VoidAnswerBody, ops.OperationInput):
    point_id: str
    answer_id: str


_change_read = partial(
    ops.operation,
    scope="knowledge:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
)

_change_write = partial(
    ops.operation,
    scope="knowledge:write",
    side_effect="write",
    mode="sync",
)


def _normalize_ids(raw_ids: Sequence[str]) -> tuple[list[str], list[tuple[str, bool]]]:
    """Canonical UUIDs in input order plus every unique token with its validity."""
    values: list[str] = []
    tokens: list[tuple[str, bool]] = []
    seen: set[tuple[str, bool]] = set()
    for raw in raw_ids:
        try:
            token, valid = str(UUID(raw)), True
        except ValueError:
            token, valid = raw, False
        key = (token, valid)
        if key in seen:
            continue
        seen.add(key)
        tokens.append(key)
        if valid:
            values.append(token)
    return values, tokens


def _missing_in_order(tokens: Sequence[tuple[str, bool]], reported: Iterable[str]) -> list[str]:
    missing = set(reported)
    return [token for token, valid in tokens if not valid or token in missing]


def _canonical_id(raw: str) -> str:
    try:
        return str(UUID(raw))
    except ValueError:
        return raw


def parse_answer_id(raw: str) -> str:
    try:
        return str(UUID(raw))
    except ValueError:
        raise ops.not_found("Answer not found") from None


def _bulk_update_target(request: BulkUpdatePoints, caller: ops.OperationCaller) -> str:
    if "course_id" in request.model_fields_set and request.course_id is not None:
        require_owned_course(caller.user.clerk_user_id, request.course_id)
    return caller.user.clerk_user_id


def _merge_target(request: MergePoints, caller: ops.OperationCaller) -> tuple[str, str]:
    return parse_point_id(request.point_id), parse_point_id(request.source_id)


def _void_answer_target(request: VoidAnswer, caller: ops.OperationCaller) -> tuple[str, str]:
    return parse_point_id(request.point_id), parse_answer_id(request.answer_id)


@_change_write(
    "knowledge.bulk_update",
    description=(
        "Set the kind or course of up to 2000 knowledge points in one change record. Returns the IDs actually "
        "changed and missing IDs; undo with knowledge.undo and the returned change_id."
    ),
    input=BulkUpdatePoints,
    output=BulkUpdateResponse,
    idempotent=True,
    undo="change",
    resolve=_bulk_update_target,
)
def bulk_update_points(request: BulkUpdatePoints, call: ops.OperationCall) -> BulkUpdateResponse:
    user_id = call.caller.user.clerk_user_id
    values, tokens = _normalize_ids(request.ids)
    has_course = "course_id" in request.model_fields_set
    course: str | None | Unset = UNSET
    if has_course:
        course = str(UUID(request.course_id)) if request.course_id is not None else None
    service = knowledge_backend.get_knowledge_service()
    try:
        result = service.update_points(user_id, values, kind=request.kind, course_id=course)
    except InvalidInputError as exc:
        raise ops.OperationError("invalid_input", 422, str(exc)) from exc
    return BulkUpdateResponse(
        change_id=result.change_id,
        updated=result.updated,
        missing=_missing_in_order(tokens, result.missing),
    )


@_change_write(
    "knowledge.delete",
    description=(
        "Move up to 2000 knowledge points to the trash and return the moved and missing IDs. Trashed points stay "
        "restorable for 7 days; undo with knowledge.restore."
    ),
    input=DeletePoints,
    output=BulkDeleteResponse,
    idempotent=True,
    undo="trash",
    resolve=ops.own_account,
)
def delete_points(request: DeletePoints, call: ops.OperationCall) -> BulkDeleteResponse:
    values, tokens = _normalize_ids(request.ids)
    deleted, missing = knowledge_backend.get_knowledge_service().delete_points(call.caller.user.clerk_user_id, values)
    return BulkDeleteResponse(deleted=deleted, missing=_missing_in_order(tokens, missing))


@_change_write(
    "knowledge.restore",
    description=(
        "Restore up to 2000 knowledge points from the trash and return the restored and missing IDs. Points outside "
        "the 7-day retention window are missing."
    ),
    input=RestorePoints,
    output=BulkRestoreResponse,
    idempotent=True,
    undo="none",
    resolve=ops.own_account,
)
def restore_points(request: RestorePoints, call: ops.OperationCall) -> BulkRestoreResponse:
    values, tokens = _normalize_ids(request.ids)
    restored, missing = knowledge_backend.get_knowledge_service().restore_points(
        call.caller.user.clerk_user_id, values
    )
    return BulkRestoreResponse(restored=restored, missing=_missing_in_order(tokens, missing))


@_change_write(
    "knowledge.merge",
    description=(
        "Fold one knowledge point into another: its answers, relations and review progress move to the target. "
        "Returns the target point and the change_id to undo with knowledge.undo within 7 days."
    ),
    input=MergePoints,
    output=PointEditResponse,
    idempotent=False,
    undo="change",
    resolve=_merge_target,
)
def merge_points(request: MergePoints, call: ops.OperationCall) -> PointEditResponse:
    target_id, source_id = call.target
    user = call.caller.user
    service = knowledge_backend.get_knowledge_service()
    explanations = PointExplanations(user.username)
    with explanations.locks(target_id, source_id):
        try:
            source_point = service.get_point(user.clerk_user_id, source_id).view.point
            target_point = service.get_point(user.clerk_user_id, target_id).view.point
        except PointNotFoundError:
            raise point_not_found() from None
        try:
            source_has_explanation = explanations.has_explanation(source_point)
            target_has_explanation = explanations.has_explanation(target_point)
            adopt_explanation = source_has_explanation and not target_has_explanation
        except ExplanationUnavailableError as exc:
            raise ops.OperationError("unavailable", 503, str(exc)) from exc
        try:
            result = service.merge_points(
                user.clerk_user_id, target_id, source_id, adopt_explanation=adopt_explanation
            )
        except PointNotFoundError:
            raise point_not_found() from None
        except InvalidInputError as exc:
            raise ops.OperationError("invalid_input", 422, str(exc)) from exc
        except RelationCycleError as exc:
            raise ops.conflict(str(exc)) from exc
    return PointEditResponse(**point_response(result.view).model_dump(), change_id=result.change_id)


def undo_change_for(user: CurrentUser, change_id: str) -> UndoResult:
    """Undo a recorded edit or merge for the REST Operation and trash restore.

    Merge undo rewrites both points, so it holds their explanation locks first; edit undo touches no files.
    """
    service = knowledge_backend.get_knowledge_service()
    change_store = knowledge_backend.get_change_store()
    source = change_store.merge_source(user.clerk_user_id, change_id)
    if source is None:
        return service.undo_change(user.clerk_user_id, change_id)
    source_id, _, target_id = source
    with PointExplanations(user.username).locks(source_id, target_id):
        return service.undo_change(user.clerk_user_id, change_id)


@_change_write(
    "knowledge.undo",
    description=(
        "Undo one recorded edit, bulk change or merge by its change_id within 7 days. Returns the change kind, the "
        "new undo change_id (for edits), and the restored, changed-since and missing point IDs. Undo again by "
        "passing the returned change_id to knowledge.undo."
    ),
    input=UndoChange,
    output=ChangeUndoResponse,
    idempotent=False,
    undo="change",
    resolve=ops.own_account,
)
def undo_change(request: UndoChange, call: ops.OperationCall) -> ChangeUndoResponse:
    try:
        result = undo_change_for(call.caller.user, request.change_id)
    except ChangeNotFoundError:
        raise ops.not_found("This change was already undone or is older than 7 days") from None
    except ChangeConflictError as exc:
        raise ops.OperationError("conflict", 409, str(exc), details={"reason": exc.reason}) from exc
    return ChangeUndoResponse(
        kind=result.kind,
        change_id=result.change_id,
        restored=result.restored,
        changed=result.changed,
        missing=result.missing,
    )


@_change_read(
    "knowledge.export",
    description=(
        "Export all knowledge points or up to 2000 listed IDs as UTF-8 CSV that imports back verbatim. Returns the "
        "filename, CSV content, exported count and missing IDs."
    ),
    input=ExportPoints,
    output=ExportResponse,
    resolve=ops.own_account,
)
def export_points(request: ExportPoints, call: ops.OperationCall) -> ExportResponse:
    user_id = call.caller.user.clerk_user_id
    service = knowledge_backend.get_knowledge_service()
    if request.ids is None:
        points, _ = service.export_points(user_id, None)
        missing: list[str] = []
    else:
        values, tokens = _normalize_ids(request.ids)
        points, reported = service.export_points(user_id, values)
        missing = _missing_in_order(tokens, reported)
    course_names = {course.id: course.name for course in get_course_store().list_courses(user_id)}
    content = export_cards(points, course_names)
    filename = f"knowledge-points-{datetime.now(UTC).strftime('%Y%m%d')}.csv"
    return ExportResponse(filename=filename, content=content, count=len(points), missing=missing)


@_change_read(
    "knowledge.list_answers",
    description=(
        "List answers of your active knowledge points, newest first, including voided ones, optionally for one "
        "point or only wrong answers. Returns the answers with point_id and term plus the total matching count."
    ),
    input=ListAnswers,
    output=KnowledgeAnswersResponse,
    resolve=ops.own_account,
)
def list_answers(request: ListAnswers, call: ops.OperationCall) -> KnowledgeAnswersResponse:
    point_id = _canonical_id(request.point_id) if request.point_id is not None else None
    items, total = knowledge_backend.get_knowledge_service().list_answers(
        call.caller.user.clerk_user_id,
        point_id=point_id,
        wrong_only=request.wrong_only,
        limit=request.limit,
        offset=request.offset,
    )
    return KnowledgeAnswersResponse(
        items=[
            LoggedAnswerResponse(
                **answer_response(AnswerView(item.record, item.counts_toward_mastery)).model_dump(),
                point_id=item.record.point_id,
                term=item.term,
            )
            for item in items
        ],
        total=total,
    )


@_change_write(
    "knowledge.void_answer",
    description=(
        "Void one recorded answer so it stops counting toward mastery, or pass voided=false to count it again. "
        "Returns the point and the answer's current voided state; call with the opposite voided value to undo."
    ),
    input=VoidAnswer,
    output=VoidAnswerResponse,
    idempotent=True,
    undo="void",
    resolve=_void_answer_target,
)
def void_answer(request: VoidAnswer, call: ops.OperationCall) -> VoidAnswerResponse:
    point_id, answer_id = call.target
    try:
        view, _changed = knowledge_backend.get_knowledge_service().void_answer(
            call.caller.user.clerk_user_id, point_id, answer_id, voided=request.voided
        )
    except PointNotFoundError:
        raise point_not_found() from None
    return VoidAnswerResponse(point=point_response(view), answer_id=answer_id, voided=request.voided)
