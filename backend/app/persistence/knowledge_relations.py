"""RDS Data API implementation of `RelationStore` (`knowledge_relations`).

Writes travel as JSON documents expanded by `jsonb_to_recordset`, so a change of many relations
costs a few Data API calls. Reads page by key to stay under the 1 MiB response limit.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Collection, Mapping, Sequence
from typing import Any, TypeVar

from app.learning import relation_trash
from app.learning.relations import (
    LockedRelations,
    Relation,
    RelationChange,
    RelationKey,
    RelationKind,
    RelationRow,
    RelationSource,
    RelationState,
)
from app.learning.store import KnowledgeStoreError
from app.persistence.data_api import DataApiDatabase, DataApiResponseTooLargeError

T = TypeVar("T")

# Rows of one response: ids and enums alone, and with a quote of up to 500 characters.
_ROW_PAGE = 1000
_QUOTE_PAGE = 250
# Rows of one write statement, so its JSON parameter stays within the request limit.
_WRITE_BATCH = 500

_LOCK_POINTS_SQL = """
SELECT id
FROM knowledge_points
WHERE clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
ORDER BY id
FOR UPDATE
""".strip()

_ROW_COLUMNS = (
    "r.from_id, r.to_id, r.kind, r.state, r.source, r.confidence, r.quote_task_id, "
    "md5(concat_ws(':', r.confidence, r.quote_task_id, r.quote)) AS version"
)


def _select_sql(columns: str, conditions: Sequence[str]) -> str:
    """One page of the user's relations after the `(:after_from, :after_to, :after_kind)` key."""
    where = "\n  AND ".join(
        [
            "f.clerk_user_id = :clerk_user_id",
            "t.clerk_user_id = :clerk_user_id",
            "(CAST(:after_from AS uuid) IS NULL OR (r.from_id, r.to_id, r.kind) > "
            "(CAST(:after_from AS uuid), CAST(:after_to AS uuid), CAST(:after_kind AS TEXT)))",
            *conditions,
        ]
    )
    return f"""
SELECT {columns}
FROM knowledge_relations r
JOIN knowledge_points f ON f.id = r.from_id
JOIN knowledge_points t ON t.id = r.to_id
WHERE {where}
ORDER BY r.from_id, r.to_id, r.kind
LIMIT :row_limit
""".strip()


_IN_STATE = ("r.state = :state",)
_LIVE = ("f.deleted_at IS NULL", "t.deleted_at IS NULL", *_IN_STATE)
_ALL_ROWS_SQL = _select_sql(_ROW_COLUMNS, ())
_STATE_ROWS_SQL = _select_sql(_ROW_COLUMNS, _IN_STATE)
_LIVE_ROWS_SQL = _select_sql(_ROW_COLUMNS, _LIVE)

_KEY_RECORD = "(from_id text, to_id text, kind text)"
_KEY_MATCH = "r.from_id = CAST(c.from_id AS uuid)\n  AND r.to_id = CAST(c.to_id AS uuid)\n  AND r.kind = c.kind"

_DELETE_SQL = f"""
DELETE FROM knowledge_relations AS r
USING jsonb_to_recordset(CAST(:changes AS jsonb)) AS c{_KEY_RECORD}
WHERE {_KEY_MATCH}
""".strip()

_MOVE_SQL = f"""
UPDATE knowledge_relations AS r
SET from_id = CAST(c.new_from_id AS uuid),
    to_id = CAST(c.new_to_id AS uuid),
    kind = c.new_kind,
    updated_at = CURRENT_TIMESTAMP
FROM jsonb_to_recordset(CAST(:changes AS jsonb))
    AS c(from_id text, to_id text, kind text, new_from_id text, new_to_id text, new_kind text)
WHERE {_KEY_MATCH}
""".strip()

_SET_STATE_SQL = f"""
UPDATE knowledge_relations AS r
SET state = c.state,
    updated_at = CURRENT_TIMESTAMP
FROM jsonb_to_recordset(CAST(:changes AS jsonb)) AS c(from_id text, to_id text, kind text, state text)
WHERE {_KEY_MATCH}
""".strip()

_INSERT_SQL = """
INSERT INTO knowledge_relations (from_id, to_id, kind, state, source, confidence, quote, quote_task_id)
SELECT CAST(c.from_id AS uuid), CAST(c.to_id AS uuid), c.kind, c.state, c.source, c.confidence, c.quote,
    c.quote_task_id
FROM jsonb_to_recordset(CAST(:changes AS jsonb))
    AS c(from_id text, to_id text, kind text, state text, source text, confidence integer, quote text,
         quote_task_id text)
""".strip()


def _key(row: Mapping[str, Any]) -> RelationKey:
    return RelationKey(str(row["from_id"]), str(row["to_id"]), RelationKind(row["kind"]))


def _row(row: Mapping[str, Any]) -> RelationRow:
    confidence = row["confidence"]
    return RelationRow(
        _key(row),
        RelationState(row["state"]),
        RelationSource(row["source"]),
        None if confidence is None else int(confidence),
        row["quote_task_id"],
        version=row["version"],
    )


def _relation(row: Mapping[str, Any]) -> Relation:
    stored = _row(row)
    return Relation(
        stored.key,
        stored.state,
        stored.source,
        stored.confidence,
        stored.quote_task_id,
        row["quote"],
        version=stored.version,
    )


def _pages(transaction: Any, sql: str, parameters: Mapping[str, Any], page: int) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    after: dict[str, Any] = {"after_from": None, "after_to": None, "after_kind": None}
    while True:
        batch = transaction.query(sql, {**parameters, **after, "row_limit": page})
        rows.extend(batch)
        if len(batch) < page:
            return rows
        last = batch[-1]
        after = {"after_from": str(last["from_id"]), "after_to": str(last["to_id"]), "after_kind": last["kind"]}


def _fields(key: RelationKey) -> dict[str, str]:
    return {"from_id": key.from_id, "to_id": key.to_id, "kind": key.kind.value}


def _write(transaction: Any, sql: str, records: list[dict[str, Any]]) -> None:
    for start in range(0, len(records), _WRITE_BATCH):
        transaction.execute(sql, {"changes": json.dumps(records[start : start + _WRITE_BATCH], ensure_ascii=False)})


def lock_relations(transaction: Any, clerk_user_id: str, trash_id: str | None = None) -> LockedRelations:
    """Lock the user's live points, so relation writes serialize, then read what a write decides on."""
    owner = {"clerk_user_id": clerk_user_id}
    known = frozenset(str(row["id"]) for row in transaction.query(_LOCK_POINTS_SQL, owner))
    rows = [_row(row) for row in _pages(transaction, _ALL_ROWS_SQL, owner, _ROW_PAGE)]
    trashed = relation_trash.lock_trashed(transaction, clerk_user_id, trash_id) if trash_id else None
    return LockedRelations(known, rows, trashed, transaction=transaction)


def apply_relation_change(transaction: Any, change: RelationChange) -> None:
    """Write `change` in its field order inside the caller's transaction."""
    for start in range(0, len(change.trash), _WRITE_BATCH):
        relation_trash.move_to_trash(transaction, change.trash[start : start + _WRITE_BATCH], id_type="uuid")
    relation_trash.remove_from_trash(transaction, change.untrash)
    if change.reattach_trash is not None:
        relation_trash.reattach_trash(transaction, *change.reattach_trash, id_type="uuid")
    _write(transaction, _DELETE_SQL, [_fields(key) for key in change.delete])
    _write(
        transaction,
        _MOVE_SQL,
        [
            {**_fields(current), "new_from_id": new.from_id, "new_to_id": new.to_id, "new_kind": new.kind.value}
            for current, new in change.move
        ],
    )
    _write(transaction, _SET_STATE_SQL, [{**_fields(key), "state": state.value} for key, state in change.set_state])
    _write(
        transaction,
        _INSERT_SQL,
        [
            {
                **_fields(relation.key),
                "state": relation.state.value,
                "source": relation.source.value,
                "confidence": relation.confidence,
                "quote": relation.quote,
                "quote_task_id": relation.quote_task_id,
            }
            for relation in change.insert
        ],
    )


def _failure(operation: str, exc: Exception) -> KnowledgeStoreError:
    """The store error for a failed database call; an oversized response says so."""
    if isinstance(exc, DataApiResponseTooLargeError):
        return KnowledgeStoreError(f"{operation}: the result was too large for the Data API")
    return KnowledgeStoreError(operation)


class _CallbackFailed(Exception):
    """Carries an exception from `decide` or `confirm` through the transaction's rollback."""

    def __init__(self, original: Exception) -> None:
        super().__init__(str(original))
        self.original = original


def _call(callback: Callable[..., T], *args: Any) -> T:
    try:
        return callback(*args)
    except Exception as exc:
        raise _CallbackFailed(exc) from exc


class DataApiRelationStore:
    def __init__(self, database: DataApiDatabase | None = None) -> None:
        self._explicit_database = database

    @property
    def _database(self) -> DataApiDatabase:
        if self._explicit_database is not None:
            return self._explicit_database
        # The point store's merge writes relations through this module, so the import runs late.
        from app.persistence.knowledge_points import default_database

        return default_database()

    def _list(self, sql: str, parameters: Mapping[str, Any], page: int) -> list[dict[str, Any]]:
        try:
            with self._database.transaction() as transaction:
                return _pages(transaction, sql, parameters, page)
        except Exception as exc:
            raise _failure("Knowledge relation listing failed", exc) from exc

    def list_rows(
        self, clerk_user_id: str, state: RelationState, *, include_trashed: bool = False
    ) -> list[RelationRow]:
        parameters = {"clerk_user_id": clerk_user_id, "state": state.value}
        sql = _STATE_ROWS_SQL if include_trashed else _LIVE_ROWS_SQL
        return [_row(row) for row in self._list(sql, parameters, _ROW_PAGE)]

    def list_relations(
        self,
        clerk_user_id: str,
        state: RelationState,
        *,
        point_id: str | None = None,
        quote_task_ids: Collection[str] | None = None,
    ) -> list[Relation]:
        conditions = list(_LIVE)
        parameters: dict[str, Any] = {"clerk_user_id": clerk_user_id, "state": state.value}
        if point_id is not None:
            conditions.append("(r.from_id = CAST(:point_id AS uuid) OR r.to_id = CAST(:point_id AS uuid))")
            parameters["point_id"] = point_id
        if quote_task_ids is not None:
            conditions.append("r.quote_task_id IN (SELECT jsonb_array_elements_text(CAST(:task_ids AS jsonb)))")
            parameters["task_ids"] = json.dumps(list(quote_task_ids))
        sql = _select_sql(f"{_ROW_COLUMNS}, r.quote", conditions)
        return [_relation(row) for row in self._list(sql, parameters, _QUOTE_PAGE)]

    def latest_trash_ids(self, clerk_user_id: str, keys: Sequence[RelationKey], *, locked: LockedRelations) -> list[str]:
        try:
            return relation_trash.latest_trash_ids(locked.transaction, clerk_user_id, keys, id_type="uuid")
        except Exception as exc:
            raise _failure("Knowledge relation trash lookup failed", exc) from exc

    def update(
        self,
        clerk_user_id: str,
        decide: Callable[[LockedRelations], tuple[RelationChange, T]],
        confirm: Callable[[Any, T], None] | None = None,
        *,
        trash_id: str | None = None,
    ) -> T:
        try:
            with self._database.transaction() as transaction:
                locked = lock_relations(transaction, clerk_user_id, trash_id)
                change, result = _call(decide, locked)
                apply_relation_change(transaction, change)
                if confirm is not None:
                    _call(confirm, transaction, result)
        except _CallbackFailed as failure:
            raise failure.original from None
        except Exception as exc:
            raise _failure("Knowledge relation update failed", exc) from exc
        return result
