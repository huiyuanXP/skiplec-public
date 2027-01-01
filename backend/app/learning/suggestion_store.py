"""PostgreSQL storage for note scans, suggestions and shared encyclopedia lookups."""

from __future__ import annotations

import json
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import AbstractContextManager
from dataclasses import asdict
from datetime import UTC, datetime
from typing import Any, Literal

from app.learning.models import KnowledgeKind
from app.learning.point_names import merge_aliases
from app.learning.suggestions import (
    DefinitionSource,
    EntryLink,
    MatchSuggestion,
    NoteScan,
    PassageMeanings,
    Suggestion,
    SuggestionState,
    note_meanings,
)
from app.persistence.data_api import DataApiResponseTooLargeError, DataApiTransaction
from app.persistence.locking import named_lock
from app.persistence.sql_transaction import SqlTransaction

Transaction = SqlTransaction | DataApiTransaction

_OWNER = "clerk_user_id = CAST(:owner AS text)"
_BY_ID = f"{_OWNER} AND id = CAST(:id AS text)"
_BY_NOTE = f"{_OWNER} AND task_id = CAST(:task AS text)"

# A definition and eight aliases can each carry multi-byte text. Page on the immutable creation key.
_LIST = f"""
SELECT {{columns}} FROM knowledge_suggestions
WHERE {_OWNER}
  AND (CAST(:state AS text) IS NULL OR state = CAST(:state AS text))
  AND (CAST(:created AS timestamptz) IS NULL OR (created_at, id) > (CAST(:created AS timestamptz), CAST(:id AS text)))
ORDER BY created_at, id LIMIT :page_size
"""

_INSERT = """
INSERT INTO knowledge_suggestions (
    id, clerk_user_id, term, term_key, kind, definition, aliases, source_url,
    definition_source, source_task_id, state, created_at, updated_at
)
SELECT id, CAST(:owner AS text), term, term_key, kind, definition, aliases, source_url,
       definition_source, source_task_id, state, created_at, updated_at
FROM jsonb_to_recordset(CAST(:items AS jsonb)) AS s(
    id text, term text, term_key text, kind text, definition text, aliases text,
    source_url text, definition_source text, source_task_id text, state text,
    created_at timestamptz, updated_at timestamptz
)
ORDER BY term_key
ON CONFLICT (clerk_user_id, term_key) DO NOTHING
"""

_SETTLE = """
INSERT INTO knowledge_note_scans (clerk_user_id, task_id, seen, meanings)
VALUES (CAST(:owner AS text), CAST(:task AS text), :seen, :meanings)
ON CONFLICT (clerk_user_id, task_id) DO UPDATE SET
    seen = EXCLUDED.seen,
    meanings = EXCLUDED.meanings,
    pending = NULL,
    updated_at = CURRENT_TIMESTAMP
"""

_LINK = f"""
UPDATE knowledge_suggestions AS s
SET source_url = entry.source_url,
    definition = COALESCE(entry.definition, s.definition),
    definition_source = CASE WHEN entry.definition IS NULL THEN 'note' ELSE 'wikipedia' END,
    updated_at = CURRENT_TIMESTAMP
FROM jsonb_to_recordset(CAST(:links AS jsonb)) AS entry(suggestion_id text, source_url text, definition text)
WHERE {_OWNER} AND s.id = entry.suggestion_id AND s.state = 'suggested' AND s.definition_source = 'note'
"""


def _timestamp(value: datetime | str) -> datetime:
    stamp = value if isinstance(value, datetime) else datetime.fromisoformat(value)
    return stamp.replace(tzinfo=UTC) if stamp.tzinfo is None else stamp.astimezone(UTC)


def _suggestion(row: dict[str, Any]) -> Suggestion:
    return Suggestion(
        **{
            **row,
            "kind": KnowledgeKind(row["kind"]),
            "state": SuggestionState(row["state"]),
            "definition_source": DefinitionSource(row["definition_source"]),
            "aliases": tuple(json.loads(row["aliases"])),
            "created_at": _timestamp(row["created_at"]),
            "updated_at": _timestamp(row["updated_at"]),
        }
    )


def _add_aliases(
    tx: Transaction,
    user: str,
    table: Literal["knowledge_points", "knowledge_suggestions"],
    additions: Mapping[str, Sequence[str]],
) -> None:
    # Point ids are UUIDs on Aurora and strings locally. Lock in the order used by point merges.
    live = "deleted_at IS NULL" if table == "knowledge_points" else "state = 'suggested'"
    ids = sorted(additions)
    for start in range(0, len(ids), 64):
        rows = tx.query(
            f"""
            SELECT CAST(id AS text) AS id, term, aliases FROM {table}
            WHERE {_OWNER} AND {live}
              AND CAST(id AS text) IN (SELECT jsonb_array_elements_text(CAST(:ids AS jsonb)))
            ORDER BY id FOR UPDATE
            """,
            {"owner": user, "ids": json.dumps(ids[start : start + 64])},
        )
        changes = {}
        for row in rows:
            existing = tuple(json.loads(row["aliases"]))
            merged = merge_aliases(row["term"], existing, additions[row["id"]])
            if merged != existing:
                changes[row["id"]] = merged
        if changes:
            tx.execute(
                f"""
                UPDATE {table} SET aliases = a.value
                FROM jsonb_each_text(CAST(:changes AS jsonb)) AS a
                WHERE {_OWNER} AND CAST(id AS text) = a.key
                """,
                {"owner": user, "changes": json.dumps(changes, ensure_ascii=False)},
            )


def suggestion_lock(user: str) -> AbstractContextManager[None]:
    """Scans and decisions take this lock before writing a user's suggestions and note scans."""
    return named_lock(f"knowledge-suggestions:{user}")


def _accepted_targets(tx: Transaction, user: str, ids: set[str]) -> dict[str, str]:
    """A scan may finish after a manual point took over a suggestion's names."""
    if not ids:
        return {}
    rows = tx.query(
        """
        SELECT DISTINCT ON (s.id) s.id, CAST(p.id AS text) AS point_id
        FROM knowledge_suggestions s
        JOIN knowledge_points p ON p.clerk_user_id = s.clerk_user_id
            AND (CAST(p.id AS text) = s.id OR p.term_key = s.term_key)
        WHERE s.clerk_user_id = CAST(:owner AS text) AND s.state = 'accepted'
          AND s.id IN (SELECT jsonb_array_elements_text(CAST(:ids AS jsonb)))
        ORDER BY s.id, (CAST(p.id AS text) = s.id) DESC
        """,
        {"owner": user, "ids": json.dumps(sorted(ids))},
    )
    return {row["id"]: row["point_id"] for row in rows}


def _repoint_passage(passage: PassageMeanings, targets: Mapping[str, str]) -> PassageMeanings:
    mapped: PassageMeanings = {}
    if "text" in passage:
        mapped["text"] = {key: targets.get(target, target) for key, target in passage["text"].items()}
    if "headings" in passage:
        mapped["headings"] = {key: targets.get(target, target) for key, target in passage["headings"].items()}
    return mapped


def repoint_meanings(tx: Transaction, user: str, old_id: str, new_id: str) -> None:
    old = json.dumps(old_id)
    tx.execute(
        f"""
        UPDATE knowledge_note_scans
        SET seen = replace(seen, :old, :new),
            meanings = replace(meanings, :old, :new),
            updated_at = CURRENT_TIMESTAMP
        WHERE {_OWNER} AND (strpos(seen, :old) > 0 OR strpos(meanings, :old) > 0)
        """,
        {"owner": user, "old": old, "new": json.dumps(new_id)},
    )


class SuggestionStore:
    def __init__(self, transaction: Callable[[], AbstractContextManager[Transaction]]) -> None:
        self._transaction = transaction

    def _list_rows(
        self, user: str, state: SuggestionState | None, columns: str, page_size: int
    ) -> Iterator[dict[str, Any]]:
        sql = _LIST.format(columns=columns)
        cursor: dict[str, Any] | None = None
        with self._transaction() as tx:
            while True:
                try:
                    rows = tx.query(
                        sql,
                        {
                            "owner": user,
                            "state": state.value if state is not None else None,
                            "created": _timestamp(cursor["created_at"]).isoformat() if cursor else None,
                            "id": cursor["id"] if cursor else None,
                            "page_size": page_size,
                        },
                    )
                except DataApiResponseTooLargeError:
                    if page_size == 1:
                        raise
                    page_size //= 2
                    continue
                yield from rows
                if len(rows) < page_size:
                    return
                cursor = rows[-1]

    def list_suggestions(self, user: str, *, state: SuggestionState | None = None) -> list[Suggestion]:
        return [_suggestion(row) for row in self._list_rows(user, state, "*", 32)]

    def enabled(self, user: str, task_id: str) -> bool:
        """Whether a note takes suggestions; a note nobody decided about does."""
        with self._transaction() as tx:
            rows = tx.query(
                f"SELECT enabled FROM knowledge_note_scans WHERE {_BY_NOTE}", {"owner": user, "task": task_id}
            )
        return not rows or rows[0]["enabled"]

    def list_match_suggestions(self, user: str, task_id: str | None) -> list[MatchSuggestion]:
        """Names to look for in a note's text; a note that opted out shows none, whichever note found them."""
        if task_id and not self.enabled(user, task_id):
            return []
        columns = "id, term, term_key, aliases, created_at"
        return [
            MatchSuggestion(row["id"], row["term"], row["term_key"], tuple(json.loads(row["aliases"])))
            for row in self._list_rows(user, SuggestionState.SUGGESTED, columns, 256)
        ]

    def get_waiting(self, user: str, ids: Collection[str]) -> dict[str, Suggestion]:
        if not ids:
            return {}
        keys = sorted(set(ids))
        result: dict[str, Suggestion] = {}
        start = 0
        size = 64
        with self._transaction() as tx:
            while start < len(keys):
                batch = keys[start : start + size]
                try:
                    rows = tx.query(
                        f"""
                        SELECT * FROM knowledge_suggestions
                        WHERE {_OWNER} AND state = 'suggested'
                          AND id IN (SELECT jsonb_array_elements_text(CAST(:ids AS jsonb)))
                        """,
                        {"owner": user, "ids": json.dumps(batch)},
                    )
                except DataApiResponseTooLargeError:
                    if len(batch) == 1:
                        raise
                    size = len(batch) // 2
                    continue
                result.update((row["id"], _suggestion(row)) for row in rows)
                start += len(batch)
        return result

    def for_term(self, user: str, term_key: str) -> Suggestion | None:
        with self._transaction() as tx:
            rows = tx.query(
                f"SELECT * FROM knowledge_suggestions WHERE {_OWNER} AND term_key = CAST(:term_key AS text)",
                {"owner": user, "term_key": term_key},
            )
            return _suggestion(rows[0]) if rows else None

    def get(self, user: str, id: str) -> Suggestion | None:
        with self._transaction() as tx:
            rows = tx.query(f"SELECT * FROM knowledge_suggestions WHERE {_BY_ID}", {"owner": user, "id": id})
            return _suggestion(rows[0]) if rows else None

    def repoint(self, user: str, old_id: str, new_id: str) -> None:
        with self._transaction() as tx:
            repoint_meanings(tx, user, old_id, new_id)

    def set_state(
        self,
        user: str,
        id: str,
        state: SuggestionState,
        *,
        allowed: Collection[SuggestionState],
        point_id: str | None = None,
    ) -> Suggestion | None:
        params = {"owner": user, "id": id}
        with self._transaction() as tx:
            rows = tx.query(f"SELECT * FROM knowledge_suggestions WHERE {_BY_ID} FOR UPDATE", params)
            if not rows:
                return None
            current = _suggestion(rows[0])
            if current.state == state:
                return current
            if current.state not in allowed:
                return None
            if state == SuggestionState.ACCEPTED and point_id and point_id != id:
                # A manual submission has its own id. Move the links atomically with acceptance.
                repoint_meanings(tx, user, id, point_id)
            rows = tx.query(
                f"UPDATE knowledge_suggestions SET state = :state, updated_at = CURRENT_TIMESTAMP "
                f"WHERE {_BY_ID} RETURNING *",
                {**params, "state": state.value},
            )
            return _suggestion(rows[0])

    def scan(self, user: str, task_id: str) -> NoteScan | None:
        with self._transaction() as tx:
            rows = tx.query(
                f"SELECT seen, meanings, pending, enabled FROM knowledge_note_scans WHERE {_BY_NOTE}",
                {"owner": user, "task": task_id},
            )
        if not rows:
            return None
        row = rows[0]
        return NoteScan(
            seen=json.loads(row["seen"]),
            meanings=json.loads(row["meanings"]),
            pending=json.loads(row["pending"]) if row["pending"] is not None else None,
            enabled=row["enabled"],
        )

    def set_enabled(self, user: str, task_id: str, enabled: bool) -> None:
        with self._transaction() as tx:
            tx.execute(
                """
                INSERT INTO knowledge_note_scans (clerk_user_id, task_id, enabled, pending)
                VALUES (CAST(:owner AS text), CAST(:task AS text), :enabled, :pending)
                ON CONFLICT (clerk_user_id, task_id) DO UPDATE SET
                    enabled = EXCLUDED.enabled,
                    pending = COALESCE(knowledge_note_scans.pending, EXCLUDED.pending),
                    updated_at = CURRENT_TIMESTAMP
                """,
                {"owner": user, "task": task_id, "enabled": enabled, "pending": "{}" if enabled else None},
            )

    def meanings(self, user: str) -> dict[str, dict[str, str]]:
        with self._transaction() as tx:
            rows = tx.query(
                f"SELECT task_id, meanings FROM knowledge_note_scans WHERE {_OWNER} AND meanings <> '{{}}'",
                {"owner": user},
            )
        return {row["task_id"]: json.loads(row["meanings"]) for row in rows}

    def save_pending(self, user: str, task_id: str, pending: Mapping[str, Any]) -> None:
        with self._transaction() as tx:
            tx.execute(
                """
                INSERT INTO knowledge_note_scans (clerk_user_id, task_id, pending)
                VALUES (CAST(:owner AS text), CAST(:task AS text), :pending)
                ON CONFLICT (clerk_user_id, task_id) DO UPDATE SET
                    pending = EXCLUDED.pending, updated_at = CURRENT_TIMESTAMP
                """,
                {"owner": user, "task": task_id, "pending": json.dumps(dict(pending), ensure_ascii=False)},
            )

    def refresh_meanings(self, user: str, task_id: str, order: Sequence[str]) -> None:
        with suggestion_lock(user), self._transaction() as tx:
            rows = tx.query(
                f"SELECT seen, meanings FROM knowledge_note_scans WHERE {_BY_NOTE} FOR UPDATE",
                {"owner": user, "task": task_id},
            )
            if not rows:
                return
            seen = json.loads(rows[0]["seen"])
            previous = json.loads(rows[0]["meanings"])
            meanings = note_meanings(seen, order)
            if meanings == previous:
                return
            tx.execute(
                f"""
                UPDATE knowledge_note_scans
                SET meanings = :meanings, updated_at = CURRENT_TIMESTAMP
                WHERE {_BY_NOTE}
                """,
                {"owner": user, "task": task_id, "meanings": json.dumps(meanings, ensure_ascii=False)},
            )

    def settle(
        self,
        user: str,
        task_id: str,
        *,
        seen: Mapping[str, PassageMeanings],
        order: Sequence[str],
        suggestions: Sequence[Suggestion],
        point_aliases: Mapping[str, Sequence[str]],
        suggestion_aliases: Mapping[str, Sequence[str]],
    ) -> None:
        if any(item.clerk_user_id != user for item in suggestions):
            raise ValueError("A scan can only add suggestions for its owner")
        with suggestion_lock(user), self._transaction() as tx:
            rows = tx.query(
                f"SELECT seen, meanings FROM knowledge_note_scans WHERE {_BY_NOTE} FOR UPDATE",
                {"owner": user, "task": task_id},
            )
            stored_seen = json.loads(rows[0]["seen"]) if rows else {}
            new_seen = dict(seen)
            referenced = set(suggestion_aliases)
            for passage in new_seen.values():
                for records in (passage.get("text", {}), passage.get("headings", {})):
                    referenced.update(records.values())
            targets = _accepted_targets(tx, user, referenced)
            if targets:
                new_seen = {
                    digest: _repoint_passage(passage, targets)
                    for digest, passage in new_seen.items()
                }
                additions = dict(point_aliases)
                for suggestion_id, aliases in suggestion_aliases.items():
                    if suggestion_id in targets:
                        point_id = targets[suggestion_id]
                        additions[point_id] = (*additions.get(point_id, ()), *aliases)
                point_aliases = additions
            merged_seen = {**new_seen, **stored_seen}
            meanings = note_meanings(merged_seen, order)
            tx.execute(
                _SETTLE,
                {
                    "owner": user,
                    "task": task_id,
                    "seen": json.dumps(merged_seen, ensure_ascii=False),
                    "meanings": json.dumps(meanings, ensure_ascii=False),
                },
            )
            for start in range(0, len(suggestions), 64):
                items = [asdict(item) for item in suggestions[start : start + 64]]
                tx.execute(
                    _INSERT, {"owner": user, "items": json.dumps(items, ensure_ascii=False, default=datetime.isoformat)}
                )
            _add_aliases(tx, user, "knowledge_points", point_aliases)
            _add_aliases(tx, user, "knowledge_suggestions", suggestion_aliases)

    def link_entries(self, user: str, links: Sequence[EntryLink]) -> None:
        if links:
            with self._transaction() as tx:
                tx.execute(
                    _LINK, {"owner": user, "links": json.dumps([asdict(link) for link in links], ensure_ascii=False)}
                )

    def delete_scan(self, user: str, task_id: str) -> None:
        with self._transaction() as tx:
            tx.execute(f"DELETE FROM knowledge_note_scans WHERE {_BY_NOTE}", {"owner": user, "task": task_id})

    def lookups(
        self, title_keys: Collection[str], language: str, *, fresh_after: datetime
    ) -> dict[str, dict[str, Any]]:
        if not title_keys:
            return {}
        with self._transaction() as tx:
            rows = tx.query(
                """
                SELECT title_key, payload FROM term_lookups
                WHERE language = CAST(:language AS text) AND fetched_at >= CAST(:fresh_after AS timestamptz)
                  AND title_key IN (SELECT jsonb_array_elements_text(CAST(:keys AS jsonb)))
                """,
                {"language": language, "fresh_after": fresh_after.isoformat(), "keys": json.dumps(list(title_keys))},
            )
        return {row["title_key"]: json.loads(row["payload"]) for row in rows}

    def save_lookups(self, language: str, payloads: Mapping[str, dict[str, Any]]) -> None:
        if payloads:
            with self._transaction() as tx:
                tx.execute(
                    """
                    INSERT INTO term_lookups (title_key, language, payload)
                    SELECT key, CAST(:language AS text), value FROM jsonb_each_text(CAST(:payloads AS jsonb))
                    ON CONFLICT (title_key, language) DO UPDATE SET
                        payload = EXCLUDED.payload, fetched_at = CURRENT_TIMESTAMP
                    """,
                    {"language": language, "payloads": json.dumps(dict(payloads), ensure_ascii=False)},
                )
