"""RDS Data API repository for public note share records."""

from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import cache
from typing import Any

import boto3  # type: ignore[import-untyped]

from app.persistence.data_api import DataApiDatabase, DataApiUnavailableError
from app.persistence.locking import active_transaction


class NoteShareError(RuntimeError):
    """A note-share persistence operation failed."""


@dataclass(frozen=True)
class NoteShareRecord:
    source_task_id: str
    owner_clerk_user_id: str
    is_active: bool
    expires_at: datetime | None
    created_at: datetime
    updated_at: datetime
    token: str
    visit_count: int
    last_visited_at: datetime | None


_COLUMNS = """
source_task_id,
owner_clerk_user_id,
is_active,
expires_at,
created_at,
updated_at, token, visit_count, last_visited_at
""".strip()

_GET_SQL = f"""
SELECT {_COLUMNS}
FROM note_shares
WHERE source_task_id = :source_task_id
""".strip()

_DURATION = "CAST(:days AS INTEGER) * INTERVAL '24 hours'"

_CURRENT_SHARE = "note_shares.is_active AND (note_shares.expires_at IS NULL OR note_shares.expires_at > :now)"

UPSERT_SQL = f"""
INSERT INTO note_shares (source_task_id, owner_clerk_user_id, is_active, expires_at, token, created_at, updated_at)
VALUES (:task, :owner, true, :now + {_DURATION}, :token, :now, :now)
ON CONFLICT (source_task_id) DO UPDATE
SET token = CASE
        WHEN {_CURRENT_SHARE} THEN note_shares.token
        ELSE EXCLUDED.token
    END,
    created_at = CASE
        WHEN {_CURRENT_SHARE} THEN note_shares.created_at
        ELSE EXCLUDED.created_at
    END,
    visit_count = CASE
        WHEN {_CURRENT_SHARE} THEN note_shares.visit_count
        ELSE 0
    END,
    last_visited_at = CASE
        WHEN {_CURRENT_SHARE} THEN note_shares.last_visited_at
    END,
    is_active = true,
    expires_at = CASE
        WHEN {_CURRENT_SHARE} THEN
            CASE WHEN note_shares.expires_at IS NULL THEN NULL
                 ELSE GREATEST(note_shares.expires_at, :now + {_DURATION})
            END
        ELSE :now + {_DURATION}
    END,
    updated_at = EXCLUDED.updated_at
WHERE note_shares.owner_clerk_user_id = EXCLUDED.owner_clerk_user_id
RETURNING {_COLUMNS}
""".strip()

_DEACTIVATE_SQL = f"""
UPDATE note_shares
SET is_active = false,
    updated_at = :now
WHERE source_task_id = :source_task_id
RETURNING {_COLUMNS}
""".strip()


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise NoteShareError(f"{name} is required")
    return value


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


def _parse_datetime(value: object) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            return value.astimezone(timezone.utc).replace(tzinfo=None)
        return value
    if isinstance(value, str):
        normalized = value.strip()
        if not normalized:
            return None
        if normalized.endswith("Z"):
            normalized = normalized[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(normalized)
        except ValueError:
            return None
        if parsed.tzinfo is not None:
            return parsed.astimezone(timezone.utc).replace(tzinfo=None)
        return parsed
    return None


def record(row: dict[str, object]) -> NoteShareRecord:
    try:
        return NoteShareRecord(
            token=str(row["token"]),
            visit_count=int(str(row["visit_count"])),
            last_visited_at=_parse_datetime(row.get("last_visited_at")),
            source_task_id=str(row["source_task_id"]),
            owner_clerk_user_id=str(row["owner_clerk_user_id"]),
            is_active=bool(row["is_active"]),
            expires_at=_parse_datetime(row.get("expires_at")),
            created_at=_parse_datetime(row.get("created_at")) or datetime.now(timezone.utc).replace(tzinfo=None),
            updated_at=_parse_datetime(row.get("updated_at")) or datetime.now(timezone.utc).replace(tzinfo=None),
        )
    except (KeyError, TypeError, ValueError):
        raise NoteShareError("RDS Data API returned an invalid note share") from None


def get_share(source_task_id: str) -> NoteShareRecord | None:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_GET_SQL, {"source_task_id": source_task_id})
    except Exception as exc:
        raise NoteShareError("Note share lookup failed") from exc
    if not rows:
        return None
    if len(rows) != 1:
        raise NoteShareError("Note share lookup returned more than one row")
    return record(rows[0])


def deactivate_share(source_task_id: str) -> NoteShareRecord | None:
    rows = _query(
        _DEACTIVATE_SQL,
        {"source_task_id": source_task_id},
        "Note share deactivation failed",
    )
    if not rows:
        return None
    if len(rows) != 1:
        raise NoteShareError("Note share deactivation returned more than one row")
    return record(rows[0])


LIST_SQL = f"""
SELECT {_COLUMNS} FROM note_shares
WHERE owner_clerk_user_id = :owner AND is_active ORDER BY created_at DESC
"""

RENEW_SQL = f"""
UPDATE note_shares
SET expires_at = CASE
        WHEN expires_at IS NULL THEN NULL
        ELSE GREATEST(:now, expires_at) + {_DURATION}
    END,
    updated_at = :now
WHERE owner_clerk_user_id = :owner AND source_task_id = :task AND token = :token AND is_active
RETURNING {_COLUMNS}
"""

REVOKE_SQL = f"""
UPDATE note_shares SET is_active = false, updated_at = :now
WHERE owner_clerk_user_id = :owner AND source_task_id = :task AND token = :token AND is_active
RETURNING {_COLUMNS}
"""

VISIT_SQL = """
UPDATE note_shares SET visit_count = visit_count + 1, last_visited_at = :now
WHERE token = :token AND is_active AND (expires_at IS NULL OR expires_at > :now)
RETURNING visit_count
"""


def _query(
    sql: str,
    params: dict[str, Any],
    error_message: str = "Note share query failed",
) -> list[dict[str, Any]]:
    # Data API transports timestamps as strings. Its columns are TIMESTAMPTZ.
    if ":now" in sql:
        sql = sql.replace(":now", "CAST(:now AS TIMESTAMPTZ)")
        params = {**params, "now": datetime.now(timezone.utc).isoformat()}
    try:
        active = active_transaction()
        if active is not None and hasattr(active, "query"):
            return active.query(sql, params)
        with _database().transaction() as transaction:
            return transaction.query(sql, params)
    except DataApiUnavailableError:
        # The route answers 503 so clients can resend the request after the database resumes.
        raise
    except Exception as exc:
        raise NoteShareError(error_message) from exc


def query_shares(sql: str, params: dict[str, Any]) -> list[NoteShareRecord]:
    return [record(row) for row in _query(sql, params)]


def by_token(token: str) -> NoteShareRecord | None:
    rows = query_shares(f"SELECT {_COLUMNS} FROM note_shares WHERE token = :token", {"token": token})
    return rows[0] if rows else None


def record_visit(token: str) -> bool:
    return bool(_query(VISIT_SQL, {"token": token}))
