"""Change records for knowledge point edits and merges, and undoing them.

Both persistence backends share these PostgreSQL statements. `id_type` is `"uuid"` for the
Data API migrations and `"text"` for the SQLAlchemy schema. Snapshots for a merge are built
inside the database so a large merge never travels through the Data API response limit.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping, Sequence
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal
from uuid import uuid4

from app.kernel.artifacts import OpContext
from app.kernel.retention import RETENTION_DAYS
from app.learning.mastery import compute_mastery
from app.learning.models import KnowledgeKind, stored_writer, writer_columns
from app.learning.relation_trash import IdType
from app.learning.relations import (
    DIRECTED_KINDS,
    RelationChange,
    RelationKey,
    RelationKind,
    RelationRow,
    RelationSource,
    RelationState,
    accepted_edges,
)
from app.learning.source_match import normalize_key
from app.learning.store import EVIDENCE_LIMIT, Unset
from app.learning.suggestion_store import Transaction
from app.persistence.plugin_documents import follow_merge, undo_merge
from app.shared.prerequisite_graph import PrerequisiteError, validate_prerequisites

_RETAINED = f"deleted_at > CURRENT_TIMESTAMP - INTERVAL '{RETENTION_DAYS} days'"
_OLD = f"deleted_at <= CURRENT_TIMESTAMP - INTERVAL '{RETENTION_DAYS} days'"
_WRITER_NAMES = ("writer_type", "writer_id", "run_id", "group_id")
_WRITER_PARAMS = "CAST(:writer_type AS text), CAST(:writer_id AS text), CAST(:run_id AS text), CAST(:group_id AS text)"
_WRITER_SET = ", ".join(f"{name} = CAST(:{name} AS text)" for name in _WRITER_NAMES)

_CONFLICT_MESSAGES = {
    "term_taken": "Another knowledge point now uses the original term. Rename it first.",
    "target_missing": "The point it was merged into no longer exists.",
    "merged_again": "These points were merged again later. Undo the later merge first.",
    "relation_cycle": "Undoing this would create a cycle of relations. Remove the newer relation first.",
}


class ChangeNotFoundError(LookupError):
    """No retained change record of this user has the id."""


class ChangeConflictError(ValueError):
    """Undoing would collide with later data; nothing was written."""

    def __init__(self, reason: Literal["term_taken", "target_missing", "merged_again", "relation_cycle"]) -> None:
        self.reason = reason
        super().__init__(_CONFLICT_MESSAGES[reason])


@dataclass(frozen=True)
class FieldChange:
    point_id: str
    before: dict[str, str | None]
    after: dict[str, str | None]


@dataclass(frozen=True)
class PointChange:
    id: str
    writer: OpContext | None
    created_at: datetime
    points: tuple[FieldChange, ...]
    kind: Literal["edit", "merge"] = "edit"
    name: str = ""


@dataclass(frozen=True)
class UndoableEdit:
    """One retained edit of a point whose changed fields still equal the point's current values."""

    id: str
    writer: OpContext | None
    created_at: datetime
    fields: FieldChange
    point_count: int


@dataclass(frozen=True)
class BulkUpdate:
    change_id: str | None
    updated: list[str]
    missing: list[str]


@dataclass(frozen=True)
class UndoResult:
    kind: Literal["edit", "merge"]
    change_id: str | None
    restored: list[str]
    changed: list[str]
    missing: list[str]


def _timestamp(value: datetime | str) -> datetime:
    stamp = value if isinstance(value, datetime) else datetime.fromisoformat(value)
    return stamp.replace(tzinfo=UTC) if stamp.tzinfo is None else stamp.astimezone(UTC)


def _writer_values(writer: OpContext | None) -> dict[str, Any]:
    return writer_columns(writer)


def _key_list(keys: Sequence[RelationKey]) -> list[dict[str, str]]:
    return [{"from_id": key.from_id, "to_id": key.to_id, "kind": key.kind.value} for key in keys]


# --- Records -------------------------------------------------------------------------------

_INSERT_CHANGE = """
INSERT INTO knowledge_changes (
    id, clerk_user_id, kind, name, payload, writer_type, writer_id, run_id, group_id
)
VALUES (
    CAST(:change_id AS text), CAST(:owner AS text), CAST(:kind AS text), CAST(:name AS text), CAST(:payload AS text),
    {writers}
)
""".strip()

_PURGE_OLD_EDITS = f"""
DELETE FROM knowledge_changes
WHERE clerk_user_id = CAST(:owner AS text) AND kind = 'edit' AND {_OLD}
""".strip()

_INSERT_MERGE = """
INSERT INTO knowledge_changes (
    id, clerk_user_id, kind, name, payload, writer_type, writer_id, run_id, group_id
)
SELECT CAST(:change_id AS text), CAST(:owner AS text), CAST('merge' AS text),
       s.term || ' → ' || t.term,
       CAST(jsonb_build_object(
           'source', to_jsonb(s),
           'target', jsonb_build_object(
               'id', CAST(t.id AS text),
               'aliases', t.aliases,
               'source_task_id', t.source_task_id,
               'explanation_key', CAST(t.explanation_key AS text),
               'mastery', t.mastery,
               'mastery_source', t.mastery_source,
               'reset_at', t.reset_at,
               'review_step', t.review_step,
               'next_review_at', t.next_review_at
           ),
           'relations', COALESCE((
               SELECT jsonb_agg(to_jsonb(r) ORDER BY r.from_id, r.to_id, r.kind)
               FROM knowledge_relations r
               WHERE r.from_id IN (CAST(:source_id AS {id_type}), CAST(:target_id AS {id_type}))
                  OR r.to_id IN (CAST(:source_id AS {id_type}), CAST(:target_id AS {id_type}))
           ), CAST('[]' AS jsonb)),
           'moved', CAST(:moved AS jsonb),
           'dropped', CAST(:dropped AS jsonb),
           'trashed_relations', COALESCE((
               SELECT jsonb_agg(to_jsonb(tr) ORDER BY tr.id)
               FROM knowledge_relation_trash tr
               WHERE tr.clerk_user_id = CAST(:owner AS text)
                 AND (tr.from_id = CAST(:source_id AS {id_type}) OR tr.to_id = CAST(:source_id AS {id_type}))
           ), CAST('[]' AS jsonb)),
           'answers', COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                   'id', CAST(a.id AS text), 'fingerprint', a.fingerprint, 'voided', a.voided_at IS NOT NULL
               ) ORDER BY a.id)
               FROM knowledge_answers a
               WHERE a.point_id = CAST(:source_id AS {id_type}) AND a.clerk_user_id = CAST(:owner AS text)
           ), CAST('[]' AS jsonb)),
           'reviews', COALESCE((
               SELECT jsonb_agg(CAST(rv.id AS text) ORDER BY rv.id)
               FROM knowledge_reviews rv
               WHERE rv.point_id = CAST(:source_id AS {id_type}) AND rv.clerk_user_id = CAST(:owner AS text)
           ), CAST('[]' AS jsonb)),
           'questions', COALESCE((
               SELECT jsonb_agg(CAST(q.id AS text) ORDER BY q.id)
               FROM quiz_questions q
               WHERE q.point_id = CAST(:source_id AS {id_type}) AND q.clerk_user_id = CAST(:owner AS text)
           ), CAST('[]' AS jsonb)),
           'scans', COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                   'task_id', n.task_id,
                   'seen', CAST(n.seen AS jsonb),
                   'meanings', CAST(n.meanings AS jsonb)
               ) ORDER BY n.task_id)
               FROM knowledge_note_scans n
               WHERE n.clerk_user_id = CAST(:owner AS text)
                 AND (strpos(n.seen, CAST(:source_quoted AS text)) > 0
                      OR strpos(n.meanings, CAST(:source_quoted AS text)) > 0)
           ), CAST('[]' AS jsonb))
       ) AS text),
       {writers}
FROM knowledge_points s, knowledge_points t
WHERE s.id = CAST(:source_id AS {id_type})
  AND t.id = CAST(:target_id AS {id_type})
  AND s.clerk_user_id = CAST(:owner AS text)
  AND t.clerk_user_id = CAST(:owner AS text)
""".strip()


def record_edit(
    tx: Transaction,
    user: str,
    points: Sequence[FieldChange],
    *,
    name: str,
    writer: OpContext | None = None,
) -> str:
    """Store one edit record for `points` and drop this user's expired edit records."""
    change_id = uuid4().hex
    payload = {"points": [{"id": item.point_id, "before": item.before, "after": item.after} for item in points]}
    tx.execute(_PURGE_OLD_EDITS, {"owner": user})
    tx.execute(
        _INSERT_CHANGE.format(writers=_WRITER_PARAMS),
        {
            "change_id": change_id,
            "owner": user,
            "kind": "edit",
            "name": name,
            "payload": json.dumps(payload, ensure_ascii=False),
            **_writer_values(writer),
        },
    )
    return change_id


def record_merge(
    tx: Transaction,
    user: str,
    target_id: str,
    source_id: str,
    change: RelationChange,
    *,
    writer: OpContext | None = None,
    id_type: IdType,
) -> str:
    """Snapshot the pre-merge state of both points and their data, before any merge write."""
    change_id = uuid4().hex
    moved = _key_list([new for _, new in change.move])
    dropped = _key_list(change.delete)
    rows = tx.execute(
        _INSERT_MERGE.format(id_type=id_type, writers=_WRITER_PARAMS),
        {
            "change_id": change_id,
            "owner": user,
            "target_id": target_id,
            "source_id": source_id,
            "moved": json.dumps(moved, ensure_ascii=False),
            "dropped": json.dumps(dropped, ensure_ascii=False),
            "source_quoted": json.dumps(source_id),
            **_writer_values(writer),
        },
    )
    if not rows:
        raise LookupError("The knowledge points to merge were not found")
    follow_merge(tx, user, source_id, target_id)
    return change_id


# --- Shared undo reads and conflict checks --------------------------------------------------

_LOCK_CHANGE = f"""
SELECT kind, name,
       CAST(CAST(payload AS jsonb)->'source'->>'id' AS text) AS source_id,
       CAST(CAST(payload AS jsonb)->'target'->>'id' AS text) AS target_id,
       CAST(CAST(payload AS jsonb)->'source'->>'term_key' AS text) AS source_term_key
FROM knowledge_changes
WHERE id = CAST(:change_id AS text)
  AND clerk_user_id = CAST(:owner AS text)
  AND {_RETAINED}
FOR UPDATE
""".strip()

_LOCK_LIVE_POINTS = """
SELECT CAST(id AS text) AS id
FROM knowledge_points
WHERE clerk_user_id = CAST(:owner AS text) AND deleted_at IS NULL
ORDER BY id
FOR UPDATE
""".strip()

_TARGET_EXISTS = """
SELECT 1 AS present FROM knowledge_points
WHERE clerk_user_id = CAST(:owner AS text) AND id = CAST(:target_id AS {id_type})
""".strip()

_TERM_TAKEN = """
SELECT 1 AS present FROM knowledge_points
WHERE clerk_user_id = CAST(:owner AS text)
  AND (term_key = CAST(:term_key AS text) OR id = CAST(:source_id AS {id_type}))
LIMIT 1
""".strip()

_MERGED_AGAIN = """
SELECT 1 AS present
FROM knowledge_changes c
JOIN knowledge_changes r
  ON r.id = CAST(:change_id AS text) AND r.clerk_user_id = CAST(:owner AS text)
WHERE c.clerk_user_id = CAST(:owner AS text)
  AND c.kind = 'merge'
  AND (c.deleted_at > r.deleted_at OR (c.deleted_at = r.deleted_at AND c.id <> r.id))
  AND (
      CAST(c.payload AS jsonb)->'source'->>'id' IN (CAST(:source_id AS text), CAST(:target_id AS text))
      OR CAST(c.payload AS jsonb)->'target'->>'id' IN (CAST(:source_id AS text), CAST(:target_id AS text))
  )
LIMIT 1
""".strip()

_DELETE_CHANGE = """
DELETE FROM knowledge_changes
WHERE id = CAST(:change_id AS text) AND clerk_user_id = CAST(:owner AS text)
""".strip()

# --- Edit undo ------------------------------------------------------------------------------

_EDIT_POINT_IDS = """
SELECT CAST(jsonb_agg(el.item->>'id') AS text) AS ids
FROM knowledge_changes c
CROSS JOIN LATERAL jsonb_array_elements(CAST(c.payload AS jsonb)->'points') AS el(item)
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
""".strip()

_LOCK_EDIT_POINTS = """
SELECT CAST(id AS text) AS id
FROM knowledge_points
WHERE clerk_user_id = CAST(:owner AS text) AND deleted_at IS NULL
  AND id IN (SELECT CAST(jsonb_array_elements_text(CAST(:ids AS jsonb)) AS {id_type}))
ORDER BY id
FOR UPDATE
""".strip()

_EDIT_BATCH = """
SELECT CAST(el.item AS text) AS change
FROM knowledge_changes c
CROSS JOIN LATERAL jsonb_array_elements(CAST(c.payload AS jsonb)->'points') WITH ORDINALITY AS el(item, ord)
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
  AND el.ord > CAST(:offset AS integer)
  AND el.ord <= CAST(:offset AS integer) + CAST(:limit AS integer)
ORDER BY el.ord
""".strip()

_EDIT_CURRENT = """
SELECT CAST(id AS text) AS id, term, term_key, kind, definition, definition_source, course_id
FROM knowledge_points
WHERE clerk_user_id = CAST(:owner AS text) AND deleted_at IS NULL
  AND id IN (SELECT CAST(jsonb_array_elements_text(CAST(:ids AS jsonb)) AS {id_type}))
""".strip()

_EDIT_TERM_CONFLICT = """
SELECT 1 AS present
FROM jsonb_to_recordset(CAST(:changes AS jsonb)) AS r(id text, term_key text)
JOIN knowledge_points p
  ON p.clerk_user_id = CAST(:owner AS text)
 AND p.term_key = r.term_key
 AND CAST(p.id AS text) <> r.id
WHERE r.term_key IS NOT NULL
LIMIT 1
""".strip()

_APPLY_EDIT_UNDO = f"""
UPDATE knowledge_points AS p
SET term = COALESCE(r.term, p.term),
    term_key = COALESCE(r.term_key, p.term_key),
    kind = COALESCE(r.kind, p.kind),
    definition = COALESCE(r.definition, p.definition),
    definition_source = COALESCE(r.definition_source, p.definition_source),
    course_id = CASE WHEN r.set_course THEN r.course_id ELSE p.course_id END,
    {_WRITER_SET},
    updated_at = CURRENT_TIMESTAMP
FROM jsonb_to_recordset(CAST(:changes AS jsonb)) AS r(
    id text, term text, term_key text, kind text, definition text, definition_source text,
    set_course boolean, course_id text
)
WHERE p.id = CAST(r.id AS {{id_type}})
  AND p.clerk_user_id = CAST(:owner AS text)
  AND p.deleted_at IS NULL
""".strip()

_EDIT_BATCH_SIZE = 32

# --- Merge undo -----------------------------------------------------------------------------

_RESTORE_SOURCE = """
INSERT INTO knowledge_points
SELECT (jsonb_populate_record(NULL::knowledge_points, CAST(payload AS jsonb)->'source')).*
FROM knowledge_changes
WHERE id = CAST(:change_id AS text) AND clerk_user_id = CAST(:owner AS text)
""".strip()

_TOUCH_SOURCE = """
UPDATE knowledge_points
SET updated_at = CURRENT_TIMESTAMP
WHERE id = CAST(:source_id AS {id_type}) AND clerk_user_id = CAST(:owner AS text)
""".strip()

_DELETE_MOVED_RELATIONS = """
DELETE FROM knowledge_relations AS r
USING knowledge_changes c
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
  AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(CAST(c.payload AS jsonb)->'moved') AS m(item)
      WHERE r.from_id = CAST(m.item->>'from_id' AS {id_type})
        AND r.to_id = CAST(m.item->>'to_id' AS {id_type})
        AND r.kind = m.item->>'kind'
  )
""".strip()

_INSERT_RELATIONS = """
INSERT INTO knowledge_relations (
    from_id, to_id, kind, state, source, confidence, quote, quote_task_id, created_at, updated_at
)
SELECT r.from_id, r.to_id, r.kind, r.state, r.source, r.confidence, r.quote, r.quote_task_id,
       r.created_at, r.updated_at
FROM knowledge_changes c
CROSS JOIN LATERAL jsonb_to_recordset(CAST(c.payload AS jsonb)->'relations') AS r(
    from_id {id_type}, to_id {id_type}, kind text, state text, source text, confidence integer,
    quote text, quote_task_id text, created_at timestamptz, updated_at timestamptz
)
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
  AND (
      r.from_id = CAST(:source_id AS {id_type}) OR r.to_id = CAST(:source_id AS {id_type})
      OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(CAST(c.payload AS jsonb)->'moved') AS m(item)
          WHERE CAST(m.item->>'from_id' AS {id_type}) = r.from_id
            AND CAST(m.item->>'to_id' AS {id_type}) = r.to_id
            AND m.item->>'kind' = r.kind
      )
      OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(CAST(c.payload AS jsonb)->'dropped') AS d(item)
          WHERE CAST(d.item->>'from_id' AS {id_type}) = r.from_id
            AND CAST(d.item->>'to_id' AS {id_type}) = r.to_id
            AND d.item->>'kind' = r.kind
      )
  )
  AND EXISTS (
      SELECT 1 FROM knowledge_points f
      WHERE f.id = r.from_id AND f.clerk_user_id = CAST(:owner AS text)
  )
  AND EXISTS (
      SELECT 1 FROM knowledge_points t
      WHERE t.id = r.to_id AND t.clerk_user_id = CAST(:owner AS text)
  )
ON CONFLICT (from_id, to_id, kind) DO NOTHING
""".strip()

_ACCEPTED_DIRECTED = """
SELECT CAST(r.from_id AS text) AS from_id, CAST(r.to_id AS text) AS to_id, r.kind
FROM knowledge_relations r
JOIN knowledge_points f ON f.id = r.from_id
JOIN knowledge_points t ON t.id = r.to_id
WHERE f.clerk_user_id = CAST(:owner AS text)
  AND t.clerk_user_id = CAST(:owner AS text)
  AND r.state = 'accepted'
  AND r.kind IN ('prerequisite', 'contains')
""".strip()

_RESTORE_TARGET_TRASH = """
INSERT INTO knowledge_relation_trash (
    id, clerk_user_id, from_id, to_id, kind, source, confidence, quote, quote_task_id, name, deleted_at
)
SELECT tr.id, tr.clerk_user_id, tr.from_id, tr.to_id, tr.kind, tr.source, tr.confidence,
       tr.quote, tr.quote_task_id, tr.name, tr.deleted_at
FROM knowledge_changes c
CROSS JOIN LATERAL jsonb_to_recordset(CAST(c.payload AS jsonb)->'trashed_relations') AS tr(
    id text, clerk_user_id text, from_id {id_type}, to_id {id_type}, kind text, source text,
    confidence integer, quote text, quote_task_id text, name text, deleted_at timestamptz
)
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
  AND (
      (tr.from_id = CAST(:source_id AS {id_type}) AND tr.to_id = CAST(:target_id AS {id_type}))
      OR (tr.from_id = CAST(:target_id AS {id_type}) AND tr.to_id = CAST(:source_id AS {id_type}))
  )
ON CONFLICT (id) DO NOTHING
""".strip()

_UPDATE_TARGET_TRASH = """
UPDATE knowledge_relation_trash AS cur
SET from_id = CAST(tr.from_id AS {id_type}),
    to_id = CAST(tr.to_id AS {id_type}),
    name = tr.name
FROM knowledge_changes c
CROSS JOIN LATERAL jsonb_to_recordset(CAST(c.payload AS jsonb)->'trashed_relations') AS tr(
    id text, from_id text, to_id text, name text
)
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
  AND cur.id = tr.id
  AND cur.clerk_user_id = CAST(:owner AS text)
  AND NOT (
      (CAST(tr.from_id AS {id_type}) = CAST(:source_id AS {id_type})
       AND CAST(tr.to_id AS {id_type}) = CAST(:target_id AS {id_type}))
      OR (CAST(tr.from_id AS {id_type}) = CAST(:target_id AS {id_type})
          AND CAST(tr.to_id AS {id_type}) = CAST(:source_id AS {id_type}))
  )
""".strip()

_RESTORE_ANSWERS = """
UPDATE knowledge_answers AS a
SET point_id = CAST(:source_id AS {id_type}),
    fingerprint = el.item->>'fingerprint'
FROM knowledge_changes c
CROSS JOIN LATERAL jsonb_array_elements(CAST(c.payload AS jsonb)->'answers') AS el(item)
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
  AND a.id = CAST(el.item->>'id' AS {id_type})
  AND a.point_id = CAST(:target_id AS {id_type})
  AND a.clerk_user_id = CAST(:owner AS text)
""".strip()

_RESTORE_REVIEWS = """
UPDATE knowledge_reviews AS rv
SET point_id = CAST(:source_id AS {id_type})
FROM knowledge_changes c
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
  AND rv.clerk_user_id = CAST(:owner AS text)
  AND rv.point_id = CAST(:target_id AS {id_type})
  AND rv.id IN (SELECT jsonb_array_elements_text(CAST(c.payload AS jsonb)->'reviews'))
""".strip()

_RESTORE_QUESTIONS = """
UPDATE quiz_questions AS q
SET point_id = CAST(:source_id AS {id_type})
FROM knowledge_changes c
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
  AND q.clerk_user_id = CAST(:owner AS text)
  AND q.point_id = CAST(:target_id AS {id_type})
  AND CAST(q.id AS text) IN (SELECT jsonb_array_elements_text(CAST(c.payload AS jsonb)->'questions'))
""".strip()

_TARGET_FIELDS = """
SELECT t.aliases,
       CAST(t.source_task_id AS text) AS source_task_id,
       CAST(t.explanation_key AS text) AS explanation_key,
       CAST(CAST(c.payload AS jsonb)->'target'->>'aliases' AS text) AS before_aliases,
       CAST(CAST(c.payload AS jsonb)->'target'->>'source_task_id' AS text) AS before_source_task_id,
       CAST(CAST(c.payload AS jsonb)->'target'->>'explanation_key' AS text) AS before_explanation_key,
       CAST(CAST(c.payload AS jsonb)->'source'->>'term' AS text) AS source_term,
       CAST(CAST(c.payload AS jsonb)->'source'->>'aliases' AS text) AS source_aliases,
       CAST(CAST(c.payload AS jsonb)->'source'->>'source_task_id' AS text) AS source_source_task_id,
       CAST(CAST(c.payload AS jsonb)->'source'->>'explanation_key' AS text) AS source_explanation_key
FROM knowledge_changes c
JOIN knowledge_points t
  ON t.id = CAST(:target_id AS {id_type}) AND t.clerk_user_id = CAST(:owner AS text)
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
""".strip()

_UPDATE_TARGET_FIELDS = """
UPDATE knowledge_points
SET aliases = CASE WHEN CAST(:set_aliases AS boolean) THEN CAST(:aliases AS text) ELSE aliases END,
    source_task_id = CASE WHEN CAST(:set_source_task AS boolean)
                          THEN CAST(:source_task_id AS text) ELSE source_task_id END,
    explanation_key = CASE WHEN CAST(:set_explanation AS boolean)
                           THEN CAST(:explanation_key AS {id_type}) ELSE explanation_key END,
    updated_at = CASE WHEN CAST(:set_aliases AS boolean) OR CAST(:set_source_task AS boolean)
                            OR CAST(:set_explanation AS boolean)
                      THEN CURRENT_TIMESTAMP ELSE updated_at END
WHERE id = CAST(:target_id AS {id_type}) AND clerk_user_id = CAST(:owner AS text)
""".strip()

_SCAN_COUNT = """
SELECT jsonb_array_length(CAST(payload AS jsonb)->'scans') AS count
FROM knowledge_changes
WHERE id = CAST(:change_id AS text) AND clerk_user_id = CAST(:owner AS text)
""".strip()

_SCAN_AT = """
SELECT CAST(sc.item->>'task_id' AS text) AS task_id,
       CAST(sc.item->'seen' AS text) AS seen,
       CAST(sc.item->'meanings' AS text) AS meanings,
       cur.seen AS current_seen,
       cur.meanings AS current_meanings
FROM knowledge_changes c
CROSS JOIN LATERAL (
    SELECT CAST(c.payload AS jsonb)->'scans'->CAST(:index AS integer) AS item
) AS sc
LEFT JOIN knowledge_note_scans cur
  ON cur.clerk_user_id = CAST(:owner AS text) AND cur.task_id = sc.item->>'task_id'
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
""".strip()

_UPDATE_SCAN = """
UPDATE knowledge_note_scans
SET seen = CAST(:seen AS text),
    meanings = CAST(:meanings AS text),
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_user_id = CAST(:owner AS text) AND task_id = CAST(:task_id AS text)
""".strip()

_TARGET_STATE = """
SELECT CAST(CAST(c.payload AS jsonb)->'target'->>'mastery' AS integer) AS before_mastery,
       CAST(CAST(c.payload AS jsonb)->'target'->>'mastery_source' AS text) AS before_mastery_source,
       t.mastery AS current_mastery,
       CAST(t.mastery_source AS text) AS current_mastery_source,
       CASE WHEN (
           CAST(CAST(c.payload AS jsonb)->'target'->>'mastery' AS integer) IS DISTINCT FROM t.mastery
           OR CAST(CAST(c.payload AS jsonb)->'target'->>'mastery_source' AS text)
              IS DISTINCT FROM CAST(t.mastery_source AS text)
           OR CAST(CAST(c.payload AS jsonb)->'target'->>'reset_at' AS timestamptz)
              IS DISTINCT FROM CAST(t.reset_at AS timestamptz)
           OR CAST(CAST(c.payload AS jsonb)->'target'->>'review_step' AS integer) IS DISTINCT FROM t.review_step
           OR CAST(CAST(c.payload AS jsonb)->'target'->>'next_review_at' AS timestamptz)
              IS DISTINCT FROM CAST(t.next_review_at AS timestamptz)
       ) THEN true ELSE false END AS differs
FROM knowledge_changes c
JOIN knowledge_points t
  ON t.id = CAST(:target_id AS {id_type}) AND t.clerk_user_id = CAST(:owner AS text)
WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
""".strip()

_COUNTED_ANSWERS = """
SELECT answered_at, correct
FROM (
    SELECT a.answered_at, a.correct, a.id
    FROM knowledge_answers a
    JOIN knowledge_points p ON p.id = a.point_id
    WHERE a.point_id = CAST(:point_id AS {id_type})
      AND a.clerk_user_id = CAST(:owner AS text)
      AND p.clerk_user_id = CAST(:owner AS text)
      AND a.voided_at IS NULL
      AND (p.reset_at IS NULL OR a.answered_at > p.reset_at)
    ORDER BY a.answered_at DESC, a.id DESC
    LIMIT :limit
) recent
ORDER BY answered_at
""".strip()

_SET_MASTERY = """
UPDATE knowledge_points
SET mastery = CAST(:mastery AS integer), updated_at = CURRENT_TIMESTAMP
WHERE id = CAST(:point_id AS {id_type}) AND clerk_user_id = CAST(:owner AS text)
""".strip()

_SOURCE_VOID_CHANGED = """
SELECT CASE WHEN EXISTS (
    SELECT 1
    FROM knowledge_changes c
    CROSS JOIN LATERAL jsonb_array_elements(CAST(c.payload AS jsonb)->'answers') AS el(item)
    JOIN knowledge_answers a
      ON a.id = CAST(el.item->>'id' AS {id_type})
     AND a.clerk_user_id = CAST(:owner AS text)
     AND a.point_id = CAST(:source_id AS {id_type})
    WHERE c.id = CAST(:change_id AS text) AND c.clerk_user_id = CAST(:owner AS text)
      AND (a.voided_at IS NOT NULL) <> CAST(el.item->>'voided' AS boolean)
) THEN true ELSE false END AS changed
""".strip()

_SOURCE_MASTERY_SOURCE = """
SELECT CAST(mastery_source AS text) AS mastery_source
FROM knowledge_points
WHERE id = CAST(:source_id AS {id_type}) AND clerk_user_id = CAST(:owner AS text)
""".strip()


_UNDOABLE_EDITS = f"""
SELECT c.id, c.deleted_at, c.writer_type, c.writer_id, c.run_id, c.group_id,
       CAST(el.item AS text) AS change,
       jsonb_array_length(CAST(c.payload AS jsonb)->'points') AS point_count
FROM knowledge_changes c
JOIN knowledge_points p
  ON p.clerk_user_id = CAST(:owner AS text)
 AND p.id = CAST(:point_id AS {{id_type}})
 AND p.deleted_at IS NULL
CROSS JOIN LATERAL jsonb_array_elements(CAST(c.payload AS jsonb)->'points') AS el(item)
WHERE c.clerk_user_id = CAST(:owner AS text)
  AND c.kind = 'edit'
  AND c.{_RETAINED}
  AND el.item->>'id' = CAST(:point_id AS text)
  AND jsonb_build_object(
      'term', p.term,
      'term_key', p.term_key,
      'kind', CAST(p.kind AS text),
      'definition', p.definition,
      'definition_source', CAST(p.definition_source AS text),
      'course_id', CAST(p.course_id AS text)
  ) @> (el.item->'after')
ORDER BY c.deleted_at DESC, c.id DESC
LIMIT CAST(:limit AS bigint)
""".strip()

_GET_CHANGE = f"""
SELECT id, CAST(kind AS text) AS kind, name, CAST(payload AS text) AS payload, deleted_at,
       writer_type, writer_id, run_id, group_id
FROM knowledge_changes
WHERE id = CAST(:change_id AS text)
  AND clerk_user_id = CAST(:owner AS text)
  AND {_RETAINED}
""".strip()

_MERGE_SOURCE = """
SELECT CAST(CAST(payload AS jsonb)->'source'->>'id' AS text) AS source_id,
       CAST(CAST(payload AS jsonb)->'source'->>'explanation_key' AS text) AS explanation_key,
       CAST(CAST(payload AS jsonb)->'target'->>'id' AS text) AS target_id
FROM knowledge_changes
WHERE id = CAST(:change_id AS text) AND clerk_user_id = CAST(:owner AS text) AND kind = 'merge'
""".strip()

_UPSERT_POINTS = f"""
UPDATE knowledge_points AS p
SET kind = COALESCE(r.kind, p.kind),
    course_id = CASE WHEN r.set_course THEN r.course_id ELSE p.course_id END,
    {_WRITER_SET},
    updated_at = CURRENT_TIMESTAMP
FROM jsonb_to_recordset(CAST(:changes AS jsonb)) AS r(
    id text, kind text, set_course boolean, course_id text
)
WHERE p.id = CAST(r.id AS {{id_type}})
  AND p.clerk_user_id = CAST(:owner AS text)
  AND p.deleted_at IS NULL
""".strip()

_LOCK_UPDATE_POINTS = """
SELECT CAST(id AS text) AS id, kind, course_id
FROM knowledge_points
WHERE clerk_user_id = CAST(:owner AS text) AND deleted_at IS NULL
  AND id IN (SELECT CAST(jsonb_array_elements_text(CAST(:ids AS jsonb)) AS {id_type}))
ORDER BY id
FOR UPDATE
""".strip()


@dataclass(frozen=True)
class _Evidence:
    answered_at: datetime
    correct: bool


def _restore_ids(before: Any, current: Any, source_id: str, target_id: str) -> tuple[Any, bool]:
    """Undo `repoint_meanings`: where the snapshot holds the source id and the scan the target id."""
    if isinstance(before, dict) and isinstance(current, dict):
        result: dict[str, Any] = {}
        changed = False
        for key, value in current.items():
            if key in before:
                result[key], child = _restore_ids(before[key], value, source_id, target_id)
                changed = changed or child
            else:
                result[key] = value
        return result, changed
    if isinstance(before, list) and isinstance(current, list):
        result_list: list[Any] = []
        changed = False
        for index, value in enumerate(current):
            if index < len(before):
                restored, child = _restore_ids(before[index], value, source_id, target_id)
                result_list.append(restored)
                changed = changed or child
            else:
                result_list.append(value)
        return result_list, changed
    if before == source_id and current == target_id:
        return source_id, True
    return current, False


class PointChangeStore:
    def __init__(
        self,
        transaction: Callable[[], AbstractContextManager[Transaction]],
        id_type: IdType,
    ) -> None:
        self._transaction = transaction
        self._id_type = id_type

    def update_points(
        self,
        user: str,
        point_ids: Sequence[str],
        *,
        kind: KnowledgeKind | None,
        course_id: str | None | Unset,
        writer: OpContext | None = None,
    ) -> BulkUpdate:
        ids = list(dict.fromkeys(point_ids))
        if not ids:
            return BulkUpdate(None, [], [])
        with self._transaction() as tx:
            rows = tx.query(
                _LOCK_UPDATE_POINTS.format(id_type=self._id_type),
                {"owner": user, "ids": json.dumps(ids)},
            )
            live = {row["id"]: row for row in rows}
            missing = [point_id for point_id in ids if point_id not in live]
            changes: list[FieldChange] = []
            for point_id in ids:
                row = live.get(point_id)
                if row is None:
                    continue
                before: dict[str, str | None] = {}
                after: dict[str, str | None] = {}
                if kind is not None and row["kind"] != kind.value:
                    before["kind"], after["kind"] = row["kind"], kind.value
                if not isinstance(course_id, Unset) and row["course_id"] != course_id:
                    before["course_id"], after["course_id"] = row["course_id"], course_id
                if after:
                    changes.append(FieldChange(point_id, before, after))
            if not changes:
                return BulkUpdate(None, [], missing)
            records = [
                {
                    "id": item.point_id,
                    "kind": item.after.get("kind"),
                    "set_course": "course_id" in item.after,
                    "course_id": item.after.get("course_id"),
                }
                for item in changes
            ]
            tx.execute(
                _UPSERT_POINTS.format(id_type=self._id_type),
                {"owner": user, "changes": json.dumps(records, ensure_ascii=False), **_writer_values(writer)},
            )
            change_id = record_edit(tx, user, changes, name="", writer=writer)
            return BulkUpdate(change_id, [item.point_id for item in changes], missing)

    def undoable_edits(self, user: str, point_id: str, limit: int = 5) -> list[UndoableEdit]:
        """Retained edits of this point that undo would still restore, newest first."""
        with self._transaction() as tx:
            rows = tx.query(
                _UNDOABLE_EDITS.format(id_type=self._id_type),
                {"owner": user, "point_id": point_id, "limit": limit},
            )
        edits: list[UndoableEdit] = []
        for row in rows:
            item = json.loads(row["change"])
            writer = stored_writer(row["writer_type"], row["writer_id"], row["run_id"], row["group_id"])
            edits.append(
                UndoableEdit(
                    id=row["id"],
                    writer=writer,
                    created_at=_timestamp(row["deleted_at"]),
                    fields=FieldChange(item["id"], dict(item["before"]), dict(item["after"])),
                    point_count=int(row["point_count"]),
                )
            )
        return edits

    def get(self, user: str, change_id: str) -> PointChange | None:
        """One retained edit or merge record of the user; None when missing, foreign, undone or expired."""
        with self._transaction() as tx:
            rows = tx.query(_GET_CHANGE, {"owner": user, "change_id": change_id})
        if not rows:
            return None
        row = rows[0]
        kind: Literal["edit", "merge"] = "edit" if row["kind"] == "edit" else "merge"
        points: tuple[FieldChange, ...] = ()
        if kind == "edit":
            payload = json.loads(row["payload"])
            points = tuple(
                FieldChange(item["id"], dict(item["before"]), dict(item["after"])) for item in payload["points"]
            )
        writer = stored_writer(row["writer_type"], row["writer_id"], row["run_id"], row["group_id"])
        return PointChange(
            row["id"],
            writer,
            _timestamp(row["deleted_at"]),
            points,
            kind=kind,
            name=row["name"],
        )

    def merge_source(self, user: str, change_id: str) -> tuple[str, str, str] | None:
        """The source point, its explanation key and the target point of a merge record, ignoring retention."""
        with self._transaction() as tx:
            rows = tx.query(_MERGE_SOURCE, {"owner": user, "change_id": change_id})
        if not rows:
            return None
        row = rows[0]
        return str(row["source_id"]), str(row["explanation_key"]), str(row["target_id"])

    def undo(self, user: str, change_id: str, *, writer: OpContext | None = None) -> UndoResult:
        with self._transaction() as tx:
            rows = tx.query(_LOCK_CHANGE, {"owner": user, "change_id": change_id})
            if not rows:
                raise ChangeNotFoundError(change_id)
            record = rows[0]
            if record["kind"] == "edit":
                return self._undo_edit(tx, user, change_id, record, writer)
            if record["kind"] == "merge":
                return self._undo_merge(tx, user, change_id, record)
            raise ChangeNotFoundError(change_id)

    def _undo_edit(
        self,
        tx: Transaction,
        user: str,
        change_id: str,
        record: Mapping[str, Any],
        writer: OpContext | None,
    ) -> UndoResult:
        ids_row = tx.query(_EDIT_POINT_IDS, {"owner": user, "change_id": change_id})
        ids = json.loads(ids_row[0]["ids"]) if ids_row and ids_row[0]["ids"] is not None else []
        if ids:
            tx.query(
                _LOCK_EDIT_POINTS.format(id_type=self._id_type),
                {"owner": user, "ids": json.dumps(ids)},
            )
        restored: list[str] = []
        changed: list[str] = []
        missing: list[str] = []
        reverse: list[FieldChange] = []
        offset = 0
        while True:
            batch = tx.query(
                _EDIT_BATCH.format(id_type=self._id_type),
                {"owner": user, "change_id": change_id, "offset": offset, "limit": _EDIT_BATCH_SIZE},
            )
            if not batch:
                break
            items = [json.loads(row["change"]) for row in batch]
            batch_ids = [item["id"] for item in items]
            current_rows = tx.query(
                _EDIT_CURRENT.format(id_type=self._id_type),
                {"owner": user, "ids": json.dumps(batch_ids)},
            )
            current = {row["id"]: row for row in current_rows}
            restore_records: list[dict[str, Any]] = []
            for item in items:
                point_id = item["id"]
                row = current.get(point_id)
                if row is None:
                    missing.append(point_id)
                    continue
                before, after = item["before"], item["after"]
                if all(row.get(key) == after[key] for key in after):
                    restored.append(point_id)
                    reverse.append(FieldChange(point_id, dict(after), dict(before)))
                    restore_records.append(
                        {
                            "id": point_id,
                            "term": before.get("term"),
                            "term_key": before.get("term_key"),
                            "kind": before.get("kind"),
                            "definition": before.get("definition"),
                            "definition_source": before.get("definition_source"),
                            "set_course": "course_id" in before,
                            "course_id": before.get("course_id"),
                        }
                    )
                else:
                    changed.append(point_id)
            if restore_records:
                held = tx.query(
                    _EDIT_TERM_CONFLICT,
                    {"owner": user, "changes": json.dumps(restore_records, ensure_ascii=False)},
                )
                if held:
                    raise ChangeConflictError("term_taken")
                tx.execute(
                    _APPLY_EDIT_UNDO.format(id_type=self._id_type),
                    {
                        "owner": user,
                        "changes": json.dumps(restore_records, ensure_ascii=False),
                        **_writer_values(writer),
                    },
                )
            offset += len(items)
            if len(items) < _EDIT_BATCH_SIZE:
                break
        tx.execute(_DELETE_CHANGE, {"owner": user, "change_id": change_id})
        reverse_id = (
            record_edit(tx, user, reverse, name=record["name"] or "", writer=writer) if reverse else None
        )
        return UndoResult("edit", reverse_id, restored, changed, missing)

    def _undo_merge(
        self,
        tx: Transaction,
        user: str,
        change_id: str,
        record: Mapping[str, Any],
    ) -> UndoResult:
        source_id = record["source_id"]
        target_id = record["target_id"]
        if source_id is None or target_id is None:
            raise ChangeNotFoundError(change_id)
        params = {"owner": user, "change_id": change_id, "source_id": source_id, "target_id": target_id}
        tx.query(_LOCK_LIVE_POINTS, {"owner": user})
        id_type = self._id_type
        if not tx.query(_TARGET_EXISTS.format(id_type=id_type), params):
            raise ChangeConflictError("target_missing")
        held = tx.query(
            _TERM_TAKEN.format(id_type=id_type),
            {**params, "term_key": record["source_term_key"]},
        )
        if held:
            raise ChangeConflictError("term_taken")
        if tx.query(_MERGED_AGAIN, params):
            raise ChangeConflictError("merged_again")

        tx.execute(_RESTORE_SOURCE, params)
        tx.execute(_TOUCH_SOURCE.format(id_type=id_type), params)
        tx.execute(_DELETE_MOVED_RELATIONS.format(id_type=id_type), params)
        tx.execute(_INSERT_RELATIONS.format(id_type=id_type), params)
        self._check_relations(tx, user, source_id, target_id)
        tx.execute(_RESTORE_TARGET_TRASH.format(id_type=id_type), params)
        tx.execute(_UPDATE_TARGET_TRASH.format(id_type=id_type), params)
        tx.execute(_RESTORE_ANSWERS.format(id_type=id_type), params)
        tx.execute(_RESTORE_REVIEWS.format(id_type=id_type), params)
        tx.execute(_RESTORE_QUESTIONS.format(id_type=id_type), params)
        self._restore_target_fields(tx, user, change_id, source_id, target_id)
        self._restore_scans(tx, user, change_id, source_id, target_id)
        self._restore_mastery(tx, user, change_id, source_id, target_id)
        undo_merge(tx, user, source_id, target_id)
        tx.execute(_DELETE_CHANGE, {"owner": user, "change_id": change_id})
        return UndoResult("merge", None, [source_id, target_id], [], [])

    def _check_relations(self, tx: Transaction, user: str, source_id: str, target_id: str) -> None:
        rows = tx.query(_ACCEPTED_DIRECTED, {"owner": user})
        relations = [
            RelationRow(
                RelationKey.of(RelationKind(row["kind"]), str(row["from_id"]), str(row["to_id"])),
                RelationState.ACCEPTED,
                RelationSource.MANUAL,
            )
            for row in rows
        ]
        known = {source_id, target_id} | {
            end for relation in relations for end in (relation.key.from_id, relation.key.to_id)
        }
        for kind in DIRECTED_KINDS:
            edges = accepted_edges(relations, kind)
            for node in (source_id, target_id):
                try:
                    validate_prerequisites(
                        node, edges.get(node, []), known_ids=known, existing=edges, subject="knowledge point"
                    )
                except PrerequisiteError as error:
                    raise ChangeConflictError("relation_cycle") from error

    def _restore_target_fields(
        self, tx: Transaction, user: str, change_id: str, source_id: str, target_id: str
    ) -> None:
        id_type = self._id_type
        rows = tx.query(
            _TARGET_FIELDS.format(id_type=id_type),
            {"owner": user, "change_id": change_id, "target_id": target_id},
        )
        if not rows:
            return
        row = rows[0]
        current_aliases = json.loads(row["aliases"])
        before_aliases = json.loads(row["before_aliases"])
        before_keys = {normalize_key(alias) for alias in before_aliases}
        source_names = [row["source_term"], *json.loads(row["source_aliases"])]
        added_keys = {normalize_key(name) for name in source_names} - before_keys
        aliases = [alias for alias in current_aliases if normalize_key(alias) not in added_keys]
        set_aliases = aliases != current_aliases
        set_source_task = (
            row["before_source_task_id"] is None
            and row["source_task_id"] == row["source_source_task_id"]
            and row["source_task_id"] is not None
        )
        set_explanation = (
            row["explanation_key"] == row["source_explanation_key"]
            and row["explanation_key"] != row["before_explanation_key"]
        )
        if not (set_aliases or set_source_task or set_explanation):
            return
        tx.execute(
            _UPDATE_TARGET_FIELDS.format(id_type=id_type),
            {
                "owner": user,
                "target_id": target_id,
                "set_aliases": set_aliases,
                "aliases": json.dumps(aliases, ensure_ascii=False),
                "set_source_task": set_source_task,
                "source_task_id": None,
                "set_explanation": set_explanation,
                "explanation_key": row["before_explanation_key"],
            },
        )

    def _restore_scans(
        self, tx: Transaction, user: str, change_id: str, source_id: str, target_id: str
    ) -> None:
        rows = tx.query(_SCAN_COUNT, {"owner": user, "change_id": change_id})
        count = int(rows[0]["count"]) if rows and rows[0]["count"] is not None else 0
        for index in range(count):
            snapshot = tx.query(_SCAN_AT, {"owner": user, "change_id": change_id, "index": index})
            if not snapshot:
                continue
            row = snapshot[0]
            if row["current_seen"] is None:
                continue
            before_seen = json.loads(row["seen"])
            before_meanings = json.loads(row["meanings"])
            current_seen = json.loads(row["current_seen"])
            current_meanings = json.loads(row["current_meanings"])
            seen, seen_changed = _restore_ids(before_seen, current_seen, source_id, target_id)
            meanings, meanings_changed = _restore_ids(
                before_meanings, current_meanings, source_id, target_id
            )
            if not (seen_changed or meanings_changed):
                continue
            tx.execute(
                _UPDATE_SCAN,
                {
                    "owner": user,
                    "task_id": row["task_id"],
                    "seen": json.dumps(seen, ensure_ascii=False),
                    "meanings": json.dumps(meanings, ensure_ascii=False),
                },
            )

    def _mastery(self, tx: Transaction, user: str, point_id: str) -> int:
        rows = tx.query(
            _COUNTED_ANSWERS.format(id_type=self._id_type),
            {"owner": user, "point_id": point_id, "limit": EVIDENCE_LIMIT},
        )
        evidence = [
            _Evidence(_timestamp(row["answered_at"]), bool(row["correct"]))
            for row in rows
        ]
        return compute_mastery(evidence)

    def _restore_mastery(
        self, tx: Transaction, user: str, change_id: str, source_id: str, target_id: str
    ) -> None:
        id_type = self._id_type
        params = {"owner": user, "change_id": change_id, "source_id": source_id, "target_id": target_id}
        rows = tx.query(_TARGET_STATE.format(id_type=id_type), params)
        if rows:
            row = rows[0]
            if row["differs"] and row["current_mastery_source"] == "computed":
                mastery = self._mastery(tx, user, target_id)
                if mastery != row["current_mastery"]:
                    tx.execute(
                        _SET_MASTERY.format(id_type=id_type),
                        {"owner": user, "point_id": target_id, "mastery": mastery},
                    )
        voided = tx.query(_SOURCE_VOID_CHANGED.format(id_type=id_type), params)
        source = tx.query(_SOURCE_MASTERY_SOURCE.format(id_type=id_type), params)
        if voided and voided[0]["changed"] and source and source[0]["mastery_source"] == "computed":
            mastery = self._mastery(tx, user, source_id)
            tx.execute(
                _SET_MASTERY.format(id_type=id_type),
                {"owner": user, "point_id": source_id, "mastery": mastery},
            )
