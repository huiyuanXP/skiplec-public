"""Per-user plugin settings and lifecycle events in the caller's transaction."""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from app.persistence.data_api import DataApiTransaction
from app.persistence.sql_transaction import SqlTransaction

Transaction = SqlTransaction | DataApiTransaction


def saved_settings(tx: Transaction, user_id: str) -> dict[str, bool]:
    rows = tx.query(
        "SELECT plugin_id, enabled FROM plugin_settings WHERE clerk_user_id = CAST(:user_id AS text)",
        {"user_id": user_id},
    )
    return {row["plugin_id"]: row["enabled"] for row in rows}


def save_setting(tx: Transaction, user_id: str, plugin_id: str, enabled: bool) -> None:
    tx.execute(
        """
        INSERT INTO plugin_settings (clerk_user_id, plugin_id, enabled)
        VALUES (CAST(:user_id AS text), CAST(:plugin_id AS text), :enabled)
        ON CONFLICT (clerk_user_id, plugin_id) DO UPDATE
        SET enabled = EXCLUDED.enabled, updated_at = CURRENT_TIMESTAMP
        """,
        {"user_id": user_id, "plugin_id": plugin_id, "enabled": enabled},
    )


def add_events(
    tx: Transaction, user_id: str, event: str, payload: dict[str, Any], plugin_ids: Sequence[str]
) -> None:
    if not plugin_ids:
        return
    tx.execute(
        """
        INSERT INTO plugin_events (clerk_user_id, plugin_id, event, payload)
        SELECT CAST(:user_id AS text), value, :event, CAST(:payload AS jsonb)
        FROM jsonb_array_elements_text(CAST(:plugin_ids AS jsonb))
        """,
        {
            "user_id": user_id,
            "event": event,
            "payload": json.dumps(payload),
            "plugin_ids": json.dumps(list(dict.fromkeys(plugin_ids))),
        },
    )


@dataclass(frozen=True)
class PluginEvent:
    id: int
    clerk_user_id: str
    plugin_id: str
    event: str
    payload: dict[str, Any]
    attempts: int


def claim_events(
    tx: Transaction, plugin_ids: Sequence[str], *, limit: int, lease_seconds: int
) -> list[PluginEvent]:
    if not plugin_ids:
        return []
    # Locked and leased predecessors both block delivery until they finish or fail permanently.
    rows = tx.query(
        """
        WITH ready AS (
            SELECT e.id FROM plugin_events e
            WHERE e.plugin_id IN (SELECT jsonb_array_elements_text(CAST(:plugin_ids AS jsonb)))
              AND e.failed_at IS NULL AND e.next_attempt_at <= CURRENT_TIMESTAMP
              AND NOT EXISTS (
                  SELECT 1 FROM plugin_events earlier
                  WHERE earlier.plugin_id = e.plugin_id AND earlier.clerk_user_id = e.clerk_user_id
                    AND earlier.id < e.id AND earlier.failed_at IS NULL
              )
            ORDER BY e.id LIMIT :limit FOR UPDATE OF e SKIP LOCKED
        ), claimed AS (
            UPDATE plugin_events e
            SET attempts = e.attempts + 1,
                next_attempt_at = CURRENT_TIMESTAMP + :lease_seconds * INTERVAL '1 second'
            FROM ready WHERE e.id = ready.id
            RETURNING e.id, e.clerk_user_id, e.plugin_id, e.event, CAST(e.payload AS text) AS payload, e.attempts
        )
        SELECT * FROM claimed ORDER BY id
        """,
        {"plugin_ids": json.dumps(plugin_ids), "limit": limit, "lease_seconds": lease_seconds},
    )
    return [
        PluginEvent(
            id=row["id"],
            clerk_user_id=row["clerk_user_id"],
            plugin_id=row["plugin_id"],
            event=row["event"],
            payload=json.loads(row["payload"]),
            attempts=row["attempts"],
        )
        for row in rows
    ]


def finish_event(tx: Transaction, event_id: int) -> None:
    tx.execute("DELETE FROM plugin_events WHERE id = :id", {"id": event_id})


def fail_event(tx: Transaction, event_id: int, error: str, *, retry_seconds: int | None) -> None:
    tx.execute(
        """
        UPDATE plugin_events
        SET last_error = CAST(:error AS text),
            failed_at = CASE WHEN CAST(:retry_seconds AS integer) IS NULL THEN CURRENT_TIMESTAMP END,
            next_attempt_at = CURRENT_TIMESTAMP + COALESCE(:retry_seconds, 0) * INTERVAL '1 second'
        WHERE id = :id
        """,
        {"id": event_id, "error": error, "retry_seconds": retry_seconds},
    )


def failed_events(tx: Transaction, user_id: str) -> dict[str, tuple[int, str]]:
    rows = tx.query(
        """
        SELECT DISTINCT ON (plugin_id) plugin_id, count(*) OVER (PARTITION BY plugin_id) AS total, last_error
        FROM plugin_events
        WHERE clerk_user_id = CAST(:user_id AS text) AND failed_at IS NOT NULL
        ORDER BY plugin_id, failed_at DESC, id DESC
        """,
        {"user_id": user_id},
    )
    return {row["plugin_id"]: (row["total"], row["last_error"]) for row in rows}


def retry_failed(tx: Transaction, user_id: str, plugin_id: str) -> int:
    return tx.execute(
        """
        UPDATE plugin_events
        SET failed_at = NULL, attempts = 0, last_error = NULL, next_attempt_at = CURRENT_TIMESTAMP
        WHERE clerk_user_id = CAST(:user_id AS text) AND plugin_id = CAST(:plugin_id AS text)
          AND failed_at IS NOT NULL
        """,
        {"user_id": user_id, "plugin_id": plugin_id},
    )


def purge_failed(tx: Transaction, *, days: int) -> int:
    return tx.execute(
        "DELETE FROM plugin_events WHERE failed_at < CURRENT_TIMESTAMP - :days * INTERVAL '1 day'",
        {"days": days},
    )
