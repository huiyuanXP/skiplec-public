"""Relation use cases: edit prerequisites, decide on suggestions, store what a search found.

Every write runs as one rule inside `RelationStore.update`, so the check and the write see the
same locked rows, and the shared prerequisite graph is validated in one place for every caller.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal
from uuid import uuid4

from app.learning.relations import (
    DIRECTED_KINDS,
    MAX_PREREQUISITES_PER_POINT,
    MAX_RELATIONS_PER_USER,
    LockedRelations,
    Relation,
    RelationChange,
    RelationCycleError,
    RelationKey,
    RelationKind,
    RelationRow,
    RelationSource,
    RelationState,
    RelationStore,
    accepted_edges,
)
from app.learning.service import InvalidInputError, PointNotFoundError
from app.learning.store import KnowledgeStore
from app.shared.logger import get_logger
from app.shared.prerequisite_graph import PrerequisiteError, validate_prerequisites

logger = get_logger(__name__)

# Why a suggested relation cannot be accepted as things stand.
BlockedReason = Literal["cycle", "too_many_prerequisites"]


_REFUSED: dict[BlockedReason, str] = {
    "cycle": "Restoring this relation would create a cycle",
    "too_many_prerequisites": f"The point already has {MAX_PREREQUISITES_PER_POINT} prerequisites",
}


class RelationNotFoundError(LookupError):
    """The user has no such accepted relation."""


class StalePrerequisitesError(ValueError):
    """The prerequisites changed after the caller read them."""


class RestoreRefusedError(ValueError):
    """The deleted relation does not fit the current ones; the message is shown to the user."""


@dataclass(frozen=True)
class Suggestion:
    relation: Relation
    blocked_reason: BlockedReason | None


@dataclass(frozen=True)
class Decisions:
    accepted: list[RelationKey] = field(default_factory=list)
    rejected: list[RelationKey] = field(default_factory=list)
    blocked: list[tuple[RelationKey, BlockedReason]] = field(default_factory=list)
    # Not pending as the caller saw it: decided elsewhere, replaced by a newer search, or one end is gone.
    stale: list[RelationKey] = field(default_factory=list)


@dataclass(frozen=True)
class ReplacedPrerequisites:
    prerequisite_ids: list[str]
    # Of the removed relations, for `restore_relation`.
    trash_ids: list[str]


@dataclass(frozen=True)
class SavedSuggestions:
    saved: int
    # Left out because the user already accepted or rejected the same relation.
    already_decided: int


def _log(action: str) -> None:
    logger.info(
        "Knowledge relations changed",
        extra={"event_domain": "knowledge", "event_action": action, "event_outcome": "success"},
    )


def _changed(locked: LockedRelations, change: RelationChange) -> RelationChange:
    """`change`, checked against the per-user limit: InvalidInputError when it grows a full set of rows.

    Every row counts: suggestions, rejections and relations of trashed points. A user above the
    limit can still shrink or swap.
    """
    stored = {row.key for row in locked.rows}
    left = stored.difference(change.delete, (key for _, key in change.trash))
    after = len(left | {relation.key for relation in change.insert})
    if after > MAX_RELATIONS_PER_USER and after > len(stored):
        raise InvalidInputError(f"You can hold at most {MAX_RELATIONS_PER_USER} relations, suggestions included")
    return change


def _directed_edges(rows: Collection[RelationRow]) -> dict[RelationKind, dict[str, list[str]]]:
    return {kind: accepted_edges(rows, kind) for kind in DIRECTED_KINDS}


def _blocked(
    key: RelationKey, known: Collection[str], graphs: dict[RelationKind, dict[str, list[str]]]
) -> BlockedReason | None:
    """Whether adding this relation to the accepted `graphs` is refused, and why."""
    if key.kind not in graphs:
        return None
    edges = graphs[key.kind]
    try:
        validate_prerequisites(
            key.to_id, [key.from_id], known_ids=known, existing=edges, subject="knowledge point"
        )
    except PrerequisiteError as error:
        if error.code == "cycle":
            return "cycle"
        raise
    full = key.kind is RelationKind.PREREQUISITE and len(edges.get(key.to_id, ())) >= MAX_PREREQUISITES_PER_POINT
    return "too_many_prerequisites" if full else None


class RelationService:
    def __init__(self, relations: RelationStore, knowledge: KnowledgeStore) -> None:
        self._relations = relations
        self._knowledge = knowledge

    def _require_point(self, clerk_user_id: str, point_id: str) -> None:
        if self._knowledge.get_point(clerk_user_id, point_id) is None:
            raise PointNotFoundError(point_id)

    def terms(self, clerk_user_id: str) -> dict[str, str]:
        """Term of every live point, for naming the ends of a relation."""
        return {point.id: point.term for point in self._knowledge.list_match_points(clerk_user_id)}

    # --- accepted relations ---

    def relations_of(self, clerk_user_id: str, point_id: str) -> list[Relation]:
        """Accepted relations at either end of a point; PointNotFoundError for an unknown point."""
        self._require_point(clerk_user_id, point_id)
        return self._relations.list_relations(clerk_user_id, RelationState.ACCEPTED, point_id=point_id)

    def prerequisites_of(self, clerk_user_id: str, point_id: str) -> list[str]:
        """Ids of the points `point_id` requires, ordered; PointNotFoundError for an unknown point."""
        self._require_point(clerk_user_id, point_id)
        rows = self._relations.list_rows(clerk_user_id, RelationState.ACCEPTED)
        return sorted(accepted_edges(rows, RelationKind.PREREQUISITE).get(point_id, []))

    def replace_prerequisites(
        self, clerk_user_id: str, point_id: str, prerequisite_ids: Sequence[str], *, base_ids: Sequence[str]
    ) -> ReplacedPrerequisites:
        """Replace the prerequisites of a point, given the set the caller started from.

        Edges that stay keep their source and quote, new ones are the user's own, and removed ones
        go to the trash. If the requested set is already stored, a retry returns the latest retained
        undo ids without writing. A stored set matching neither the base nor the request raises
        StalePrerequisitesError. Unknown ends raise PointNotFoundError, self-loops and exceeded
        limits raise InvalidInputError, and cycles raise RelationCycleError.
        """
        wanted = set(prerequisite_ids)
        base = set(base_ids)

        def edge(prerequisite_id: str) -> RelationKey:
            return RelationKey.of(RelationKind.PREREQUISITE, prerequisite_id, point_id)

        removed_keys = [edge(prerequisite_id) for prerequisite_id in sorted(base - wanted)]

        def decide(locked: LockedRelations) -> tuple[RelationChange, ReplacedPrerequisites]:
            if point_id not in locked.known:
                raise PointNotFoundError(point_id)
            edges = accepted_edges(locked.rows, RelationKind.PREREQUISITE)
            # An edge to a trashed point is not shown, so it is not part of the set being replaced:
            # it waits in the table for the restore, and counts towards the limit until then.
            held = edges.get(point_id, [])
            current = {prerequisite for prerequisite in held if prerequisite in locked.known}
            if current != base:
                # An edge to remove that is only hidden, its point being in the trash, was never removed.
                if current == wanted and not (base - wanted).intersection(held):
                    trash_ids = self._relations.latest_trash_ids(clerk_user_id, removed_keys, locked=locked)
                    return RelationChange(), ReplacedPrerequisites(sorted(wanted), trash_ids)
                raise StalePrerequisitesError("The prerequisites changed since they were loaded")
            # A merge can leave a point above the limit; it can still shrink or swap.
            hidden = len(held) - len(current)
            if len(wanted) > len(current) and len(wanted) + hidden > MAX_PREREQUISITES_PER_POINT:
                raise InvalidInputError(
                    f"A point can have at most {MAX_PREREQUISITES_PER_POINT} prerequisites, "
                    "those in the trash included"
                )
            try:
                validate_prerequisites(
                    point_id, wanted, known_ids=locked.known, existing=edges, subject="knowledge point"
                )
            except PrerequisiteError as error:
                if error.code == "unknown_node":
                    raise PointNotFoundError(point_id) from error
                if error.code == "cycle":
                    raise RelationCycleError(str(error)) from error
                raise InvalidInputError(str(error)) from error

            added = [edge(prerequisite_id) for prerequisite_id in sorted(wanted - current)]
            removed = [(uuid4().hex, key) for key in removed_keys]
            # Drawing an edge by hand overrides a pending or rejected suggestion of the same edge.
            stored = {row.key for row in locked.rows}
            change = RelationChange(
                trash=removed,
                delete=[key for key in added if key in stored],
                insert=[Relation(key, RelationState.ACCEPTED, RelationSource.MANUAL) for key in added],
            )
            return _changed(locked, change), ReplacedPrerequisites(sorted(wanted), [trash_id for trash_id, _ in removed])

        replaced = self._relations.update(clerk_user_id, decide)
        _log("prerequisites_replaced")
        return replaced

    def delete_relation(self, clerk_user_id: str, key: RelationKey) -> str:
        """Move one accepted relation to the trash and return its trash id.

        RelationNotFoundError when it is not there.
        """
        trash_id = uuid4().hex

        def decide(locked: LockedRelations) -> tuple[RelationChange, None]:
            row = next((row for row in locked.rows if row.key == key), None)
            if row is None or row.state is not RelationState.ACCEPTED or not locked.is_live(key):
                raise RelationNotFoundError(key)
            return RelationChange(trash=[(trash_id, key)]), None

        self._relations.update(clerk_user_id, decide)
        _log("relation_deleted")
        return trash_id

    def restore_relation(self, clerk_user_id: str, trash_id: str) -> None:
        """Bring a deleted relation back with its source, confidence and quote.

        It takes the place of a suggestion or rejection of the same relation made since. Raises
        RelationNotFoundError when it is not in the user's trash, and RestoreRefusedError when the
        user's points, relations or limits have no place for it now; it then stays in the trash.
        """

        def decide(locked: LockedRelations) -> tuple[RelationChange, None]:
            relation = locked.trashed
            if relation is None:
                raise RelationNotFoundError(trash_id)
            key = relation.key
            if not locked.is_live(key):
                raise RestoreRefusedError("Restore the knowledge points of this relation first")
            held = next((row for row in locked.rows if row.key == key), None)
            if held is not None and held.state is RelationState.ACCEPTED:
                raise RestoreRefusedError("This relation already exists")
            reason = _blocked(key, locked.known, _directed_edges(locked.rows))
            if reason is not None:
                raise RestoreRefusedError(_REFUSED[reason])
            change = RelationChange(
                untrash=[trash_id], delete=[] if held is None else [key], insert=[relation]
            )
            try:
                return _changed(locked, change), None
            except InvalidInputError as error:
                raise RestoreRefusedError(str(error)) from error

        self._relations.update(clerk_user_id, decide, trash_id=trash_id)
        _log("relation_restored")

    # --- suggestions ---

    def suggestions(self, clerk_user_id: str, quote_task_ids: Collection[str]) -> list[Suggestion]:
        """Pending suggestions quoted from the given notes, most confident first."""
        pending = self._relations.list_relations(
            clerk_user_id, RelationState.SUGGESTED, quote_task_ids=quote_task_ids
        )
        if not pending:
            return []
        # The same edges `decide` checks against, so the listing and the decision agree.
        graphs = _directed_edges(
            self._relations.list_rows(clerk_user_id, RelationState.ACCEPTED, include_trashed=True)
        )
        found = [
            Suggestion(relation, _blocked(relation.key, (relation.key.from_id, relation.key.to_id), graphs))
            for relation in pending
        ]
        return sorted(found, key=lambda item: (-(item.relation.confidence or 0), item.relation.key))

    def decide(
        self, clerk_user_id: str, *, accept: Mapping[RelationKey, str], reject: Mapping[RelationKey, str]
    ) -> Decisions:
        """Accept and reject pending suggestions, each on its own, given the `version` the user saw.

        Directed relations are checked one by one from the most confident down, so of two that
        close a cycle together the better one is written and the other stays pending as `blocked`.
        """
        if accept.keys() & reject.keys():
            raise InvalidInputError("A suggestion cannot be accepted and rejected at once")
        seen = {**accept, **reject}

        def rule(locked: LockedRelations) -> tuple[RelationChange, Decisions]:
            pending = {
                row.key: row
                for row in locked.rows
                if row.state is RelationState.SUGGESTED
                and locked.is_live(row.key)
                and row.version == seen.get(row.key)
            }
            graphs = _directed_edges(locked.rows)
            result = Decisions(stale=sorted(seen.keys() - pending.keys()))
            for key in sorted(accept.keys() & pending.keys(), key=lambda k: (-(pending[k].confidence or 0), k)):
                reason = _blocked(key, locked.known, graphs)
                if reason is not None:
                    result.blocked.append((key, reason))
                    continue
                result.accepted.append(key)
                if key.kind in graphs:
                    graphs[key.kind].setdefault(key.to_id, []).append(key.from_id)
            result.rejected.extend(sorted(reject.keys() & pending.keys()))
            change = RelationChange(
                set_state=[
                    *((key, RelationState.ACCEPTED) for key in result.accepted),
                    *((key, RelationState.REJECTED) for key in result.rejected),
                ]
            )
            return change, result

        decisions = self._relations.update(clerk_user_id, rule)
        _log("suggestions_decided")
        return decisions

    def save_suggestions(
        self,
        clerk_user_id: str,
        found: Sequence[Relation],
        *,
        searched_task_ids: Collection[str],
        confirm: Callable[[Any, SavedSuggestions], None] | None = None,
    ) -> SavedSuggestions:
        """Replace the pending suggestions quoted from the searched notes with `found`.

        `searched_task_ids` names the notes the search read to their end: a suggestion quoted from
        any other note stays unless `found` holds the same relation. Relations the user already
        decided stay untouched, and a point deleted while the search ran drops its suggestions.
        `confirm` runs in the open transaction before the commit; raising there stores nothing.
        """

        def rule(locked: LockedRelations) -> tuple[RelationChange, SavedSuggestions]:
            stored = {row.key: row for row in locked.rows}
            best: dict[RelationKey, Relation] = {}
            decided: set[RelationKey] = set()
            for relation in sorted(found, key=lambda item: (-(item.confidence or 0), item.key)):
                held = stored.get(relation.key)
                if held is not None and held.state is not RelationState.SUGGESTED:
                    decided.add(relation.key)
                elif locked.is_live(relation.key):
                    best.setdefault(relation.key, relation)
            replaced = [
                row.key
                for row in locked.rows
                if row.state is RelationState.SUGGESTED
                and (row.quote_task_id in searched_task_ids or row.key in best)
            ]
            room = max(0, MAX_RELATIONS_PER_USER - (len(locked.rows) - len(replaced)))
            kept = list(best.values())[:room]
            change = RelationChange(delete=replaced, insert=kept)
            return change, SavedSuggestions(len(kept), len(decided))

        saved = self._relations.update(clerk_user_id, rule, confirm)
        _log("suggestions_saved")
        return saved
