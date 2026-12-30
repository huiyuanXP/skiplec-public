"""RDS Data API repository for the single platform provider configuration row."""

from __future__ import annotations

import json
import os
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from functools import cache

import boto3  # type: ignore[import-untyped]

from app.persistence.data_api import DataApiDatabase


class PlatformProviderConfigError(RuntimeError):
    """A platform provider-config persistence operation failed."""


@dataclass(frozen=True)
class PlatformProviderConfigRecord:
    id: int
    driver: str
    base_url: str
    models_url: str
    api_key: str
    default_model: str
    model_ids: list[str]
    max_output_tokens: int
    updated_at: datetime


_COLUMNS = """
id,
driver,
base_url,
models_url,
api_key,
default_model,
model_ids,
max_output_tokens,
updated_at
""".strip()

_SELECT_SQL = f"""
SELECT {_COLUMNS}
FROM platform_provider_config
WHERE id = 1
""".strip()

_SELECT_FOR_UPDATE_SQL = _SELECT_SQL + " FOR UPDATE"

_INSERT_IF_ABSENT_SQL = """
INSERT INTO platform_provider_config
    (id, driver, base_url, models_url, api_key, default_model, model_ids, max_output_tokens, updated_at)
VALUES
    (1, :driver, :base_url, :models_url, :api_key, :default_model, CAST(:model_ids AS jsonb),
     :max_output_tokens, CURRENT_TIMESTAMP)
ON CONFLICT (id) DO NOTHING
""".strip()

_UPDATE_SQL = f"""
UPDATE platform_provider_config SET
    driver = :driver,
    base_url = :base_url,
    models_url = :models_url,
    api_key = :api_key,
    default_model = :default_model,
    model_ids = CAST(:model_ids AS jsonb),
    max_output_tokens = :max_output_tokens,
    updated_at = CURRENT_TIMESTAMP
WHERE id = 1
RETURNING {_COLUMNS}
""".strip()

def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise PlatformProviderConfigError(f"{name} is required")
    return value


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


def _record(row: dict) -> PlatformProviderConfigRecord:
    try:
        raw_ids = row.get("model_ids")
        if isinstance(raw_ids, str):
            raw_ids = json.loads(raw_ids)
        model_ids = [str(model) for model in raw_ids] if isinstance(raw_ids, list) else []
        return PlatformProviderConfigRecord(
            id=int(row["id"]),
            driver=str(row.get("driver") or "openai_chat"),
            base_url=str(row["base_url"]),
            models_url=str(row["models_url"]),
            api_key=str(row["api_key"]),
            default_model=str(row["default_model"]),
            model_ids=model_ids,
            max_output_tokens=int(row.get("max_output_tokens") or 32768),
            updated_at=row["updated_at"],
        )
    except (KeyError, TypeError, ValueError):
        raise PlatformProviderConfigError("RDS Data API returned an invalid platform provider config") from None


def read_platform_config() -> PlatformProviderConfigRecord | None:
    """The stored platform row, or None before the administrator's first save."""
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_SELECT_SQL, {})
    except Exception as exc:
        raise PlatformProviderConfigError("Reading platform provider config failed") from exc
    if not rows:
        return None
    return _record(rows[0])


def upsert_platform_config(
    *,
    driver: str = "openai_chat",
    base_url: str,
    models_url: str,
    api_key: str | None,
    default_model: str,
    model_ids: list[str],
    max_output_tokens: int | None = None,
    on_stored_row: Callable[[str, str], None] | None = None,
) -> PlatformProviderConfigRecord:
    """Write the platform row; `api_key=None` keeps the stored key.

    The read, the caller's stored-row check and the write share one row-locked
    transaction, and a lost first-insert race re-reads the winner before the check,
    so an omitted key can never silently bind the winner's credential to a new origin.
    """
    parameters = {
        "driver": driver[:32],
        "base_url": base_url[:512],
        "models_url": models_url[:512],
        "default_model": default_model[:256],
        "model_ids": json.dumps([model.strip() for model in model_ids if model.strip()], separators=(",", ":")),
        "max_output_tokens": max_output_tokens if max_output_tokens is not None else 32768,
    }
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_SELECT_FOR_UPDATE_SQL, {})
            if not rows:
                transaction.execute(
                    _INSERT_IF_ABSENT_SQL,
                    {**parameters, "api_key": (api_key or "").strip()},
                )
                rows = transaction.query(_SELECT_FOR_UPDATE_SQL, {})
            stored = _record(rows[0])
            if on_stored_row is not None:
                on_stored_row(stored.base_url, stored.api_key)
            resolved_api_key = (api_key or "").strip() if api_key is not None else stored.api_key
            resolved_max_output_tokens = (
                max_output_tokens if max_output_tokens is not None else stored.max_output_tokens
            )
            rows = transaction.query(
                _UPDATE_SQL,
                {
                    **parameters,
                    "api_key": resolved_api_key,
                    "max_output_tokens": resolved_max_output_tokens,
                },
            )
    except PlatformProviderConfigError:
        raise
    except ValueError:
        # A rejected stored-row check (e.g. the key/origin binding) is a client error,
        # not a persistence failure; the transaction already rolled back.
        raise
    except Exception as exc:
        raise PlatformProviderConfigError("Upserting platform provider config failed") from exc
    if len(rows) != 1:
        raise PlatformProviderConfigError("Upserting platform provider config returned no row")
    return _record(rows[0])
