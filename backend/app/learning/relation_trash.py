"""The trash of deleted relations (`knowledge_relation_trash`): moving rows in, out and along with a merge.

One set of PostgreSQL statements serves both persistence backends, which differ in the type of a
point id: pass `uuid` or `text`. Listing, expiry and permanent deletion belong to `app.notes.trash`.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any, Literal

from app.kernel.retention import RETENTION_DAYS
from app.learning.relations import Relation, RelationKey, RelationKind, RelationSource, RelationState

IdType = Literal["uuid", "text"]

# How Trash lists a relation, from the points `f` and `t` it connects.
_NAME = "f.term || CASE {kind} WHEN 'contains' THEN ' ⊃ ' WHEN 'similar' THEN ' ↔ ' ELSE ' → ' END || t.term"

_MOVE_IN_SQL = f"""
WITH removed AS (
    DELETE FROM knowledge_relations AS r
    USING jsonb_to_recordset(CAST(:changes AS jsonb)) AS c(trash_id text, from_id text, to_id text, kind text)
    WHERE r.from_id = CAST(c.from_id AS {{id_type}})
      AND r.to_id = CAST(c.to_id AS {{id_type}})
      AND r.kind = c.kind
    RETURNING c.trash_id, r.from_id, r.to_id, r.kind, r.source, r.confidence, r.quote, r.quote_task_id
)
INSERT INTO knowledge_relation_trash
    (id, clerk_user_id, from_id, to_id, kind, source, confidence, quote, quote_task_id, name, deleted_at)
SELECT removed.trash_id, f.clerk_user_id, removed.from_id, removed.to_id, removed.kind, removed.source,
    removed.confidence, removed.quote, removed.quote_task_id,
    {_NAME.format(kind="removed.kind")},
    CURRENT_TIMESTAMP
FROM removed
JOIN knowledge_points f ON f.id = removed.from_id
JOIN knowledge_points t ON t.id = removed.to_id
""".strip()

_RETAINED = f"r.clerk_user_id = :clerk_user_id AND r.deleted_at > CURRENT_TIMESTAMP - INTERVAL '{RETENTION_DAYS} days'"

_LATEST_IDS_SQL = f"""
SELECT DISTINCT ON (k.pos) r.id
FROM jsonb_to_recordset(CAST(:keys AS jsonb)) AS k(pos int, from_id {{id_type}}, to_id {{id_type}}, kind text)
JOIN knowledge_relation_trash r USING (from_id, to_id, kind)
WHERE {_RETAINED}
ORDER BY k.pos, r.deleted_at DESC, r.id
""".strip()

_LOCK_SQL = f"""
SELECT CAST(from_id AS text) AS from_id, CAST(to_id AS text) AS to_id, kind, source, confidence, quote, quote_task_id
FROM knowledge_relation_trash r
WHERE r.id = CAST(:trash_id AS text)
  AND {_RETAINED}
FOR UPDATE
""".strip()

_MOVE_OUT_SQL = "DELETE FROM knowledge_relation_trash WHERE id = CAST(:trash_id AS text)"

# An edge between the merged points has nothing left to connect.
_REATTACH_SQL = (
    """
DELETE FROM knowledge_relation_trash
WHERE from_id IN (CAST(:target AS {id_type}), CAST(:source AS {id_type}))
  AND to_id IN (CAST(:target AS {id_type}), CAST(:source AS {id_type}))
""".strip(),
    f"""
UPDATE knowledge_relation_trash AS r SET from_id = f.id, to_id = t.id, name = {_NAME.format(kind="r.kind")}
FROM knowledge_points f, knowledge_points t
WHERE CAST(:source AS {{id_type}}) IN (r.from_id, r.to_id)
  AND f.id = CASE r.from_id WHEN CAST(:source AS {{id_type}}) THEN CAST(:target AS {{id_type}}) ELSE r.from_id END
  AND t.id = CASE r.to_id WHEN CAST(:source AS {{id_type}}) THEN CAST(:target AS {{id_type}}) ELSE r.to_id END
""".strip(),
)


def move_to_trash(transaction: Any, items: Sequence[tuple[str, RelationKey]], *, id_type: IdType) -> None:
    changes = [
        {"trash_id": trash_id, "from_id": key.from_id, "to_id": key.to_id, "kind": key.kind.value}
        for trash_id, key in items
    ]
    if changes:
        transaction.execute(_MOVE_IN_SQL.format(id_type=id_type), {"changes": json.dumps(changes)})


def latest_trash_ids(
    transaction: Any, clerk_user_id: str, keys: Sequence[RelationKey], *, id_type: IdType
) -> list[str]:
    """Return undo ids in the same order as the removal, even if some keys have older deletions."""
    if not keys:
        return []
    records = [
        {"pos": pos, "from_id": key.from_id, "to_id": key.to_id, "kind": key.kind.value}
        for pos, key in enumerate(keys)
    ]
    rows = transaction.query(
        _LATEST_IDS_SQL.format(id_type=id_type), {"keys": json.dumps(records), "clerk_user_id": clerk_user_id}
    )
    return [row["id"] for row in rows]


def lock_trashed(transaction: Any, clerk_user_id: str, trash_id: str) -> Relation | None:
    """The user's deleted relation as it was accepted; None once it is restored, purged or expired."""
    rows = transaction.query(_LOCK_SQL, {"trash_id": trash_id, "clerk_user_id": clerk_user_id})
    if not rows:
        return None
    row = rows[0]
    return Relation(
        # A merge can turn the two ends of `similar` round while they wait here.
        RelationKey.of(RelationKind(row["kind"]), str(row["from_id"]), str(row["to_id"])),
        RelationState.ACCEPTED,
        RelationSource(row["source"]),
        None if row["confidence"] is None else int(row["confidence"]),
        row["quote_task_id"],
        row["quote"],
    )


def remove_from_trash(transaction: Any, trash_ids: Sequence[str]) -> None:
    for trash_id in trash_ids:
        transaction.execute(_MOVE_OUT_SQL, {"trash_id": trash_id})


def reattach_trash(transaction: Any, target_id: str, source_id: str, *, id_type: IdType) -> None:
    """Deleted relations of a merged point follow it to the target and are listed by its term."""
    for sql in _REATTACH_SQL:
        transaction.execute(sql.format(id_type=id_type), {"target": target_id, "source": source_id})
