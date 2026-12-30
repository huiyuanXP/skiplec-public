"""MCP credentials. Only the lookup and insert statements take a digest."""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass, fields
from datetime import UTC, datetime, timedelta
from functools import cache
from typing import Any, Literal

import boto3  # type: ignore[import-untyped]
from sqlalchemy import delete, select, update

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AccessTokenRow
from app.persistence.data_api import DataApiDatabase
from app.shared.logger import get_logger

logger = get_logger(__name__)

WriteTier = Literal["read", "propose", "auto"]


class AccessTokenStoreError(RuntimeError):
    """Access token storage is unavailable."""


@dataclass(frozen=True, slots=True)
class AccessToken:
    id: str
    clerk_user_id: str
    kind: Literal["personal", "run", "session"]
    name: str
    scopes: list[str]
    write_tier: WriteTier
    created_at: datetime
    workspace: str | None = None
    workspaces: list[str] | None = None
    run_id: str | None = None
    execution_id: str | None = None
    expires_at: datetime | None = None
    last_used_at: datetime | None = None
    revoked_at: datetime | None = None


_TABLE = AccessTokenRow.__table__  # type: ignore[attr-defined]
_COLUMNS = tuple(f.name for f in fields(AccessToken))
_SELECT = f"SELECT {', '.join(_COLUMNS)} FROM access_tokens"
_INSERT = """
INSERT INTO access_tokens (
    id, clerk_user_id, kind, name, token_hash, scopes, write_tier, workspace, workspaces, run_id, execution_id,
    created_at, expires_at, last_used_at, revoked_at
) VALUES (
    CAST(:id AS TEXT), CAST(:clerk_user_id AS TEXT), CAST(:kind AS TEXT), CAST(:name AS TEXT),
    CAST(:token_hash AS TEXT), CAST(:scopes AS JSONB), CAST(:write_tier AS TEXT),
    CAST(:workspace AS TEXT), CAST(:workspaces AS JSONB), CAST(:run_id AS TEXT), CAST(:execution_id AS TEXT),
    CAST(:created_at AS TIMESTAMPTZ),
    CAST(:expires_at AS TIMESTAMPTZ), CAST(:last_used_at AS TIMESTAMPTZ), CAST(:revoked_at AS TIMESTAMPTZ)
)
"""


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=os.environ["DATABASE_CLUSTER_ARN"],
        secret_arn=os.environ["DATABASE_SECRET_ARN"],
        database=os.environ["DATABASE_NAME"],
    )


def _data_api() -> bool:
    return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


@contextmanager
def _guard(operation: str) -> Iterator[None]:
    try:
        yield
    except Exception as exc:
        # Constraint violations can include the digest even when bind parameters are hidden.
        logger.error("Access token %s failed: %s", operation, type(exc).__name__)
        raise AccessTokenStoreError(f"Access token {operation} failed") from None


def _utc(value: datetime) -> datetime:
    return value.astimezone(UTC).replace(tzinfo=None) if value.tzinfo else value


def _timestamp(value: datetime | None) -> str | None:
    return _utc(value).replace(tzinfo=UTC).isoformat() if value else None


def _record(row: dict[str, Any]) -> AccessToken:
    for key in ("created_at", "expires_at", "last_used_at", "revoked_at"):
        value = row[key]
        if value is not None:
            row[key] = _utc(datetime.fromisoformat(value) if isinstance(value, str) else value)
    for key in ("scopes", "workspaces"):
        value = row[key]
        if key == "workspaces" and value is None:
            continue
        if isinstance(value, str):
            value = json.loads(value)
        if not isinstance(value, list) or not all(isinstance(s, str) for s in value):
            raise ValueError(f"Invalid access token {key}")
        row[key] = value
    return AccessToken(**row)


def insert(record: AccessToken, token_hash: str) -> None:
    with _guard("insert"):
        values = asdict(record)
        values["token_hash"] = token_hash
        if _data_api():
            values["scopes"] = json.dumps(record.scopes)
            if record.workspaces is not None:
                values["workspaces"] = json.dumps(record.workspaces)
            for key in ("created_at", "expires_at", "last_used_at", "revoked_at"):
                values[key] = _timestamp(values[key])
            with _database().transaction() as tx:
                tx.execute(_INSERT, values)
        else:
            with engine.begin() as connection:
                connection.execute(_TABLE.insert(), values)


def get_by_hash(token_hash: str) -> AccessToken | None:
    with _guard("lookup"):
        if _data_api():
            with _database().transaction() as tx:
                rows = tx.query(_SELECT + " WHERE token_hash = CAST(:token_hash AS TEXT)", {"token_hash": token_hash})
            return _record(rows[0]) if rows else None
        statement = select(*(_TABLE.c[key] for key in _COLUMNS)).where(_TABLE.c.token_hash == token_hash)
        with engine.connect() as connection:
            row = connection.execute(statement).mappings().one_or_none()
            return _record(dict(row)) if row else None


def list_personal(clerk_user_id: str) -> list[AccessToken]:
    with _guard("list"):
        if _data_api():
            with _database().transaction() as tx:
                rows = tx.query(
                    _SELECT + " WHERE clerk_user_id = CAST(:owner AS TEXT) AND kind = 'personal'"
                    " AND revoked_at IS NULL ORDER BY created_at DESC, id",
                    {"owner": clerk_user_id},
                )
            return [_record(row) for row in rows]
        c = _TABLE.c
        statement = (
            select(*(c[key] for key in _COLUMNS))
            .where(c.clerk_user_id == clerk_user_id, c.kind == "personal", c.revoked_at.is_(None))
            .order_by(c.created_at.desc(), c.id)
        )
        with engine.connect() as connection:
            return [_record(dict(row)) for row in connection.execute(statement).mappings()]


def personal_token_labels(clerk_user_id: str) -> dict[str, str]:
    """Map personal token writer ids (`token:<id>`) to their names for display."""
    return {f"token:{token.id}": token.name for token in list_personal(clerk_user_id)}


def revoke(clerk_user_id: str, token_id: str) -> bool:
    now = datetime.now(UTC)
    with _guard("revocation"):
        if _data_api():
            with _database().transaction() as tx:
                return bool(
                    tx.execute(
                        "UPDATE access_tokens SET revoked_at = CAST(:now AS TIMESTAMPTZ)"
                        " WHERE id = CAST(:id AS TEXT) AND clerk_user_id = CAST(:owner AS TEXT)"
                        " AND kind = 'personal' AND revoked_at IS NULL",
                        {"id": token_id, "owner": clerk_user_id, "now": _timestamp(now)},
                    )
                )
        c = _TABLE.c
        statement = (
            update(_TABLE)
            .where(c.id == token_id, c.clerk_user_id == clerk_user_id, c.kind == "personal", c.revoked_at.is_(None))
            .values(revoked_at=_utc(now))
        )
        with engine.begin() as connection:
            return bool(connection.execute(statement).rowcount)


def end_session_token(token_id: str) -> None:
    with _guard("end session"):
        if _data_api():
            with _database().transaction() as tx:
                tx.execute(
                    "DELETE FROM access_tokens WHERE kind = 'session' AND id = CAST(:id AS TEXT)",
                    {"id": token_id},
                )
        else:
            with engine.begin() as connection:
                connection.execute(delete(_TABLE).where(_TABLE.c.kind == "session", _TABLE.c.id == token_id))


def purge_session_tokens() -> None:
    now = datetime.now(UTC)
    with _guard("session cleanup"):
        if _data_api():
            with _database().transaction() as tx:
                tx.execute(
                    "DELETE FROM access_tokens WHERE kind = 'session' AND expires_at <= CAST(:now AS TIMESTAMPTZ)",
                    {"now": _timestamp(now)},
                )
        else:
            with engine.begin() as connection:
                connection.execute(delete(_TABLE).where(_TABLE.c.kind == "session", _TABLE.c.expires_at <= _utc(now)))


def touch(token_id: str, now: datetime) -> None:
    now = _utc(now)
    cutoff = now - timedelta(minutes=1)
    with _guard("touch"):
        if _data_api():
            with _database().transaction() as tx:
                tx.execute(
                    "UPDATE access_tokens SET last_used_at = CAST(:now AS TIMESTAMPTZ)"
                    " WHERE id = CAST(:id AS TEXT)"
                    " AND (last_used_at IS NULL OR last_used_at < CAST(:cutoff AS TIMESTAMPTZ))",
                    {"id": token_id, "now": _timestamp(now), "cutoff": _timestamp(cutoff)},
                )
        else:
            c = _TABLE.c
            statement = (
                update(_TABLE)
                .where(c.id == token_id, c.last_used_at.is_(None) | (c.last_used_at < cutoff))
                .values(last_used_at=now)
            )
            with engine.begin() as connection:
                connection.execute(statement)
