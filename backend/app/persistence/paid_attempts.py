"""Outcome and kept reply fragments of one paid call, shared across its retries.

Rows are keyed by the SHA-256 of the caller's attempt identity, so the tables carry no
user identifier. A call starts by taking a fresh ``attempt_id``, or the daemon run_id
when an external Agent loses its connection; only this attempt can record its outcome
or clear the row after an unmetered failure. Accepted replies of
multi-question calls are kept by (attempt key, question fingerprint) until the call
succeeds or its post-question processing rejects them. Rows older than one day are
removed whenever a call starts or a reply is kept.
"""

from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import cache
from uuid import uuid4

import boto3  # type: ignore[import-untyped]
from sqlalchemy import delete, select, update
from sqlmodel import Session, col

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import PaidAttemptRow, PaidReplyRow
from app.persistence.data_api import DataApiDatabase

STALE_SECONDS = 24 * 60 * 60


class PaidAttemptError(RuntimeError):
    """A paid attempt persistence operation failed."""


@dataclass(frozen=True)
class PaidAttempt:
    attempt_key: str
    attempt_id: str
    failure: str | None
    outcome: str | None
    started_at: datetime


def attempt_key_for(attempt: str) -> str:
    return hashlib.sha256(attempt.encode("utf-8")).hexdigest()


def _is_data_api_runtime() -> bool:
    return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


def _utc_now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise PaidAttemptError(f"{name} is required")
    return value


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


_SELECT_SQL = """
SELECT attempt_key, attempt_id, failure, outcome, started_at
FROM translation_attempts
WHERE attempt_key = CAST(:attempt_key AS TEXT)
""".strip()

_DELETE_STALE_SQL = """
DELETE FROM translation_attempts
WHERE started_at < CAST(:cutoff AS TIMESTAMPTZ)
""".strip()

_START_SQL = """
INSERT INTO translation_attempts (attempt_key, attempt_id, failure, outcome, started_at)
VALUES (
    CAST(:attempt_key AS TEXT),
    CAST(:attempt_id AS TEXT),
    NULL,
    NULL,
    CAST(:started_at AS TIMESTAMPTZ)
)
ON CONFLICT (attempt_key) DO UPDATE
SET attempt_id = EXCLUDED.attempt_id,
    failure = NULL,
    outcome = NULL,
    started_at = EXCLUDED.started_at
""".strip()

_RECORD_OUTCOME_SQL = """
UPDATE translation_attempts
SET failure = CAST(:failure AS TEXT),
    outcome = CAST(:outcome AS TEXT)
WHERE attempt_key = CAST(:attempt_key AS TEXT)
  AND attempt_id = CAST(:attempt_id AS TEXT)
""".strip()

_CLEAR_SQL = """
DELETE FROM translation_attempts
WHERE attempt_key = CAST(:attempt_key AS TEXT)
  AND attempt_id = CAST(:attempt_id AS TEXT)
""".strip()


_SELECT_REPLIES_SQL = """
SELECT fingerprint, reply
FROM paid_replies
WHERE attempt_key = CAST(:attempt_key AS TEXT)
""".strip()

_DELETE_STALE_REPLIES_SQL = """
DELETE FROM paid_replies
WHERE created_at < CAST(:cutoff AS TIMESTAMPTZ)
""".strip()

_KEEP_REPLY_SQL = """
INSERT INTO paid_replies (attempt_key, fingerprint, reply, created_at)
VALUES (
    CAST(:attempt_key AS TEXT),
    CAST(:fingerprint AS TEXT),
    CAST(:reply AS TEXT),
    CAST(:created_at AS TIMESTAMPTZ)
)
ON CONFLICT (attempt_key, fingerprint) DO UPDATE
SET reply = EXCLUDED.reply,
    created_at = EXCLUDED.created_at
""".strip()

_FORGET_REPLIES_SQL = """
DELETE FROM paid_replies
WHERE attempt_key = CAST(:attempt_key AS TEXT)
""".strip()


def _parse_datetime(value: object) -> datetime:
    if isinstance(value, datetime):
        return value.astimezone(UTC).replace(tzinfo=None) if value.tzinfo else value
    if isinstance(value, str):
        normalized = value.strip()
        if normalized.endswith("Z"):
            normalized = normalized[:-1] + "+00:00"
        parsed = datetime.fromisoformat(normalized)
        return parsed.astimezone(UTC).replace(tzinfo=None) if parsed.tzinfo else parsed
    raise PaidAttemptError("RDS Data API returned an invalid paid attempt")


def _data_api_attempt(row: dict[str, object]) -> PaidAttempt:
    try:
        failure = row.get("failure")
        outcome = row["outcome"]
        return PaidAttempt(
            attempt_key=str(row["attempt_key"]),
            attempt_id=str(row["attempt_id"]),
            failure=str(failure) if failure is not None else None,
            outcome=str(outcome) if outcome is not None else None,
            started_at=_parse_datetime(row["started_at"]),
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise PaidAttemptError("RDS Data API returned an invalid paid attempt") from exc


def _sqlalchemy_attempt(row: PaidAttemptRow) -> PaidAttempt:
    return PaidAttempt(
        attempt_key=row.attempt_key,
        attempt_id=row.attempt_id,
        failure=row.failure,
        outcome=row.outcome,
        started_at=row.started_at,
    )


def _data_api_replies(rows: list[dict[str, object]]) -> dict[str, str]:
    replies: dict[str, str] = {}
    for row in rows:
        if not isinstance(row, dict):
            raise PaidAttemptError("RDS Data API returned an invalid paid reply")
        fingerprint = row.get("fingerprint")
        reply = row.get("reply")
        if not isinstance(fingerprint, str) or not isinstance(reply, str):
            raise PaidAttemptError("RDS Data API returned an invalid paid reply")
        replies[fingerprint] = reply
    return replies


def read_attempt(attempt: str) -> PaidAttempt | None:
    key = attempt_key_for(attempt)
    if _is_data_api_runtime():
        try:
            with _database().transaction() as transaction:
                rows = transaction.query(_SELECT_SQL, {"attempt_key": key})
        except PaidAttemptError:
            raise
        except Exception as exc:
            raise PaidAttemptError("Paid attempt lookup failed") from exc
        if not rows:
            return None
        if len(rows) != 1:
            raise PaidAttemptError("Paid attempt lookup returned more than one row")
        return _data_api_attempt(rows[0])
    try:
        with Session(engine) as session:
            row = session.get(PaidAttemptRow, key)
            return _sqlalchemy_attempt(row) if row is not None else None
    except Exception as exc:
        raise PaidAttemptError("Paid attempt lookup failed") from exc


def start_attempt(attempt: str, attempt_id: str | None = None) -> str:
    """Start or restart an attempt; an external Agent run passes the daemon run_id as attempt_id."""
    key = attempt_key_for(attempt)
    attempt_id = attempt_id or str(uuid4())
    now = _utc_now()
    if _is_data_api_runtime():
        cutoff = (datetime.now(UTC) - timedelta(seconds=STALE_SECONDS)).isoformat()
        parameters = {
            "attempt_key": key,
            "attempt_id": attempt_id,
            "started_at": datetime.now(UTC).isoformat(),
        }
        try:
            with _database().transaction() as transaction:
                transaction.execute(_DELETE_STALE_SQL, {"cutoff": cutoff})
                transaction.execute(_START_SQL, parameters)
        except Exception as exc:
            raise PaidAttemptError("Starting a paid attempt failed") from exc
        return attempt_id
    try:
        with Session(engine) as session:
            session.execute(
                delete(PaidAttemptRow).where(
                    col(PaidAttemptRow.started_at) < now - timedelta(seconds=STALE_SECONDS)
                )
            )
            session.merge(
                PaidAttemptRow(
                    attempt_key=key,
                    attempt_id=attempt_id,
                    failure=None,
                    outcome=None,
                    started_at=now,
                )
            )
            session.commit()
    except Exception as exc:
        raise PaidAttemptError("Starting a paid attempt failed") from exc
    return attempt_id


def record_outcome(attempt: str, attempt_id: str, outcome: str, failure: str | None = None) -> bool:
    key = attempt_key_for(attempt)
    if _is_data_api_runtime():
        parameters = {
            "attempt_key": key,
            "attempt_id": attempt_id,
            "failure": failure,
            "outcome": outcome,
        }
        try:
            with _database().transaction() as transaction:
                updated = transaction.execute(_RECORD_OUTCOME_SQL, parameters)
        except Exception as exc:
            raise PaidAttemptError("Recording a paid outcome failed") from exc
        return bool(updated)
    try:
        with Session(engine) as session:
            result = session.execute(
                update(PaidAttemptRow)
                .where(
                    col(PaidAttemptRow.attempt_key) == key,
                    col(PaidAttemptRow.attempt_id) == attempt_id,
                )
                .values(failure=failure, outcome=outcome)
            )
            session.commit()
            return bool(result.rowcount)  # type: ignore[attr-defined]
    except Exception as exc:
        raise PaidAttemptError("Recording a paid outcome failed") from exc


def clear_attempt(attempt: str, attempt_id: str) -> bool:
    key = attempt_key_for(attempt)
    if _is_data_api_runtime():
        parameters = {"attempt_key": key, "attempt_id": attempt_id}
        try:
            with _database().transaction() as transaction:
                cleared = transaction.execute(_CLEAR_SQL, parameters)
        except Exception as exc:
            raise PaidAttemptError("Clearing a paid attempt failed") from exc
        return bool(cleared)
    try:
        with Session(engine) as session:
            result = session.execute(
                delete(PaidAttemptRow).where(
                    col(PaidAttemptRow.attempt_key) == key,
                    col(PaidAttemptRow.attempt_id) == attempt_id,
                )
            )
            session.commit()
            return bool(result.rowcount)  # type: ignore[attr-defined]
    except Exception as exc:
        raise PaidAttemptError("Clearing a paid attempt failed") from exc


def read_replies(attempt: str) -> dict[str, str]:
    key = attempt_key_for(attempt)
    if _is_data_api_runtime():
        try:
            with _database().transaction() as transaction:
                rows = transaction.query(_SELECT_REPLIES_SQL, {"attempt_key": key})
        except PaidAttemptError:
            raise
        except Exception as exc:
            raise PaidAttemptError("Paid reply lookup failed") from exc
        return _data_api_replies(rows)
    try:
        with Session(engine) as session:
            reply_rows = session.scalars(
                select(PaidReplyRow).where(col(PaidReplyRow.attempt_key) == key)
            ).all()
            return {row.fingerprint: row.reply for row in reply_rows}
    except Exception as exc:
        raise PaidAttemptError("Paid reply lookup failed") from exc


def keep_reply(attempt: str, fingerprint: str, reply: str) -> None:
    key = attempt_key_for(attempt)
    now = _utc_now()
    if _is_data_api_runtime():
        cutoff = (datetime.now(UTC) - timedelta(seconds=STALE_SECONDS)).isoformat()
        parameters = {
            "attempt_key": key,
            "fingerprint": fingerprint,
            "reply": reply,
            "created_at": datetime.now(UTC).isoformat(),
        }
        try:
            with _database().transaction() as transaction:
                transaction.execute(_DELETE_STALE_REPLIES_SQL, {"cutoff": cutoff})
                transaction.execute(_KEEP_REPLY_SQL, parameters)
        except Exception as exc:
            raise PaidAttemptError("Keeping a paid reply failed") from exc
        return
    try:
        with Session(engine) as session:
            session.execute(
                delete(PaidReplyRow).where(
                    col(PaidReplyRow.created_at) < now - timedelta(seconds=STALE_SECONDS)
                )
            )
            session.merge(
                PaidReplyRow(
                    attempt_key=key,
                    fingerprint=fingerprint,
                    reply=reply,
                    created_at=now,
                )
            )
            session.commit()
    except Exception as exc:
        raise PaidAttemptError("Keeping a paid reply failed") from exc


def forget_replies(attempt: str) -> None:
    key = attempt_key_for(attempt)
    if _is_data_api_runtime():
        try:
            with _database().transaction() as transaction:
                transaction.execute(_FORGET_REPLIES_SQL, {"attempt_key": key})
        except Exception as exc:
            raise PaidAttemptError("Forgetting paid replies failed") from exc
        return
    try:
        with Session(engine) as session:
            session.execute(
                delete(PaidReplyRow).where(col(PaidReplyRow.attempt_key) == key)
            )
            session.commit()
    except Exception as exc:
        raise PaidAttemptError("Forgetting paid replies failed") from exc
