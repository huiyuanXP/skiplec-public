"""Transactional Agent turns and resumable event streams on PostgreSQL."""

from __future__ import annotations

import json
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Literal

from app.core.config import settings
from app.core.db import engine
from app.persistence import task_jobs
from app.persistence.locking import active_transaction
from app.persistence.sql_transaction import SqlTransaction

LEASE_SECONDS = 20
EVENT_RETENTION_HOURS = 1
TURN_RETENTION_DAYS = 7
Status = Literal["queued", "running", "completed", "stopped", "failed"]
Write = Callable[[Any, "Turn"], None]


@dataclass(frozen=True, slots=True)
class Turn:
    id: str
    session_id: str
    conversation_id: str | None
    clerk_user_id: str
    kind: str
    provider: str
    status: Status
    owner: str | None
    lost: bool
    request: dict[str, Any]
    result: dict[str, Any] | None
    stale: bool

    @property
    def active(self) -> bool:
        return self.status in ("queued", "running")


class SessionBusyError(RuntimeError):
    def __init__(self, turn: Turn):
        super().__init__("Session already has an active turn")
        self.turn = turn


@contextmanager
def transaction() -> Iterator[Any]:
    active = active_transaction()
    data_api = settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"
    if active is not None:
        yield active if data_api else SqlTransaction(active)
    elif data_api:
        with task_jobs._database().transaction() as tx:
            yield tx
    else:
        with engine.begin() as connection:
            yield SqlTransaction(connection)


_ACTIVE = "status IN ('queued', 'running')"
_PENDING_PLUGIN = "kind = 'plugin' AND status = 'queued' AND owner IS NULL"
_LEASE = "COALESCE(heartbeat_at, created_at)"
# A handed-off turn's lease starts when an API process takes ownership.
_STALE = f"{_ACTIVE} AND NOT ({_PENDING_PLUGIN}) AND {_LEASE} < CURRENT_TIMESTAMP - INTERVAL '{LEASE_SECONDS} seconds'"
_COLUMNS = f"""
id, session_id, conversation_id, clerk_user_id, kind, provider, status,
owner, lost, request, result, ({_STALE}) AS stale
"""
_SELECT = f"SELECT {_COLUMNS} FROM agent_turns"
_OWNED = f"""
owner = :owner AND (
    {_ACTIVE} OR (status = 'failed' AND lost AND NOT EXISTS (
        SELECT 1 FROM agent_turns other
        WHERE other.session_id = agent_turns.session_id AND other.{_ACTIVE}
    ))
)
"""


def _decode(value: Any) -> Any:
    return json.loads(value) if isinstance(value, str) else value


def _turn(row: dict[str, Any]) -> Turn:
    row["request"] = _decode(row["request"])
    row["result"] = _decode(row["result"])
    return Turn(**row)


def start(
    *,
    turn_id: str,
    session_id: str,
    conversation_id: str | None,
    clerk_user_id: str,
    kind: str,
    provider: str,
    request: dict[str, Any],
    owner: str | None = None,
    write: Write | None = None,
) -> tuple[Turn, bool]:
    keys = {"id": turn_id, "session_id": session_id}
    with transaction() as tx:
        while True:
            # Lock recoverable turns before competing for the active slot. A concurrent
            # revival then either wins the slot first or sees its lost flag cleared.
            candidates = tx.query(
                f"""{_SELECT}
                WHERE id = :id OR (session_id = :session_id AND ({_ACTIVE} OR lost))
                ORDER BY (id = :id) DESC, id FOR UPDATE""",
                keys,
            )
            for row in candidates:
                if row["clerk_user_id"] != clerk_user_id:
                    raise PermissionError("Turn belongs to another account")
                candidate = _turn(row)
                if candidate.id == turn_id:
                    return candidate, False
                if candidate.active:
                    raise SessionBusyError(candidate)

            rows = tx.query(
                f"""INSERT INTO agent_turns
                    (id, session_id, conversation_id, clerk_user_id, kind, provider, status, request, owner)
                VALUES (:id, :session_id, CAST(:conversation_id AS TEXT), :clerk_user_id, :kind, :provider,
                        'queued', CAST(:request AS JSONB), CAST(:owner AS TEXT))
                ON CONFLICT DO NOTHING RETURNING {_COLUMNS}""",
                {
                    **keys,
                    "conversation_id": conversation_id,
                    "clerk_user_id": clerk_user_id,
                    "kind": kind,
                    "provider": provider,
                    "request": json.dumps(request),
                    "owner": owner,
                },
            )
            if rows:
                break
            # A competing insert became visible after our snapshot. Re-read its current state.
        tx.execute(
            "UPDATE agent_turns SET lost = FALSE WHERE session_id = :session_id AND lost",
            {"session_id": session_id},
        )
        turn = _turn(rows[0])
        if write is not None:
            write(tx, turn)
        return turn, True


def get(turn_id: str, clerk_user_id: str | None = None) -> Turn | None:
    sql = f"{_SELECT} WHERE id = :id"
    params = {"id": turn_id}
    if clerk_user_id is not None:
        sql += " AND clerk_user_id = :user_id"
        params["user_id"] = clerk_user_id
    with transaction() as tx:
        rows = tx.query(sql, params)
        return _turn(rows[0]) if rows else None


def active_turn(session_id: str, clerk_user_id: str) -> Turn | None:
    with transaction() as tx:
        rows = tx.query(
            f"{_SELECT} WHERE session_id = :session_id AND clerk_user_id = :user_id AND {_ACTIVE}",
            {"session_id": session_id, "user_id": clerk_user_id},
        )
        return _turn(rows[0]) if rows else None


def active_plugin_turn_ids(clerk_user_id: str, plugin_id: str) -> list[str]:
    with transaction() as tx:
        rows = tx.query(
            f"""SELECT id FROM agent_turns
            WHERE clerk_user_id = :user_id AND kind = 'plugin'
              AND request ->> 'plugin_id' = :plugin_id AND {_ACTIVE}""",
            {"user_id": clerk_user_id, "plugin_id": plugin_id},
        )
        return [row["id"] for row in rows]


def open_turns(clerk_user_id: str, kind: str) -> list[Turn]:
    with transaction() as tx:
        rows = tx.query(
            f"""{_SELECT}
            WHERE clerk_user_id = :user_id AND kind = :kind
              AND ({_ACTIVE} OR status = 'failed' OR (status = 'completed' AND result ->> 'save_error' <> ''))
              AND NOT EXISTS (
                  SELECT 1 FROM agent_turns newer
                  WHERE newer.clerk_user_id = agent_turns.clerk_user_id AND newer.kind = agent_turns.kind
                    AND newer.session_id = agent_turns.session_id
                    AND (newer.created_at, newer.id) > (agent_turns.created_at, agent_turns.id)
              )
            ORDER BY created_at, id""",
            {"user_id": clerk_user_id, "kind": kind},
        )
        return [_turn(row) for row in rows]


def discard(turn_id: str, clerk_user_id: str) -> bool:
    """Delete a settled turn with the older ones of its session, which would otherwise become the latest."""
    with transaction() as tx:
        rows = tx.query(
            f"""WITH target AS (
                SELECT session_id, kind, created_at, id FROM agent_turns
                WHERE id = :id AND clerk_user_id = :user_id AND NOT ({_ACTIVE}) AND NOT lost
            )
            DELETE FROM agent_turns USING target
            WHERE agent_turns.clerk_user_id = :user_id AND agent_turns.kind = target.kind
              AND agent_turns.session_id = target.session_id
              AND (agent_turns.created_at, agent_turns.id) <= (target.created_at, target.id)
            RETURNING agent_turns.id""",
            {"id": turn_id, "user_id": clerk_user_id},
        )
        return bool(rows)


def claim(turn_id: str, owner: str) -> Turn | None:
    with transaction() as tx:
        rows = tx.query(
            f"""UPDATE agent_turns SET status = 'running', owner = :owner,
                started_at = CURRENT_TIMESTAMP, heartbeat_at = CURRENT_TIMESTAMP
            WHERE id = :id AND status = 'queued' RETURNING {_COLUMNS}""",
            {"id": turn_id, "owner": owner},
        )
        return _turn(rows[0]) if rows else None


def _renew(tx: Any, turn_ids: Sequence[str], owner: str) -> set[str]:
    rows = tx.query(
        f"""UPDATE agent_turns
        SET heartbeat_at = CURRENT_TIMESTAMP, lost = FALSE, finished_at = NULL, result = NULL,
            status = CASE WHEN started_at IS NULL THEN 'queued' ELSE 'running' END
        WHERE id IN (SELECT jsonb_array_elements_text(CAST(:ids AS JSONB))) AND {_OWNED}
        RETURNING id""",
        {"ids": json.dumps(turn_ids), "owner": owner},
    )
    return {row["id"] for row in rows}


def heartbeat(turn_ids: Sequence[str], owner: str) -> set[str]:
    if not turn_ids:
        return set()
    with transaction() as tx:
        return _renew(tx, turn_ids, owner)


def append_events(turn_id: str, owner: str, events: Sequence[tuple[int, dict[str, Any]]]) -> bool:
    with transaction() as tx:
        if not _renew(tx, [turn_id], owner):
            return False
        if events:
            tx.execute(
                """INSERT INTO agent_turn_events (turn_id, seq, event)
                SELECT :id, CAST(item ->> 0 AS INTEGER), item -> 1
                FROM jsonb_array_elements(CAST(:events AS JSONB)) AS item
                ON CONFLICT (turn_id, seq) DO NOTHING""",
                {"id": turn_id, "events": json.dumps(events)},
            )
        return True


def read_events(turn_id: str, after: int, limit: int = 500) -> list[tuple[int, dict[str, Any]]]:
    with transaction() as tx:
        rows = tx.query(
            """SELECT seq, event FROM agent_turn_events
            WHERE turn_id = :id AND seq > :after ORDER BY seq LIMIT :limit""",
            {"id": turn_id, "after": after, "limit": limit},
        )
        return [(row["seq"], _decode(row["event"])) for row in rows]


def settle(
    turn_id: str,
    status: Status,
    result: dict[str, Any] | None,
    *,
    by: Literal["owner", "user", "expiry", "restart"],
    owner: str | None = None,
    write: Write | None = None,
) -> bool:
    if status not in ("completed", "stopped", "failed"):
        raise ValueError("Settlement requires a terminal status")
    condition = {"owner": _OWNED, "user": _ACTIVE, "expiry": _STALE, "restart": _ACTIVE}[by]
    params: dict[str, Any] = {
        "id": turn_id,
        "status": status,
        "result": json.dumps(result) if result is not None else None,
        "lost": by == "expiry",
    }
    if by == "owner":
        params["owner"] = owner
    with transaction() as tx:
        rows = tx.query(
            f"""UPDATE agent_turns SET status = :status, result = CAST(:result AS JSONB),
                lost = :lost, finished_at = CURRENT_TIMESTAMP
            WHERE id = :id AND {condition} RETURNING {_COLUMNS}""",
            params,
        )
        if not rows:
            return False
        if write is not None:
            write(tx, _turn(rows[0]))
        return True


def unfinished(owner_prefix: str) -> list[Turn]:
    with transaction() as tx:
        rows = tx.query(
            f"{_SELECT} WHERE {_ACTIVE} AND starts_with(owner, :prefix) ORDER BY created_at, id",
            {"prefix": owner_prefix},
        )
        return [_turn(row) for row in rows]


def pending_plugin_turns(limit: int = 50) -> list[Turn]:
    with transaction() as tx:
        rows = tx.query(f"{_SELECT} WHERE {_PENDING_PLUGIN} ORDER BY created_at, id LIMIT :limit", {"limit": limit})
        return [_turn(row) for row in rows]


def expired(limit: int = 50) -> list[Turn]:
    with transaction() as tx:
        rows = tx.query(f"{_SELECT} WHERE {_STALE} ORDER BY {_LEASE}, id LIMIT :limit", {"limit": limit})
        return [_turn(row) for row in rows]


def cleanup() -> None:
    with transaction() as tx:
        tx.execute(
            f"""DELETE FROM agent_turn_events WHERE turn_id IN (
                SELECT id FROM agent_turns
                WHERE finished_at < CURRENT_TIMESTAMP - INTERVAL '{EVENT_RETENTION_HOURS} hours'
                  AND EXISTS (SELECT 1 FROM agent_turn_events WHERE turn_id = agent_turns.id)
                FOR UPDATE
            )"""
        )
        tx.execute(
            f"DELETE FROM agent_turns WHERE finished_at < CURRENT_TIMESTAMP - INTERVAL '{TURN_RETENTION_DAYS} days'"
        )
