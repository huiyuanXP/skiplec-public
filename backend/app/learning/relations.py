"""Relations between two knowledge points: the types, the storage seam and the rules of every write.

One row per `(from_id, to_id, kind)` carries its whole life: a model's suggestion, the user's
acceptance or rejection, or an edge the user drew. The primary key is what keeps a rejected
suggestion from coming back. The rules here are pure functions over the locked rows; both
persistence backends only lock, read and apply the change a rule returns.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Iterable, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, Protocol, TypeVar

from app.shared.prerequisite_graph import PrerequisiteError, validate_prerequisites

# Rows of one user: bounds the graph walk of a validation and the size of a listing.
MAX_RELATIONS_PER_USER = 3000
MAX_PREREQUISITES_PER_POINT = 50
MAX_QUOTE_CHARS = 500


class RelationKind(StrEnum):
    # `to` requires `from`.
    PREREQUISITE = "prerequisite"
    # `from` is the whole, `to` is one of its parts.
    CONTAINS = "contains"
    # No direction; the smaller id is stored as `from`.
    SIMILAR = "similar"


class RelationState(StrEnum):
    SUGGESTED = "suggested"
    ACCEPTED = "accepted"
    REJECTED = "rejected"


class RelationSource(StrEnum):
    MANUAL = "manual"
    MODEL = "model"


class RelationCycleError(ValueError):
    """The relations would make a knowledge point require or contain itself through other points."""


@dataclass(frozen=True, order=True)
class RelationKey:
    """The identity of a relation. Build it with `of`, which gives `similar` its one orientation."""

    from_id: str
    to_id: str
    kind: RelationKind

    @classmethod
    def of(cls, kind: RelationKind, from_id: str, to_id: str) -> RelationKey:
        if kind is RelationKind.SIMILAR and to_id < from_id:
            from_id, to_id = to_id, from_id
        return cls(from_id, to_id, kind)


@dataclass(frozen=True)
class RelationRow:
    """A stored relation without its quote, so a listing of every row stays small."""

    key: RelationKey
    state: RelationState
    source: RelationSource
    # Percent, 0-100; None for a manual relation.
    confidence: int | None = None
    quote_task_id: str | None = None
    # Names the confidence, quote and source note as stored, so a decision applies to what the
    # user saw; None on a relation that was not read from the store.
    version: str | None = field(default=None, compare=False, kw_only=True)


@dataclass(frozen=True)
class Relation(RelationRow):
    """A relation with the sentence that supports it: what an insert writes and a detail view reads."""

    # The exact slice of the note `quote_task_id`; None for a manual relation.
    quote: str | None = None


@dataclass(frozen=True)
class LockedRelations:
    """What a write decides on, read while the user's points are locked."""

    # Live points of the user.
    known: frozenset[str]
    # Every relation of the user, those with an end in the trash included.
    rows: Sequence[RelationRow]
    # The deleted relation the write asked for by `trash_id`, while it can still be restored.
    trashed: Relation | None = None
    # A replay reads its undo ids under the same locks without borrowing a second connection.
    transaction: Any = field(kw_only=True, repr=False, compare=False)

    def is_live(self, key: RelationKey) -> bool:
        return key.from_id in self.known and key.to_id in self.known


@dataclass(frozen=True)
class RelationChange:
    """The rows a write touches, applied in field order; everything left out stays as it is."""

    # (trash id, key): the row moves to the trash with its source, confidence and quote.
    trash: Sequence[tuple[str, RelationKey]] = ()
    # Trash ids that leave the trash; the restored relation is an `insert`.
    untrash: Sequence[str] = ()
    # (target, source): deleted relations of `source` follow it to `target`.
    reattach_trash: tuple[str, str] | None = None
    delete: Sequence[RelationKey] = ()
    # (current key, new key): the row keeps its state, source, confidence, quote and creation time.
    move: Sequence[tuple[RelationKey, RelationKey]] = ()
    set_state: Sequence[tuple[RelationKey, RelationState]] = ()
    insert: Sequence[Relation] = ()


T = TypeVar("T")


class RelationStore(Protocol):
    """Every method scopes to `clerk_user_id`; a storage failure raises `KnowledgeStoreError`."""

    def list_rows(
        self, clerk_user_id: str, state: RelationState, *, include_trashed: bool = False
    ) -> list[RelationRow]:
        """Relations in `state` whose two ends are live, ordered by key.

        `include_trashed` adds those with an end in the trash: a restore brings them back, so the
        graph checks count them.
        """
        ...

    def list_relations(
        self,
        clerk_user_id: str,
        state: RelationState,
        *,
        point_id: str | None = None,
        quote_task_ids: Collection[str] | None = None,
    ) -> list[Relation]:
        """Like `list_rows` with quotes, for one point (either end) or for quotes from the given notes."""
        ...

    def latest_trash_ids(self, clerk_user_id: str, keys: Sequence[RelationKey], *, locked: LockedRelations) -> list[str]:
        """Latest retained deletion per key in input order, skipping keys absent from the user's trash."""
        ...

    def update(
        self,
        clerk_user_id: str,
        decide: Callable[[LockedRelations], tuple[RelationChange, T]],
        confirm: Callable[[Any, T], None] | None = None,
        *,
        trash_id: str | None = None,
    ) -> T:
        """Lock the user's points, let `decide` choose the change, apply it, and return its result.

        `confirm` runs after the rows are written and before the commit, with the open transaction
        (a SQLAlchemy `Session` or a Data API transaction) and the result of `decide`: what it
        writes there commits with the relations or not at all. Whatever either callback raises
        rolls the write back and propagates unchanged. `trash_id` locks that deleted relation too
        and hands it to `decide` as `trashed`.
        """
        ...


# Kinds with a direction: the accepted relations of each form a graph without cycles.
DIRECTED_KINDS = (RelationKind.PREREQUISITE, RelationKind.CONTAINS)


def accepted_edges(rows: Iterable[RelationRow], kind: RelationKind) -> dict[str, list[str]]:
    """Accepted relations of one kind as `to` id -> its `from` ids, e.g. a point -> the points it requires."""
    edges: dict[str, list[str]] = {}
    for row in rows:
        if row.key.kind is kind and row.state is RelationState.ACCEPTED:
            edges.setdefault(row.key.to_id, []).append(row.key.from_id)
    return edges


# Which row survives when a merge puts two on the same key: the user's decisions outrank a pending
# suggestion, and an accepted relation outranks a rejected one.
_MERGE_RANK = {RelationState.ACCEPTED: 2, RelationState.REJECTED: 1, RelationState.SUGGESTED: 0}


@dataclass
class _MergeRows:
    delete: list[RelationKey] = field(default_factory=list)
    move: list[tuple[RelationKey, RelationKey]] = field(default_factory=list)


def plan_merge(target_id: str, source_id: str, locked: LockedRelations) -> RelationChange:
    """Reattach the relations of `source_id`, deleted ones included, to `target_id`; edges between the two vanish.

    Raises `RelationCycleError` when the merged point would require or contain itself through others.
    """
    result: dict[RelationKey, RelationRow] = {
        row.key: row for row in locked.rows if source_id not in (row.key.from_id, row.key.to_id)
    }
    change = _MergeRows()
    for row in locked.rows:
        if row.key in result:
            continue
        from_id, to_id = (target_id if end == source_id else end for end in (row.key.from_id, row.key.to_id))
        key = RelationKey.of(row.key.kind, from_id, to_id)
        held = result.get(key)
        if from_id == to_id or (held is not None and _MERGE_RANK[held.state] >= _MERGE_RANK[row.state]):
            change.delete.append(row.key)
            continue
        if held is not None:
            change.delete.append(key)
        change.move.append((row.key, key))
        result[key] = RelationRow(key, row.state, row.source, row.confidence, row.quote_task_id)

    # A cycle the merge closes runs through the target. Edges at trashed points count, because a
    # restore brings them back.
    everyone = {target_id} | {end for key in result for end in (key.from_id, key.to_id)}
    for kind in DIRECTED_KINDS:
        edges = accepted_edges(result.values(), kind)
        try:
            validate_prerequisites(
                target_id, edges.get(target_id, []), known_ids=everyone, existing=edges, subject="knowledge point"
            )
        except PrerequisiteError as error:
            raise RelationCycleError("Merging these points would create a cycle of relations") from error
    return RelationChange(reattach_trash=(target_id, source_id), delete=change.delete, move=change.move)
