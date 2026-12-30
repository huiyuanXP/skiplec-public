"""RDS Data API token-ledger operations for the AWS runtime."""

from __future__ import annotations

import json
import os
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from decimal import Decimal
from functools import cache
from typing import Any, Literal
from uuid import uuid4

import boto3  # type: ignore[import-untyped]

from app.billing.usage_record import LedgerAccountMissing, Reservation, UsageRecord
from app.persistence.data_api import DataApiDatabase
from app.shared.logger import get_logger

logger = get_logger(__name__)


class TokenLedgerError(RuntimeError):
    """A token-ledger operation failed."""


@dataclass(frozen=True)
class TokenTransactionRecord:
    id: str
    amount: float
    transaction_type: str
    description: str | None
    created_at: datetime
    stripe_payment_id: str | None = None
    model: str | None = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None


@dataclass(frozen=True)
class UsageAggregateRecord:
    """One usage bucket aggregated from usage events."""

    key: str
    cost: float
    tokens: int | None
    count: int


_SELECT_BALANCE_SQL = """
SELECT balance
FROM users
WHERE clerk_issuer = :issuer
  AND clerk_subject = :subject
FOR UPDATE
""".strip()

_UPDATE_BALANCE_SQL = """
UPDATE users
SET balance = balance - :amount,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_issuer = :issuer
  AND clerk_subject = :subject
RETURNING balance
""".strip()

_CREDIT_BALANCE_SQL = """
UPDATE users
SET balance = balance + :amount,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_issuer = :issuer
  AND clerk_subject = :subject
RETURNING balance
""".strip()

_INSERT_TRANSACTION_SQL = """
INSERT INTO token_transactions (
    id,
    user_id,
    amount,
    transaction_type,
    grant_key,
    provider_reference,
    metadata
)
SELECT :id, users.id, :amount, :transaction_type, :grant_key, :provider_reference, CAST(:metadata AS jsonb)
FROM users
WHERE users.clerk_issuer = :issuer
  AND users.clerk_subject = :subject
""".strip()

_CHECK_EXISTING_TRANSACTION_SQL = """
SELECT id
FROM token_transactions
WHERE grant_key = :grant_key
   OR provider_reference = :provider_reference
LIMIT 1
""".strip()

_CHECK_GRANT_KEY_SQL = """
SELECT id
FROM token_transactions
WHERE grant_key = :grant_key
LIMIT 1
""".strip()

_SELECT_EXPIRED_RESERVATIONS_SQL = """
SELECT tt.grant_key, tt.metadata, u.clerk_subject
FROM token_transactions tt
JOIN users u ON tt.user_id = u.id
WHERE u.clerk_issuer = :issuer
  AND tt.transaction_type = :reserve_transaction_type
  AND tt.created_at < (CAST(:cutoff AS timestamp) AT TIME ZONE 'UTC')
ORDER BY tt.created_at ASC
LIMIT :limit
""".strip()

_SELECT_GRANT_ROW_SQL = """
SELECT tt.id, tt.amount, tt.transaction_type, tt.metadata
FROM token_transactions tt
JOIN users u ON tt.user_id = u.id
WHERE u.clerk_issuer = :issuer
  AND u.clerk_subject = :subject
  AND tt.grant_key = :grant_key
LIMIT 1
FOR UPDATE
""".strip()

_SETTLE_GRANT_ROW_SQL = """
UPDATE token_transactions tt
SET amount = :amount,
    transaction_type = :transaction_type,
    metadata = CAST(:metadata AS jsonb)
FROM users u
WHERE tt.user_id = u.id
  AND u.clerk_issuer = :issuer
  AND u.clerk_subject = :subject
  AND tt.grant_key = :grant_key
""".strip()

_DELETE_GRANT_ROW_SQL = """
DELETE FROM token_transactions tt
USING users u
WHERE tt.user_id = u.id
  AND u.clerk_issuer = :issuer
  AND u.clerk_subject = :subject
  AND tt.grant_key = :grant_key
""".strip()

_SELECT_GRANT_ACCOUNT_SQL = """
SELECT u.clerk_subject
FROM token_transactions tt
JOIN users u ON tt.user_id = u.id
WHERE u.clerk_issuer = :issuer
  AND tt.grant_key = :grant_key
LIMIT 1
""".strip()

_SELECT_USAGE_EVENT_SQL = """
SELECT status, amount
FROM usage_events
WHERE call_id = CAST(:call_id AS text)
FOR UPDATE
""".strip()

# Text values are cast because the Data API types a UUID-shaped string (a task id) as uuid.
_UPSERT_USAGE_EVENT_SQL = """
INSERT INTO usage_events (
    call_id, clerk_user_id, purpose, plugin, provider, endpoint, capability, model, task_id, unit, quantity,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, amount, status, estimated
)
VALUES (
    CAST(:call_id AS text), CAST(:clerk_user_id AS text), CAST(:purpose AS text), CAST(:plugin AS text),
    CAST(:provider AS text), CAST(:endpoint AS text), CAST(:capability AS text), CAST(:model AS text), CAST(:task_id AS text),
    CAST(:unit AS text), :quantity, :input_tokens, :output_tokens, :cache_read_tokens, :cache_write_tokens,
    :amount, CAST(:status AS text), :estimated
)
ON CONFLICT (call_id) DO UPDATE SET
    quantity = EXCLUDED.quantity,
    input_tokens = EXCLUDED.input_tokens,
    output_tokens = EXCLUDED.output_tokens,
    cache_read_tokens = EXCLUDED.cache_read_tokens,
    cache_write_tokens = EXCLUDED.cache_write_tokens,
    amount = EXCLUDED.amount,
    status = EXCLUDED.status,
    estimated = EXCLUDED.estimated
""".strip()

_LIST_TRANSACTIONS_SQL = """
SELECT
    tt.id,
    tt.amount,
    tt.transaction_type,
    tt.grant_key,
    tt.provider_reference,
    tt.metadata,
    tt.created_at
FROM token_transactions tt
JOIN users u ON tt.user_id = u.id
WHERE u.clerk_issuer = :issuer
  AND u.clerk_subject = :subject
  {filters}
ORDER BY tt.created_at DESC, tt.id DESC
LIMIT :limit OFFSET :offset
""".strip()

_COUNT_TRANSACTIONS_SQL = """
SELECT COUNT(*) AS total
FROM token_transactions tt
JOIN users u ON tt.user_id = u.id
WHERE u.clerk_issuer = :issuer
  AND u.clerk_subject = :subject
  {filters}
""".strip()

_AGGREGATE_USAGE_SQL = """
SELECT
    {bucket} AS bucket,
    SUM(amount) AS cost,
    SUM(
        CASE
            WHEN input_tokens IS NOT NULL
              OR output_tokens IS NOT NULL
              OR cache_read_tokens IS NOT NULL
              OR cache_write_tokens IS NOT NULL
            THEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
               + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)
        END
    ) AS tokens,
    COUNT(*) AS total
FROM usage_events
WHERE clerk_user_id = CAST(:subject AS text)
  AND created_at >= (CAST(:since AS timestamp) AT TIME ZONE 'UTC')
GROUP BY 1
""".strip()

_KIND_FILTERS: dict[str, str] = {
    "all": "",
    "charge": "AND tt.amount < 0",
    "credit": "AND tt.amount > 0",
}

_USAGE_BUCKETS: dict[str, str] = {
    "day": "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')",
    "model": "model",
    "purpose": "purpose",
    "plugin": "plugin",
    "provider": "provider",
    "capability": "capability",
}


def _history_filters(
    kind: Literal["all", "charge", "credit"],
    transaction_type: str | None,
    model: str | None,
) -> tuple[str, dict[str, str]]:
    """SQL fragment and parameters narrowing one account's ledger rows."""
    clauses = [_KIND_FILTERS[kind]]
    parameters: dict[str, str] = {}
    if transaction_type is not None:
        clauses.append("AND tt.transaction_type = CAST(:transaction_type AS text)")
        parameters["transaction_type"] = transaction_type
    if model is not None:
        clauses.append("AND COALESCE(tt.metadata->>'model', '') = CAST(:model AS text)")
        parameters["model"] = model
    return " ".join(clause for clause in clauses if clause), parameters


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise TokenLedgerError(f"{name} is required")
    return value


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


def _parse_datetime(value: object) -> datetime:
    if isinstance(value, datetime):
        return value.replace(tzinfo=None) if value.tzinfo is not None else value
    if isinstance(value, str):
        normalized = value.strip()
        if normalized.endswith("Z"):
            normalized = normalized[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(normalized)
        except ValueError:
            return datetime.now(timezone.utc).replace(tzinfo=None)
        if parsed.tzinfo is not None:
            return parsed.astimezone(timezone.utc).replace(tzinfo=None)
        return parsed
    return datetime.now(timezone.utc).replace(tzinfo=None)


def reserve_usage(
    *,
    issuer: str,
    subject: str,
    amount: Decimal,
    transaction_type: str,
    metadata: dict,
    idempotency_key: str,
) -> bool:
    """Hold an amount from the balance atomically, requiring sufficient balance.

    False when the account is missing or cannot cover it. An existing row with the
    idempotency key counts as already held.
    """
    if amount < 0 or not idempotency_key:
        raise TokenLedgerError("A reservation requires a non-negative amount and an idempotency key")
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_SELECT_BALANCE_SQL, {"issuer": issuer, "subject": subject})
            if not rows:
                return False
            if transaction.query(_CHECK_GRANT_KEY_SQL, {"grant_key": idempotency_key}):
                return True
            if Decimal(str(rows[0]["balance"])) < amount:
                return False
            if not amount:
                return True
            if len(transaction.query(_UPDATE_BALANCE_SQL, {"issuer": issuer, "subject": subject, "amount": amount})) != 1:
                raise TokenLedgerError("Token balance update returned no row")
            transaction.execute(
                _INSERT_TRANSACTION_SQL,
                {
                    "id": str(uuid4()),
                    "issuer": issuer,
                    "subject": subject,
                    "amount": -amount,
                    "transaction_type": transaction_type,
                    "grant_key": idempotency_key,
                    "provider_reference": None,
                    "metadata": json.dumps(metadata, separators=(",", ":"), allow_nan=False),
                },
            )
            return True
    except TokenLedgerError:
        raise
    except Exception as exc:
        raise TokenLedgerError("Token ledger reservation failed") from exc


def release_reservation(*, issuer: str, idempotency_key: str) -> None:
    """Return a hold to its account and delete the row."""
    try:
        with _database().transaction() as transaction:
            holders = transaction.query(
                _SELECT_GRANT_ACCOUNT_SQL, {"issuer": issuer, "grant_key": idempotency_key}
            )
            if not holders:
                return
            account = {"issuer": issuer, "subject": str(holders[0]["clerk_subject"])}
            grant = {**account, "grant_key": idempotency_key}
            transaction.query(_SELECT_BALANCE_SQL, account)
            rows = transaction.query(_SELECT_GRANT_ROW_SQL, grant)
            # A reclaim may have settled the hold; only a row still reserved is refunded.
            if not rows or not str(rows[0]["transaction_type"]).endswith("_reserve"):
                return
            transaction.query(_UPDATE_BALANCE_SQL, {**account, "amount": Decimal(str(rows[0]["amount"]))})
            transaction.execute(_DELETE_GRANT_ROW_SQL, grant)
    except Exception as exc:
        raise TokenLedgerError("Releasing a token reservation failed") from exc


def record_usage(
    *,
    issuer: str,
    record: UsageRecord,
    ledger_key: str,
    transaction_type: str,
    metadata: dict,
) -> Decimal:
    """Write one metered call's event, ledger row and balance change in one transaction.

    Returns the amount the call is charged; see ``TokenService.record_usage``.
    """
    if record.amount < 0:
        raise TokenLedgerError("Usage amount cannot be negative")
    subject = record.clerk_user_id
    account = {"issuer": issuer, "subject": subject}
    grant = {**account, "grant_key": ledger_key}
    try:
        with _database().transaction() as transaction:
            # The account row lock serializes concurrent writes of one user's calls.
            balance_rows = transaction.query(_SELECT_BALANCE_SQL, account)
            events = transaction.query(_SELECT_USAGE_EVENT_SQL, {"call_id": record.call_id})
            if events:
                recorded = Decimal(str(events[0]["amount"]))
                if not record.supersedes(str(events[0]["status"]), recorded):
                    return recorded
            rows = transaction.query(_SELECT_GRANT_ROW_SQL, grant)
            delta = record.amount - (-Decimal(str(rows[0]["amount"])) if rows else Decimal(0))
            if delta:
                if not balance_rows:
                    raise LedgerAccountMissing(f"No account to debit for call {record.call_id}")
                if len(transaction.query(_UPDATE_BALANCE_SQL, {**account, "amount": delta})) != 1:
                    raise TokenLedgerError("Token balance update returned no row")
            if not record.amount:
                if rows:
                    transaction.execute(_DELETE_GRANT_ROW_SQL, grant)
            else:
                row = {
                    **grant,
                    "amount": -record.amount,
                    "transaction_type": transaction_type,
                    "metadata": json.dumps(metadata, separators=(",", ":"), allow_nan=False),
                }
                if rows:
                    if transaction.execute(_SETTLE_GRANT_ROW_SQL, row) != 1:
                        raise TokenLedgerError("Settled reservation row was not updated")
                else:
                    transaction.execute(
                        _INSERT_TRANSACTION_SQL, {**row, "id": str(uuid4()), "provider_reference": None}
                    )
            transaction.execute(_UPSERT_USAGE_EVENT_SQL, asdict(record))
            return record.amount
    except (TokenLedgerError, LedgerAccountMissing):
        raise
    except Exception as exc:
        raise TokenLedgerError("Recording token usage failed") from exc


def _decode_metadata(value: object) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except Exception:
            return {}
        return decoded if isinstance(decoded, dict) else {}
    return {}


def list_expired_reservations(
    *,
    issuer: str,
    cutoff: datetime,
    reserve_transaction_type: str,
    limit: int = 500,
) -> list[Reservation]:
    """List reserve rows older than ``cutoff`` with what the reserving call stored."""
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _SELECT_EXPIRED_RESERVATIONS_SQL,
                {
                    "issuer": issuer,
                    "reserve_transaction_type": reserve_transaction_type,
                    "cutoff": cutoff.strftime("%Y-%m-%dT%H:%M:%S"),
                    "limit": limit,
                },
            )
    except Exception as exc:
        raise TokenLedgerError("Listing expired reservations failed") from exc

    records: list[Reservation] = []
    for row in rows:
        grant_key = str(row.get("grant_key") or "")
        subject = str(row.get("clerk_subject") or "")
        if not grant_key or not subject:
            continue
        metadata = _decode_metadata(row.get("metadata"))
        model = metadata.get("model")
        records.append(
            Reservation(
                clerk_user_id=subject,
                ledger_key=grant_key,
                model=model if isinstance(model, str) else "",
                metadata=metadata,
            )
        )
    return records


def credit_tokens(
    *,
    issuer: str,
    subject: str,
    amount: Decimal,
    transaction_type: str = "stripe_payment",
    provider_reference: str | None = None,
    grant_key: str | None = None,
    metadata: dict | None = None,
) -> Decimal | None:
    """Add tokens to user's balance and record one ledger entry atomically.

    Guarantees idempotency via provider_reference / grant_key check.
    Returns the new balance, or None when the account does not exist.
    """
    if amount <= 0:
        raise TokenLedgerError("Credit amount must be positive")
    effective_grant_key = grant_key or (f"provider:{provider_reference}" if provider_reference else None)
    try:
        with _database().transaction() as transaction:
            if effective_grant_key or provider_reference:
                existing = transaction.query(
                    _CHECK_EXISTING_TRANSACTION_SQL,
                    {
                        "grant_key": effective_grant_key or "",
                        "provider_reference": provider_reference or "",
                    },
                )
                if existing:
                    rows = transaction.query(
                        _SELECT_BALANCE_SQL,
                        {"issuer": issuer, "subject": subject},
                    )
                    return Decimal(str(rows[0]["balance"])) if rows else None

            rows = transaction.query(
                _SELECT_BALANCE_SQL,
                {"issuer": issuer, "subject": subject},
            )
            if not rows:
                return None

            updated = transaction.query(
                _CREDIT_BALANCE_SQL,
                {
                    "issuer": issuer,
                    "subject": subject,
                    "amount": amount,
                },
            )
            if len(updated) != 1:
                raise TokenLedgerError("Token balance update returned no row")

            transaction.execute(
                _INSERT_TRANSACTION_SQL,
                {
                    "id": str(uuid4()),
                    "issuer": issuer,
                    "subject": subject,
                    "amount": amount,
                    "transaction_type": transaction_type,
                    "grant_key": effective_grant_key,
                    "provider_reference": provider_reference,
                    "metadata": json.dumps(metadata or {}, separators=(",", ":"), allow_nan=False),
                },
            )
            balance = updated[0].get("balance")
            return Decimal(str(balance)) if balance is not None else None
    except TokenLedgerError:
        raise
    except Exception as exc:
        raise TokenLedgerError("Token ledger credit failed") from exc


def list_transactions(
    *,
    issuer: str,
    subject: str,
    limit: int = 50,
    offset: int = 0,
    kind: Literal["all", "charge", "credit"] = "all",
    transaction_type: str | None = None,
    model: str | None = None,
) -> tuple[list[TokenTransactionRecord], int]:
    """List one page of an account's ledger rows together with the filtered total."""
    filter_sql, filter_parameters = _history_filters(kind, transaction_type, model)
    parameters: dict[str, object] = {
        "issuer": issuer,
        "subject": subject,
        **filter_parameters,
    }
    try:
        with _database().transaction() as transaction:
            counted = transaction.query(
                _COUNT_TRANSACTIONS_SQL.format(filters=filter_sql),
                parameters,
            )
            rows = transaction.query(
                _LIST_TRANSACTIONS_SQL.format(filters=filter_sql),
                {**parameters, "limit": limit, "offset": offset},
            )
    except Exception as exc:
        raise TokenLedgerError("Listing token transactions failed") from exc

    total = int(counted[0]["total"]) if counted else 0
    records: list[TokenTransactionRecord] = []
    for row in rows:
        meta = row.get("metadata") or {}
        if isinstance(meta, str):
            try:
                meta = json.loads(meta)
            except Exception:
                meta = {}
        records.append(
            TokenTransactionRecord(
                id=str(row["id"]),
                amount=float(row["amount"]),
                transaction_type=str(row["transaction_type"]),
                description=meta.get("description"),
                created_at=_parse_datetime(row.get("created_at")),
                stripe_payment_id=row.get("provider_reference"),
                model=meta.get("model"),
                prompt_tokens=meta.get("prompt_tokens"),
                completion_tokens=meta.get("completion_tokens"),
            )
        )
    return records, total


def aggregate_usage(
    *,
    subject: str,
    since: datetime,
    dimension: Literal["day", "model", "purpose", "plugin", "provider", "capability"],
) -> list[UsageAggregateRecord]:
    """Aggregate an account's metered calls since ``since`` along one dimension."""
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _AGGREGATE_USAGE_SQL.format(bucket=_USAGE_BUCKETS[dimension]),
                {"subject": subject, "since": since.strftime("%Y-%m-%dT%H:%M:%S")},
            )
    except Exception as exc:
        raise TokenLedgerError("Aggregating token usage failed") from exc

    records: list[UsageAggregateRecord] = []
    for row in rows:
        raw_tokens = row.get("tokens")
        records.append(
            UsageAggregateRecord(
                key=str(row.get("bucket") or ""),
                cost=float(row["cost"] or 0),
                tokens=None if raw_tokens is None else int(raw_tokens),
                count=int(row["total"] or 0),
            )
        )
    return records
