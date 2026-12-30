"""Read-only legacy storage namespace lookup for account recovery."""

from __future__ import annotations

import os
from dataclasses import dataclass
from functools import cache

import boto3  # type: ignore[import-untyped]

from app.persistence.data_api import DataApiDatabase


@dataclass(frozen=True)
class LegacyNamespace:
    owner_key: str
    namespace: str


class LegacyNamespaceError(RuntimeError):
    """Legacy namespace lookup could not complete safely."""


_CLAIM_SQL = """
SELECT
    claim.legacy_storage_owner_key,
    claim.legacy_namespace
FROM legacy_recovery_claims claim
JOIN users account ON account.id = claim.claimed_by_user_id
WHERE account.clerk_subject = :subject
  AND claim.claim_status = 'claimed'
""".strip()


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise LegacyNamespaceError(f"{name} is required")
    return value


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


def find_claimed_legacy_namespace(clerk_subject: str) -> LegacyNamespace | None:
    """Return the claimed legacy namespace for a Clerk subject, if any."""
    if not clerk_subject or clerk_subject != clerk_subject.strip():
        return None
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_CLAIM_SQL, {"subject": clerk_subject})
    except Exception as exc:
        raise LegacyNamespaceError("Legacy namespace lookup failed") from exc
    if not rows:
        return None
    if len(rows) != 1:
        raise LegacyNamespaceError("Legacy namespace lookup returned more than one claim")
    row = rows[0]
    owner_key = row.get("legacy_storage_owner_key")
    namespace = row.get("legacy_namespace")
    if not isinstance(owner_key, str) or not owner_key.strip():
        raise LegacyNamespaceError("Legacy namespace owner key is invalid")
    if not isinstance(namespace, str) or not namespace.strip():
        raise LegacyNamespaceError("Legacy namespace is invalid")
    return LegacyNamespace(owner_key=owner_key.strip(), namespace=namespace.strip())

# Legacy namespace read path is intentionally read-only.
