"""Relations between knowledge points: deciding on suggestions, listing, deleting, prerequisites.

Mounted at `/api/knowledge`. Every route is scoped to the authenticated user; another user's point
answers 404, and another user's suggestion is reported as `stale`, like one that does not exist.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlmodel import Session

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.config import settings
from app.core.db import engine
from app.learning.knowledge_backend import get_knowledge_store
from app.learning.knowledge_operations import parse_point_id, point_not_found
from app.learning.relation_service import (
    BlockedReason,
    RelationNotFoundError,
    RelationService,
    StalePrerequisitesError,
)
from app.learning.relations import (
    MAX_RELATIONS_PER_USER,
    Relation,
    RelationCycleError,
    RelationKey,
    RelationKind,
    RelationSource,
    RelationStore,
)
from app.learning.service import InvalidInputError, PointNotFoundError
from app.learning.sqlalchemy_relations import SqlAlchemyRelationStore
from app.persistence.knowledge_relations import DataApiRelationStore

router = APIRouter()

MAX_DECISIONS = 200


def get_relation_store() -> RelationStore:
    """The relation store of the configured persistence backend."""
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        return DataApiRelationStore()
    return SqlAlchemyRelationStore(lambda: Session(engine))


def get_relation_service() -> RelationService:
    return RelationService(get_relation_store(), get_knowledge_store())


# --- Request / response models ---


class RelationRef(BaseModel):
    kind: RelationKind
    from_id: str
    to_id: str


class SuggestionRef(RelationRef):
    # As listed with the suggestion: a decision applies to exactly what the user saw.
    version: str = Field(..., max_length=64)


class DecisionsRequest(BaseModel):
    accept: list[SuggestionRef] = Field(..., max_length=MAX_DECISIONS)
    reject: list[SuggestionRef] = Field(..., max_length=MAX_DECISIONS)


class BlockedRelation(RelationRef):
    reason: BlockedReason


class DecisionsResponse(BaseModel):
    accepted: list[RelationRef]
    rejected: list[RelationRef]
    blocked: list[BlockedRelation]
    stale: list[RelationRef]


class RelationEnd(BaseModel):
    id: str
    term: str


class RelationResponse(BaseModel):
    kind: RelationKind
    from_: RelationEnd = Field(..., alias="from")
    to: RelationEnd
    source: RelationSource
    confidence: int | None
    quote: str | None
    quote_task_id: str | None


class PointRelationsResponse(BaseModel):
    point_id: str
    relations: list[RelationResponse]


class DeleteRelationResponse(BaseModel):
    deleted: Literal[True]
    # For undoing it: POST /api/html_notes/trash/knowledge_relation/{trash_id}/restore.
    trash_id: str


class PrerequisitesRequest(BaseModel):
    # The service holds the per-point limit: a merge can leave a point above it, which may still shrink.
    prerequisite_ids: list[str] = Field(..., max_length=MAX_RELATIONS_PER_USER)
    # The set the caller loaded; the write is refused when the stored one differs.
    base_prerequisite_ids: list[str] = Field(..., max_length=MAX_RELATIONS_PER_USER)


class PrerequisitesResponse(BaseModel):
    point_id: str
    prerequisite_ids: list[str]


class ReplacedPrerequisitesResponse(PrerequisitesResponse):
    # Trash ids of the relations this write removed.
    trash_ids: list[str]


def _key(ref: RelationRef) -> RelationKey:
    # A malformed id stays as sent: it matches nothing and comes back as stale.
    def canonical(raw: str) -> str:
        try:
            return str(UUID(raw))
        except ValueError:
            return raw

    return RelationKey.of(ref.kind, canonical(ref.from_id), canonical(ref.to_id))


def _ref(key: RelationKey) -> RelationRef:
    return RelationRef(kind=key.kind, from_id=key.from_id, to_id=key.to_id)


def _relation_response(relation: Relation, terms: Mapping[str, str]) -> RelationResponse:
    def end(point_id: str) -> RelationEnd:
        return RelationEnd(id=point_id, term=terms[point_id])

    # Validated from a mapping because `from`, the wire name, is a Python keyword.
    return RelationResponse.model_validate(
        {
            "kind": relation.key.kind,
            "from": end(relation.key.from_id),
            "to": end(relation.key.to_id),
            "source": relation.source,
            "confidence": relation.confidence,
            "quote": relation.quote,
            "quote_task_id": relation.quote_task_id,
        }
    )


# --- Endpoints ---


@router.post("/relations/decisions", response_model=DecisionsResponse)
def decide_relations(
    body: DecisionsRequest,
    current_user: CurrentUser = Depends(get_current_user),
    service: RelationService = Depends(get_relation_service),
) -> DecisionsResponse:
    """Accept and reject suggestions as listed, each on its own: nothing to decide or both ways 422."""
    if not body.accept and not body.reject:
        raise HTTPException(status_code=422, detail="Name at least one relation to accept or reject")
    try:
        decisions = service.decide(
            current_user.clerk_user_id,
            accept={_key(ref): ref.version for ref in body.accept},
            reject={_key(ref): ref.version for ref in body.reject},
        )
    except InvalidInputError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return DecisionsResponse(
        accepted=[_ref(key) for key in decisions.accepted],
        rejected=[_ref(key) for key in decisions.rejected],
        blocked=[
            BlockedRelation(kind=key.kind, from_id=key.from_id, to_id=key.to_id, reason=reason)
            for key, reason in decisions.blocked
        ],
        stale=[_ref(key) for key in decisions.stale],
    )


@router.get("/points/{point_id}/relations", response_model=PointRelationsResponse)
def point_relations(
    point_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    service: RelationService = Depends(get_relation_service),
) -> PointRelationsResponse:
    """The accepted relations at either end of a point."""
    resolved_id = parse_point_id(point_id)
    try:
        relations = service.relations_of(current_user.clerk_user_id, resolved_id)
    except PointNotFoundError:
        raise point_not_found() from None
    terms = service.terms(current_user.clerk_user_id)
    return PointRelationsResponse(
        point_id=resolved_id,
        # A point trashed between the two reads takes its relations with it.
        relations=[
            _relation_response(relation, terms)
            for relation in relations
            if relation.key.from_id in terms and relation.key.to_id in terms
        ],
    )


@router.delete("/relations/{kind}/{from_id}/{to_id}", response_model=DeleteRelationResponse)
def delete_relation(
    kind: RelationKind,
    from_id: str,
    to_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    service: RelationService = Depends(get_relation_service),
) -> DeleteRelationResponse:
    """Move one accepted relation to the trash; 404 when the user has none there."""
    key = RelationKey.of(kind, parse_point_id(from_id), parse_point_id(to_id))
    try:
        trash_id = service.delete_relation(current_user.clerk_user_id, key)
    except RelationNotFoundError:
        raise HTTPException(status_code=404, detail="Relation not found") from None
    return DeleteRelationResponse(deleted=True, trash_id=trash_id)


@router.get("/points/{point_id}/prerequisites", response_model=PrerequisitesResponse)
def get_prerequisites(
    point_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    service: RelationService = Depends(get_relation_service),
) -> PrerequisitesResponse:
    """The points this point requires (edges are dependencies, not display order)."""
    resolved_id = parse_point_id(point_id)
    try:
        ids = service.prerequisites_of(current_user.clerk_user_id, resolved_id)
    except PointNotFoundError:
        raise point_not_found() from None
    return PrerequisitesResponse(point_id=resolved_id, prerequisite_ids=ids)


@router.put("/points/{point_id}/prerequisites", response_model=ReplacedPrerequisitesResponse)
def replace_prerequisites(
    point_id: str,
    body: PrerequisitesRequest,
    current_user: CurrentUser = Depends(get_current_user),
    service: RelationService = Depends(get_relation_service),
) -> ReplacedPrerequisitesResponse:
    """Replace the prerequisite set: self-loop or past a limit 422, unknown or foreign point 404, stale base or cycle 409."""
    resolved_id = parse_point_id(point_id)
    prerequisite_ids = [parse_point_id(raw) for raw in body.prerequisite_ids]
    base_ids = [parse_point_id(raw) for raw in body.base_prerequisite_ids]
    try:
        replaced = service.replace_prerequisites(
            current_user.clerk_user_id, resolved_id, prerequisite_ids, base_ids=base_ids
        )
    except PointNotFoundError:
        raise point_not_found() from None
    except InvalidInputError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except (StalePrerequisitesError, RelationCycleError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return ReplacedPrerequisitesResponse(
        point_id=resolved_id, prerequisite_ids=replaced.prerequisite_ids, trash_ids=replaced.trash_ids
    )
