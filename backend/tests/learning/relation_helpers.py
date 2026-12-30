"""Shorthands for the relation tests."""

from __future__ import annotations

from collections.abc import Collection

from app.learning.relation_service import Decisions, RelationService
from app.learning.relations import RelationKey, RelationKind, RelationState, accepted_edges


def edges(service: RelationService, user: str) -> dict[str, list[str]]:
    """The accepted prerequisites between live points: point id -> ids it requires, ordered."""
    rows = service._relations.list_rows(user, RelationState.ACCEPTED)
    return {point_id: sorted(required) for point_id, required in accepted_edges(rows, RelationKind.PREREQUISITE).items()}


def replace(service: RelationService, user: str, point_id: str, prerequisite_ids: list[str]) -> list[str]:
    """Replace the prerequisites starting from the set currently shown."""
    base = edges(service, user).get(point_id, [])
    return service.replace_prerequisites(user, point_id, prerequisite_ids, base_ids=base).prerequisite_ids


def decide(
    service: RelationService, user: str, *, accept: Collection[RelationKey], reject: Collection[RelationKey]
) -> Decisions:
    """Decide on suggestions as they are stored right now; a key without one goes out with some version."""
    pending = {row.key: row.version or "" for row in service._relations.list_rows(user, RelationState.SUGGESTED)}
    return service.decide(
        user,
        accept={key: pending.get(key, "unknown") for key in accept},
        reject={key: pending.get(key, "unknown") for key in reject},
    )
