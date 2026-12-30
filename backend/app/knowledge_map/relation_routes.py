"""Relation-search API: ask a model for relations in a note or course, and read what it proposed.

Mounted at `/api/knowledge-map`. A search is a `relation_extraction` task: POST answers 202 and
the client follows it on `GET /api/file_parser/task/{task_id}`. Every route is scoped to the
authenticated user; a note or course that belongs to someone else answers 404.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field

from app.auth.dependencies import CurrentUser, get_current_user
from app.cheatsheet.service import Scope, ScopeType
from app.document_parsing.helpers import (
    USER_NOTE_GENERATION_MODELS,
    check_negative_balance,
    validate_user_model_access,
)
from app.knowledge_map.relation_tasks import DispatchError, find_in_flight, start_search
from app.knowledge_map.source import UserNotes, course_notes
from app.learning.relation_routes import RelationEnd, get_relation_service
from app.learning.relation_service import BlockedReason
from app.learning.relations import RelationKind
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.llm.model_defaults_service import resolve_model_default
from app.shared.path_helper import StorageReadError

router = APIRouter()

# The file name every generator saves a note under; as a title it tells no two notes apart.
GENERATED_NOTE_NAME = "note"


class SearchRequest(BaseModel):
    scope_type: ScopeType
    scope_id: str = Field(..., min_length=1, max_length=256)


class SearchStarted(BaseModel):
    task_id: str
    status: str
    # True when the in-flight search of the same note or course was returned.
    existing: bool


class SourceNoteRef(BaseModel):
    task_id: str
    title: str


class SuggestionOut(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    # Sent back with a decision, which then applies only to the suggestion as listed here.
    version: str

    kind: RelationKind
    from_: RelationEnd = Field(alias="from")
    to: RelationEnd
    confidence: int
    quote: str
    note: SourceNoteRef
    blocked_reason: BlockedReason | None


class SuggestionList(BaseModel):
    suggestions: list[SuggestionOut]
    running_task_id: str | None


def _require_scope(notes: UserNotes, scope: Scope) -> None:
    if scope.type is ScopeType.NOTE:
        if notes.read(scope.id) is None:
            raise HTTPException(status_code=404, detail="Note not found")
    elif not notes.has_course(scope.id):
        raise HTTPException(status_code=404, detail="Course not found")


def _source_title(notes: UserNotes, task_id: str, listed: str | None) -> str:
    """The note-list name; only a source note that still has the generated one is read for its heading."""
    if listed and listed != GENERATED_NOTE_NAME:
        return listed
    try:
        note = notes.read(task_id)
    except StorageReadError:
        # The suggestions can be judged without it.
        return task_id
    return note.title if note else task_id


@router.post("/relation-searches", response_model=SearchStarted, status_code=202)
def start_relation_search(body: SearchRequest, current_user: CurrentUser = Depends(get_current_user)) -> SearchStarted:
    """Queue a search with the user's note-generation model; billed by the tokens it uses."""
    scope = Scope(body.scope_type, body.scope_id)
    _require_scope(UserNotes(current_user), scope)
    # Billing follows the model call, so a negative balance is refused up front.
    check_negative_balance(current_user.clerk_user_id)
    running = find_in_flight(current_user.clerk_user_id, scope)
    if running is not None:
        return SearchStarted(task_id=running.id, status=running.status.value, existing=True)

    saved = resolve_model_default(
        current_user.clerk_user_id, current_user.username, "note_generation", role=current_user.effective_role
    )
    model = saved.model or USER_NOTE_GENERATION_MODELS[0]["id"]
    provider = resolve_endpoint_for_dispatch(current_user.clerk_user_id, saved.endpoint_id, model)
    validate_user_model_access(current_user.effective_role, model, "note_generation", provider)
    try:
        started = start_search(current_user.clerk_user_id, scope, model=model, provider=provider)
    except DispatchError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return SearchStarted(task_id=started.task_id, status=started.status, existing=started.existing)


@router.get("/relation-suggestions", response_model=SuggestionList)
def list_relation_suggestions(
    scope_type: ScopeType,
    scope_id: str = Query(..., min_length=1, max_length=256),
    current_user: CurrentUser = Depends(get_current_user),
) -> SuggestionList:
    """Pending suggestions quoted from the scope's notes, most confident first."""
    user_id = current_user.clerk_user_id
    scope = Scope(scope_type, scope_id)
    notes = UserNotes(current_user)
    _require_scope(notes, scope)
    refs = notes.list_notes()
    task_ids = (
        [scope.id] if scope.type is ScopeType.NOTE else [ref.task_id for ref in course_notes(refs, scope.id)]
    )

    service = get_relation_service()
    pending = service.suggestions(user_id, task_ids)
    terms = service.terms(user_id) if pending else {}
    listed = {ref.task_id: ref.title for ref in refs}
    titles: dict[str, str] = {}
    suggestions = []
    for item in pending:
        relation = item.relation
        from_id, to_id = relation.key.from_id, relation.key.to_id
        # A point deleted between the two reads takes its suggestions with it.
        if from_id not in terms or to_id not in terms:
            continue
        # A suggestion always comes from a model, which gives it all three.
        confidence, quote, source_id = relation.confidence, relation.quote, relation.quote_task_id
        assert confidence is not None and quote is not None and source_id is not None
        assert relation.version is not None
        if source_id not in titles:
            titles[source_id] = _source_title(notes, source_id, listed.get(source_id))
        # Validated from a mapping because `from`, the wire name, is a Python keyword.
        suggestions.append(
            SuggestionOut.model_validate(
                {
                    "version": relation.version,
                    "kind": relation.key.kind,
                    "from": RelationEnd(id=from_id, term=terms[from_id]),
                    "to": RelationEnd(id=to_id, term=terms[to_id]),
                    "confidence": confidence,
                    "quote": quote,
                    "note": SourceNoteRef(task_id=source_id, title=titles[source_id]),
                    "blocked_reason": item.blocked_reason,
                }
            )
        )
    running = find_in_flight(user_id, scope)
    return SuggestionList(suggestions=suggestions, running_task_id=running.id if running else None)
