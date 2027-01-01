"""Soft-delete persistence for every trashable kind.

One SQL implementation serves both `PERSISTENCE_BACKEND` values: it runs on the SQLAlchemy engine
or through the RDS Data API transaction, the same way the search projection does. Timestamps come
from the database clock (`CURRENT_TIMESTAMP`), so age and expiry are computed in SQL and never
cross the Data API as datetime parameters.

Folders, courses, chat conversations and knowledge points are rows, so their trash state is a
`deleted_at` column. A note is the task folder named by its task id in object storage and need not
have a task row of its own (the welcome note's id is shared by every user), so its trash state is a
row in `note_trash` keyed by (user, task id). Cheat sheets, Vibe Study explanations, paper
translations and note source materials are files in the user's namespace; their trash state is a
row in `artifact_trash` keyed by (user, kind, item id), created on trash and deleted on restore or
purge. A Vibe Study explanation keeps each deletion as `<task id>.<12 hex>` pointing at its own
`vibe_study/deleted_explanations/<deletion id>.json` snapshot, so a new explanation never replaces
a deleted one.

Study branch markers use the same retention window and listing. Their lifecycle also changes
the tree version, so their mutations run through `vibe_study.branches`. A deleted relation between
knowledge points waits whole in `knowledge_relation_trash`; deleting and restoring one runs through
`learning.relation_service`, which checks it against the current relations. A merge record is a
`knowledge_changes` row with `kind = 'merge'` whose `deleted_at` is its write time; restoring it
undoes the merge through `learning.point_changes`, and purging it removes the change row.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

from app.core.config import settings
from app.core.db import engine
from app.kernel import plugin_events
from app.kernel.retention import RETENTION_DAYS
from app.kernel.trash_registry import (
    TrashKindSpec,
    require_trash_kind,
    trash_kind_names,
)
from app.notes.trash_kinds import register_builtin_trash_kinds
from app.persistence import task_jobs
from app.persistence.locking import active_transaction
from app.persistence.plugin_documents import release_links
from app.persistence.sql_transaction import SqlTransaction
from app.persistence.task_jobs import ACTIVE_STATUS_VALUES

register_builtin_trash_kinds()
SETTLE_HOURS = 24
_WITHIN_RETENTION = f"deleted_at > CURRENT_TIMESTAMP - INTERVAL '{RETENTION_DAYS} days'"
_EXPIRED = f"deleted_at <= CURRENT_TIMESTAMP - INTERVAL '{RETENTION_DAYS} days'"
# A claimed row sits past the retention window, so a restore can no longer win against its purge.
# Production executors run at most 3 hours and a cancelled task stops at its next stage boundary;
# once a claim has settled for SETTLE_HOURS, no writer remains for the note.
_CLAIM_CUTOFF = f"CURRENT_TIMESTAMP - INTERVAL '{RETENTION_DAYS + 1} days'"
_CLAIMED = f"deleted_at <= {_CLAIM_CUTOFF}"
_SETTLED = f"deleted_at <= {_CLAIM_CUTOFF} - INTERVAL '{SETTLE_HOURS} hours'"
_ACTIVE_LITERALS = ", ".join(f"'{status}'" for status in ACTIVE_STATUS_VALUES)
_AGE_SECONDS = "CAST(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - deleted_at)) AS bigint)"

Kind = str
ItemTable = TrashKindSpec


def __getattr__(name: str) -> tuple[Kind, ...]:
    if name == "KINDS":
        return trash_kind_names()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _item_table(kind: Kind) -> TrashKindSpec:
    return require_trash_kind(kind)


def registered_kinds() -> tuple[Kind, ...]:
    return trash_kind_names()


@dataclass(frozen=True)
class TrashSnapshot:
    """Ids currently in the trash (including expired items that are not purged yet)."""

    note_ids: frozenset[str]
    folder_ids: frozenset[str]
    course_ids: frozenset[str]
    paper_ids: frozenset[str] = frozenset()

    @property
    def empty(self) -> bool:
        return not (self.note_ids or self.folder_ids or self.course_ids)

    def visible_task_ids(self, task_ids: Iterable[str]) -> set[str]:
        return {task_id for task_id in task_ids if task_id not in self.note_ids}


@dataclass(frozen=True)
class TrashedItem:
    kind: Kind
    id: str
    name: str | None
    age_seconds: int


@dataclass(frozen=True)
class PurgeTarget:
    clerk_user_id: str
    kind: Kind
    id: str


@contextmanager
def _transaction(*, independent: bool = False) -> Iterator[Any]:
    active = None if independent else active_transaction()
    if active is not None:
        if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
            yield active
        else:
            yield SqlTransaction(active)
        return
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        with task_jobs._database().transaction() as transaction:
            yield transaction
    else:
        with engine.begin() as connection:
            yield SqlTransaction(connection)


_TRASH_NOTE_SQL = """
INSERT INTO note_trash (clerk_user_id, task_id, deleted_at)
VALUES (:clerk_user_id, :id, CURRENT_TIMESTAMP)
ON CONFLICT (clerk_user_id, task_id) DO NOTHING
""".strip()

# Deleting a generating note keeps cancelling its unfinished tasks; finished rows keep their
# status so a restored note is exactly what was deleted.
_CANCEL_ACTIVE_SQL = f"""
UPDATE task_jobs
SET status = 'cancelled',
    updated_at = CURRENT_TIMESTAMP
WHERE short_id = :id
  AND clerk_user_id = :clerk_user_id
  AND status IN ({_ACTIVE_LITERALS})
""".strip()

_TRASHED_NOTE_IDS_SQL = """
SELECT task_id FROM note_trash
WHERE clerk_user_id = :clerk_user_id
  AND task_id IN (SELECT jsonb_array_elements_text(CAST(:ids AS jsonb)))
""".strip()

_TRASH_NOTES_SQL = """
INSERT INTO note_trash (clerk_user_id, task_id, deleted_at)
SELECT :clerk_user_id, ids.id, CURRENT_TIMESTAMP
FROM jsonb_array_elements_text(CAST(:ids AS jsonb)) AS ids(id)
ON CONFLICT (clerk_user_id, task_id) DO NOTHING
RETURNING task_id
""".strip()

_CANCEL_ACTIVE_NOTES_SQL = f"""
UPDATE task_jobs
SET status = 'cancelled',
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_user_id = :clerk_user_id
  AND short_id IN (SELECT jsonb_array_elements_text(CAST(:new_ids AS jsonb)))
  AND status IN ({_ACTIVE_LITERALS})
""".strip()

_RESTORE_NOTES_SQL = f"""
DELETE FROM note_trash
WHERE clerk_user_id = :clerk_user_id
  AND task_id IN (SELECT jsonb_array_elements_text(CAST(:ids AS jsonb)))
  AND {_WITHIN_RETENTION}
RETURNING task_id
""".strip()

_RESTORE_NOTE_SQL = f"""
DELETE FROM note_trash
WHERE clerk_user_id = :clerk_user_id
  AND task_id = :id
  AND {_WITHIN_RETENTION}
RETURNING task_id
""".strip()

# Moves the entry past the retention window so a restore can no longer win against the purge.
# LEAST keeps the first claim time, so claiming again never postpones settling.
_CLAIM_NOTE_SQL = f"""
UPDATE note_trash
SET deleted_at = LEAST(deleted_at, {_CLAIM_CUTOFF})
WHERE clerk_user_id = :clerk_user_id
  AND task_id = :id
RETURNING task_id
""".strip()

# Claims a note for an immediate cleanup even when it has no trash row yet.
_BEGIN_PURGE_SQL = f"""
INSERT INTO note_trash (clerk_user_id, task_id, deleted_at)
VALUES (:clerk_user_id, :id, {_CLAIM_CUTOFF})
ON CONFLICT (clerk_user_id, task_id) DO UPDATE
SET deleted_at = LEAST(note_trash.deleted_at, {_CLAIM_CUTOFF})
RETURNING task_id
""".strip()

_FORGET_NOTE_SQL = f"""
DELETE FROM note_trash
WHERE clerk_user_id = :clerk_user_id
  AND task_id = :id
  AND {_SETTLED}
RETURNING task_id
""".strip()

_IS_NOTE_TRASHED_SQL = """
SELECT 1 AS found FROM note_trash
WHERE clerk_user_id = :clerk_user_id AND task_id = :id
""".strip()

_SNAPSHOT_SQL = """
SELECT 'note' AS kind, task_id AS item_id FROM note_trash
WHERE clerk_user_id = :clerk_user_id
UNION ALL
SELECT 'folder', CAST(id AS text) FROM note_folders
WHERE clerk_user_id = :clerk_user_id AND deleted_at IS NOT NULL
UNION ALL
SELECT 'course', CAST(id AS text) FROM courses
WHERE clerk_user_id = :clerk_user_id AND deleted_at IS NOT NULL
UNION ALL
SELECT 'paper', item_id FROM artifact_trash
WHERE clerk_user_id = :clerk_user_id AND kind = 'paper' AND deleted_at IS NOT NULL
""".strip()

_TRASHED_IDS_OWNER_SQL = {
    "sqlalchemy": """
SELECT CAST(t.{id_column} AS text) AS item_id
FROM {table} t
JOIN auth_users u ON u.clerk_user_id = t.clerk_user_id
WHERE u.username = :username{kind_filter} AND t.deleted_at IS NOT NULL
""".strip(),
    "data_api": """
SELECT CAST(t.{id_column} AS text) AS item_id
FROM {table} t
JOIN users u ON u.clerk_subject = t.clerk_user_id AND u.clerk_issuer = :issuer
WHERE u.storage_owner_key = :username{kind_filter} AND t.deleted_at IS NOT NULL
""".strip(),
}


def _container_sql(kind: Kind, statement: str) -> str:
    """Trash statements for the kinds stored as rows with a `deleted_at` column or as marker rows."""
    if kind == "study_branch" and statement != "trashed":
        raise ValueError("Study branch changes require the tree lock")
    if kind == "knowledge_relation" and statement in ("trash", "restore"):
        raise ValueError("Relations are deleted and restored through the relation service")
    if kind == "knowledge_merge" and statement in ("trash", "restore"):
        raise ValueError("Merge records are restored through the knowledge change service")
    spec = _item_table(kind)
    table = spec.table
    kind_filter = f" AND kind = '{spec.kind_value}'" if spec.kind_value else ""
    stamp = "" if spec.keeps_updated_at else ", updated_at = CURRENT_TIMESTAMP"
    if spec.marker:
        item = f"CAST({spec.id_column} AS text)"
        if statement == "trash":
            return f"""
            INSERT INTO {table} (clerk_user_id, kind, item_id, name, deleted_at)
            VALUES (:clerk_user_id, '{spec.kind_value}', :id, CAST(:name AS text), CURRENT_TIMESTAMP)
            ON CONFLICT (clerk_user_id, kind, item_id) DO NOTHING
            RETURNING {item} AS item_id"""
        if statement == "restore":
            return f"""
            DELETE FROM {table}
            WHERE {item} = CAST(:id AS text) AND clerk_user_id = :clerk_user_id{kind_filter}
              AND {_WITHIN_RETENTION}
            RETURNING {item} AS item_id"""
        return {
            "trashed": f"""
            SELECT {item} AS item_id FROM {table}
            WHERE {item} = CAST(:id AS text) AND clerk_user_id = :clerk_user_id{kind_filter}
              AND deleted_at IS NOT NULL""",
            "claim": f"""
            UPDATE {table} SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '{RETENTION_DAYS + 1} days'
            WHERE {item} = CAST(:id AS text) AND clerk_user_id = :clerk_user_id{kind_filter}
              AND deleted_at IS NOT NULL
            RETURNING {item} AS item_id""",
            "delete": f"""
            DELETE FROM {table}
            WHERE {item} = CAST(:id AS text) AND clerk_user_id = :clerk_user_id{kind_filter}
              AND deleted_at IS NOT NULL
            RETURNING {item} AS item_id""",
        }[statement]
    item_id = f"CAST({spec.id_column} AS text)"
    # A restored endpoint keeps its enabled flag and never becomes the default again.
    inactive = ", is_active = FALSE" if kind == "endpoint" else ""
    return {
        "trash": f"""
            UPDATE {table} SET deleted_at = CURRENT_TIMESTAMP{stamp}{inactive}
            WHERE {item_id} = CAST(:id AS text) AND clerk_user_id = :clerk_user_id
              AND deleted_at IS NULL{kind_filter}
            RETURNING {item_id} AS item_id""",
        "restore": f"""
            UPDATE {table} SET deleted_at = NULL{stamp}{inactive}
            WHERE {item_id} = CAST(:id AS text) AND clerk_user_id = :clerk_user_id{kind_filter}
              AND {_WITHIN_RETENTION}
            RETURNING {item_id} AS item_id""",
        "trashed": f"""
            SELECT {item_id} AS item_id FROM {table}
            WHERE {item_id} = CAST(:id AS text) AND clerk_user_id = :clerk_user_id{kind_filter}
              AND deleted_at IS NOT NULL""",
        "claim": f"""
            UPDATE {table} SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '{RETENTION_DAYS + 1} days'
            WHERE {item_id} = CAST(:id AS text) AND clerk_user_id = :clerk_user_id{kind_filter}
              AND deleted_at IS NOT NULL
            RETURNING {item_id} AS item_id""",
        "delete": f"""
            DELETE FROM {table}
            WHERE {item_id} = CAST(:id AS text) AND clerk_user_id = :clerk_user_id{kind_filter}
              AND deleted_at IS NOT NULL
            RETURNING {item_id} AS item_id""",
    }[statement]


class TrashStore:
    def snapshot(self, clerk_user_id: str) -> TrashSnapshot:
        with _transaction() as transaction:
            rows = transaction.query(_SNAPSHOT_SQL, {"clerk_user_id": clerk_user_id})
        by_kind: dict[str, set[str]] = {"note": set(), "folder": set(), "course": set(), "paper": set()}
        for row in rows:
            by_kind[str(row["kind"])].add(str(row["item_id"]))
        return TrashSnapshot(
            frozenset(by_kind["note"]),
            frozenset(by_kind["folder"]),
            frozenset(by_kind["course"]),
            frozenset(by_kind["paper"]),
        )

    def is_note_trashed(self, clerk_user_id: str, task_id: str) -> bool:
        with _transaction() as transaction:
            return bool(transaction.query(_IS_NOTE_TRASHED_SQL, {"id": task_id, "clerk_user_id": clerk_user_id}))

    def trash(self, clerk_user_id: str, kind: Kind, item_id: str, *, name: str | None = None) -> bool:
        """Move one item to the trash. False when it is missing, not the user's, or already trashed."""
        parameters: dict[str, Any] = {"id": item_id, "clerk_user_id": clerk_user_id}
        if _item_table(kind).marker:
            parameters["name"] = (name or item_id)[:256] or item_id[:256]
        with _transaction() as transaction:
            if kind != "note":
                if not transaction.query(_container_sql(kind, "trash"), parameters):
                    return False
                if kind == "course":
                    plugin_events.publish(transaction, clerk_user_id, "course.deleted", {"course_id": item_id})
                elif kind == "knowledge_point":
                    plugin_events.publish(transaction, clerk_user_id, "knowledge.deleted", {"point_ids": [item_id]})
                return True
            if not transaction.execute(_TRASH_NOTE_SQL, parameters):
                return False
            transaction.execute(_CANCEL_ACTIVE_SQL, parameters)
            plugin_events.publish(transaction, clerk_user_id, "note.trashed", {"note_id": item_id})
            return True

    def trashed_note_ids(self, clerk_user_id: str, task_ids: Sequence[str]) -> set[str]:
        ids = [str(task_id) for task_id in dict.fromkeys(task_ids)]
        if not ids:
            return set()
        with _transaction() as transaction:
            rows = transaction.query(
                _TRASHED_NOTE_IDS_SQL,
                {"clerk_user_id": clerk_user_id, "ids": json.dumps(ids)},
            )
        return {str(row["task_id"]) for row in rows}

    def trash_notes(self, clerk_user_id: str, task_ids: Sequence[str]) -> tuple[set[str], set[str]]:
        """Trash notes in one transaction; return (newly trashed, already trashed)."""
        ids = [str(task_id) for task_id in dict.fromkeys(task_ids)]
        if not ids:
            return set(), set()
        parameters = {"clerk_user_id": clerk_user_id, "ids": json.dumps(ids)}
        with _transaction() as transaction:
            newly = {str(row["task_id"]) for row in transaction.query(_TRASH_NOTES_SQL, parameters)}
            if newly:
                transaction.execute(
                    _CANCEL_ACTIVE_NOTES_SQL,
                    {"clerk_user_id": clerk_user_id, "new_ids": json.dumps(sorted(newly))},
                )
                for task_id in ids:
                    if task_id in newly:
                        plugin_events.publish(transaction, clerk_user_id, "note.trashed", {"note_id": task_id})
            present = {str(row["task_id"]) for row in transaction.query(_TRASHED_NOTE_IDS_SQL, parameters)}
        return newly, present - newly

    def restore_notes(self, clerk_user_id: str, task_ids: Sequence[str]) -> tuple[set[str], set[str]]:
        """Restore notes in one transaction; return (restored, still trashed)."""
        ids = [str(task_id) for task_id in dict.fromkeys(task_ids)]
        if not ids:
            return set(), set()
        parameters = {"clerk_user_id": clerk_user_id, "ids": json.dumps(ids)}
        with _transaction() as transaction:
            restored = {str(row["task_id"]) for row in transaction.query(_RESTORE_NOTES_SQL, parameters)}
            for task_id in ids:
                if task_id in restored:
                    plugin_events.publish(transaction, clerk_user_id, "note.restored", {"note_id": task_id})
            still_trashed = {str(row["task_id"]) for row in transaction.query(_TRASHED_NOTE_IDS_SQL, parameters)}
        return restored, still_trashed

    def restore(self, clerk_user_id: str, kind: Kind, item_id: str) -> bool:
        """Bring an item back within the retention window. False when it is not restorable."""
        parameters = {"id": item_id, "clerk_user_id": clerk_user_id}
        with _transaction() as transaction:
            sql = _RESTORE_NOTE_SQL if kind == "note" else _container_sql(kind, "restore")
            restored = bool(transaction.query(sql, parameters))
            if restored and kind == "note":
                plugin_events.publish(transaction, clerk_user_id, "note.restored", {"note_id": item_id})
            return restored

    def is_trashed(self, clerk_user_id: str, kind: Kind, item_id: str) -> bool:
        """Whether the user's item sits in the trash, expired or not."""
        parameters = {"id": item_id, "clerk_user_id": clerk_user_id}
        with _transaction() as transaction:
            if kind == "note":
                return bool(transaction.query(_IS_NOTE_TRASHED_SQL, parameters))
            return bool(transaction.query(_container_sql(kind, "trashed"), parameters))

    def list_items(self, clerk_user_id: str) -> list[TrashedItem]:
        """Items still inside the retention window, newest deletion first."""
        items: list[TrashedItem] = []
        with _transaction() as transaction:
            for kind in registered_kinds():
                spec = _item_table(kind)
                name = f"{spec.name_column} AS name" if spec.name_column else "NULL AS name"
                kind_filter = f" AND kind = '{spec.kind_value}'" if spec.kind_value else ""
                rows = transaction.query(
                    f"""SELECT CAST({spec.id_column} AS text) AS item_id, {name}, {_AGE_SECONDS} AS age_seconds
                    FROM {spec.table}
                    WHERE clerk_user_id = :clerk_user_id{kind_filter} AND {_WITHIN_RETENTION}""",
                    {"clerk_user_id": clerk_user_id},
                )
                items.extend(
                    TrashedItem(kind, str(row["item_id"]), row["name"], int(row["age_seconds"])) for row in rows
                )
        return sorted(items, key=lambda item: item.age_seconds)

    def trashed_ids(self, clerk_user_id: str, kind: Kind) -> list[str]:
        """Trashed items of a kind eligible for an empty-trash; claimed notes wait for the sweep."""
        spec = _item_table(kind)
        kind_filter = f" AND kind = '{spec.kind_value}'" if spec.kind_value else ""
        unclaimed = f" AND NOT ({_CLAIMED})" if kind == "note" else ""
        with _transaction() as transaction:
            rows = transaction.query(
                f"""SELECT CAST({spec.id_column} AS text) AS item_id FROM {spec.table}
                WHERE clerk_user_id = :clerk_user_id{kind_filter}{unclaimed} AND deleted_at IS NOT NULL""",
                {"clerk_user_id": clerk_user_id},
            )
        return [str(row["item_id"]) for row in rows]

    def trashed_ids_of_owner(self, username: str, kind: Kind) -> set[str]:
        """Every trashed item of a kind owned by the account with this storage owner key."""
        spec = _item_table(kind)
        kind_filter = f" AND t.kind = '{spec.kind_value}'" if spec.kind_value else ""
        data_api = settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"
        sql = _TRASHED_IDS_OWNER_SQL["data_api" if data_api else "sqlalchemy"].format(
            table=spec.table,
            id_column=spec.id_column,
            kind_filter=kind_filter,
        )
        parameters: dict[str, Any] = {"username": username}
        if data_api:
            parameters["issuer"] = settings.CLERK_ISSUER
        with _transaction() as transaction:
            rows = transaction.query(sql, parameters)
        return {str(row["item_id"]) for row in rows}

    def purge_candidates(self, clerk_user_id: str | None = None) -> list[PurgeTarget]:
        """Expired items, oldest deletion first; one user's run leaves claimed notes to the schedule."""
        owner = "AND clerk_user_id = :clerk_user_id" if clerk_user_id else ""
        parameters = {"clerk_user_id": clerk_user_id} if clerk_user_id else {}
        targets: list[PurgeTarget] = []
        with _transaction() as transaction:
            for kind in registered_kinds():
                spec = _item_table(kind)
                kind_filter = f" AND kind = '{spec.kind_value}'" if spec.kind_value else ""
                unclaimed = f" AND NOT ({_CLAIMED})" if clerk_user_id and kind == "note" else ""
                rows = transaction.query(
                    f"""SELECT clerk_user_id, CAST({spec.id_column} AS text) AS item_id
                    FROM {spec.table}
                    WHERE {_EXPIRED}{kind_filter} {owner}{unclaimed}
                    ORDER BY deleted_at ASC""",
                    parameters,
                )
                targets.extend(PurgeTarget(str(row["clerk_user_id"]), kind, str(row["item_id"])) for row in rows)
        return targets

    def claim_item(self, clerk_user_id: str, kind: Kind, item_id: str) -> bool:
        """Reserve a trashed row for purging; False when it is no longer in the trash (restored)."""
        if kind in ("note", "study_branch"):
            raise ValueError(f"{kind} purges claim through its own lifecycle")
        with _transaction() as transaction:
            return bool(
                transaction.query(
                    _container_sql(kind, "claim"), {"id": item_id, "clerk_user_id": clerk_user_id}
                )
            )

    def claim_note(self, clerk_user_id: str, task_id: str) -> bool:
        """Reserve a trashed note for purging; False when it is no longer in the trash (restored)."""
        with _transaction() as transaction:
            return bool(transaction.query(_CLAIM_NOTE_SQL, {"id": task_id, "clerk_user_id": clerk_user_id}))

    def begin_purge(self, clerk_user_id: str, task_id: str) -> None:
        """Claim a note for an immediate cleanup and cancel its unfinished tasks in one transaction."""
        parameters = {"id": task_id, "clerk_user_id": clerk_user_id}
        with _transaction() as transaction:
            transaction.query(_BEGIN_PURGE_SQL, parameters)
            transaction.execute(_CANCEL_ACTIVE_SQL, parameters)

    def delete_note_share(self, clerk_user_id: str, task_id: str) -> None:
        with _transaction() as transaction:
            transaction.execute(
                "DELETE FROM note_shares WHERE owner_clerk_user_id = :owner AND source_task_id = :task",
                {"owner": clerk_user_id, "task": task_id},
            )

    def forget_note(self, clerk_user_id: str, task_id: str) -> bool:
        """Drop a note's trash entry once its claim has settled; False while it must stay."""
        with _transaction() as transaction:
            deleted = transaction.query(_FORGET_NOTE_SQL, {"id": task_id, "clerk_user_id": clerk_user_id})
            if deleted:
                plugin_events.publish(transaction, clerk_user_id, "note.purged", {"note_id": task_id})
            return bool(deleted)

    def delete_container(self, clerk_user_id: str, kind: Kind, item_id: str) -> bool:
        """Hard-delete a trashed row kind; members of a folder or course fall back to unfiled/uncategorized."""
        if kind in ("note", "study_branch"):
            raise ValueError(f"{kind} is purged through its own lifecycle")
        with _transaction() as transaction:
            deleted = bool(
                transaction.query(_container_sql(kind, "delete"), {"id": item_id, "clerk_user_id": clerk_user_id})
            )
            if deleted and kind in ("knowledge_point", "course"):
                target_type = "point" if kind == "knowledge_point" else "course"
                release_links(transaction, clerk_user_id, target_type, item_id)
            return deleted


def get_trash_store() -> TrashStore:
    return TrashStore()
