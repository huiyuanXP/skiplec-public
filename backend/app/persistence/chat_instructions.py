"""RDS Data API repository for per-user chat instructions."""

from __future__ import annotations

import os
from datetime import UTC, datetime
from functools import cache

import boto3  # type: ignore[import-untyped]

from app.persistence.data_api import DataApiDatabase


class ChatInstructionsStoreError(RuntimeError):
    """A chat instruction persistence operation failed."""


_SELECT_SQL = """
SELECT instruction
FROM chat_user_instructions
WHERE clerk_user_id = CAST(:clerk_user_id AS text)
""".strip()

_UPSERT_SQL = """
INSERT INTO chat_user_instructions (clerk_user_id, instruction, updated_at)
VALUES (CAST(:clerk_user_id AS text), CAST(:instruction AS text), CAST(:updated_at AS timestamptz))
ON CONFLICT (clerk_user_id) DO UPDATE
SET instruction = EXCLUDED.instruction,
    updated_at = EXCLUDED.updated_at
RETURNING instruction
""".strip()

_DELETE_SQL = """
DELETE FROM chat_user_instructions
WHERE clerk_user_id = CAST(:clerk_user_id AS text)
""".strip()


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise ChatInstructionsStoreError(f"{name} is required")
    return value


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


def _timestamp(value: datetime) -> str:
    return value.replace(tzinfo=UTC).isoformat()


def get_user_instruction(clerk_user_id: str) -> str | None:
    """Return the stored instruction for `clerk_user_id`, or None when the user has none."""
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_SELECT_SQL, {"clerk_user_id": clerk_user_id})
    except Exception as exc:
        raise ChatInstructionsStoreError("Chat instruction lookup failed") from exc
    if not rows:
        return None
    try:
        return str(rows[0]["instruction"])
    except (KeyError, TypeError, ValueError) as exc:
        raise ChatInstructionsStoreError("RDS Data API returned an invalid chat instruction") from exc


def set_user_instruction(clerk_user_id: str, instruction: str) -> str:
    """Insert or replace the stored instruction and return it."""
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _UPSERT_SQL,
                {
                    "clerk_user_id": clerk_user_id,
                    "instruction": instruction,
                    "updated_at": _timestamp(datetime.now(UTC)),
                },
            )
    except Exception as exc:
        raise ChatInstructionsStoreError("Saving a chat instruction failed") from exc
    if len(rows) != 1:
        raise ChatInstructionsStoreError("Saving a chat instruction returned an unexpected row count")
    try:
        return str(rows[0]["instruction"])
    except (KeyError, TypeError, ValueError) as exc:
        raise ChatInstructionsStoreError("RDS Data API returned an invalid chat instruction") from exc


def delete_user_instruction(clerk_user_id: str) -> None:
    """Remove the stored instruction for `clerk_user_id`; absent rows are a no-op."""
    try:
        with _database().transaction() as transaction:
            transaction.execute(_DELETE_SQL, {"clerk_user_id": clerk_user_id})
    except Exception as exc:
        raise ChatInstructionsStoreError("Deleting a chat instruction failed") from exc
