"""RDS Data API repository for agent profiles, provider settings and purpose defaults."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import cache

import boto3  # type: ignore[import-untyped]

from app.persistence.data_api import DataApiDatabase


class AgentProfilesStoreError(RuntimeError):
    """An agent-profile persistence operation failed."""


@dataclass(frozen=True)
class AgentProfileRecord:
    clerk_user_id: str
    profile_id: str
    name: str
    provider_id: str
    endpoint_id: str
    model: str
    mode: str
    thinking: str
    system_prompt: str
    updated_at: datetime


@dataclass(frozen=True)
class ProviderSettingsRecord:
    clerk_user_id: str
    provider_id: str
    enabled: bool
    hidden_models: list[str]
    additional_models: list[str]
    updated_at: datetime


@dataclass(frozen=True)
class PurposeDefaultRecord:
    clerk_user_id: str
    purpose: str
    profile_id: str | None
    updated_at: datetime


_PROFILE_COLUMNS = """
clerk_user_id,
profile_id,
name,
provider_id,
endpoint_id,
model,
mode,
thinking,
system_prompt,
updated_at
""".strip()

_SETTINGS_COLUMNS = """
clerk_user_id,
provider_id,
enabled,
hidden_models,
additional_models,
updated_at
""".strip()

_DEFAULT_COLUMNS = "clerk_user_id, purpose, profile_id, updated_at"

_LIST_PROFILES_SQL = f"""
SELECT {_PROFILE_COLUMNS}
FROM agent_profiles
WHERE clerk_user_id = :clerk_user_id
ORDER BY name ASC, profile_id ASC
""".strip()

_GET_PROFILE_SQL = f"""
SELECT {_PROFILE_COLUMNS}
FROM agent_profiles
WHERE clerk_user_id = :clerk_user_id
  AND profile_id = :profile_id
""".strip()

_INSERT_PROFILE_SQL = """
INSERT INTO agent_profiles (
    clerk_user_id,
    profile_id,
    name,
    provider_id,
    endpoint_id,
    model,
    mode,
    thinking,
    system_prompt,
    updated_at
) VALUES (
    :clerk_user_id,
    :profile_id,
    :name,
    :provider_id,
    :endpoint_id,
    :model,
    :mode,
    :thinking,
    :system_prompt,
    CURRENT_TIMESTAMP
)
""".strip()

_UPDATE_PROFILE_SQL = """
UPDATE agent_profiles
SET name = :name,
    provider_id = :provider_id,
    endpoint_id = :endpoint_id,
    model = :model,
    mode = :mode,
    thinking = :thinking,
    system_prompt = :system_prompt,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_user_id = :clerk_user_id
  AND profile_id = :profile_id
RETURNING profile_id
""".strip()

_CLEAR_PROFILE_REFERENCES_SQL = """
UPDATE purpose_defaults
SET profile_id = NULL,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_user_id = :clerk_user_id
  AND profile_id = :profile_id
""".strip()

_DELETE_PROFILE_SQL = """
DELETE FROM agent_profiles
WHERE clerk_user_id = :clerk_user_id
  AND profile_id = :profile_id
RETURNING profile_id
""".strip()

_LIST_PROVIDER_SETTINGS_SQL = f"""
SELECT {_SETTINGS_COLUMNS}
FROM agent_provider_settings
WHERE clerk_user_id = :clerk_user_id
ORDER BY provider_id ASC
""".strip()

_UPSERT_PROVIDER_SETTINGS_SQL = """
INSERT INTO agent_provider_settings (
    clerk_user_id,
    provider_id,
    enabled,
    hidden_models,
    additional_models,
    updated_at
) VALUES (
    :clerk_user_id,
    :provider_id,
    :enabled,
    CAST(:hidden_models AS jsonb),
    CAST(:additional_models AS jsonb),
    CURRENT_TIMESTAMP
)
ON CONFLICT (clerk_user_id, provider_id) DO UPDATE
SET enabled = EXCLUDED.enabled,
    hidden_models = EXCLUDED.hidden_models,
    additional_models = EXCLUDED.additional_models,
    updated_at = CURRENT_TIMESTAMP
""".strip()

_LIST_PURPOSE_DEFAULTS_SQL = f"""
SELECT {_DEFAULT_COLUMNS}
FROM purpose_defaults
WHERE clerk_user_id = :clerk_user_id
ORDER BY purpose ASC
""".strip()

_SAVE_PURPOSE_DEFAULT_SQL = """
INSERT INTO purpose_defaults (clerk_user_id, purpose, profile_id, updated_at)
VALUES (:clerk_user_id, :purpose, :profile_id, CURRENT_TIMESTAMP)
ON CONFLICT (clerk_user_id, purpose) DO UPDATE
SET profile_id = EXCLUDED.profile_id,
    updated_at = CURRENT_TIMESTAMP
""".strip()

_SEED_PURPOSE_DEFAULT_SQL = """
INSERT INTO purpose_defaults (clerk_user_id, purpose, profile_id, updated_at)
VALUES (:clerk_user_id, :purpose, :profile_id, CURRENT_TIMESTAMP)
ON CONFLICT (clerk_user_id, purpose) DO NOTHING
""".strip()


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise AgentProfilesStoreError(f"{name} is required")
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
            parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)
        return parsed
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _parse_string_list(value: object) -> list[str]:
    if isinstance(value, list):
        return [str(item) for item in value if item]
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except Exception:
            return []
        if isinstance(parsed, list):
            return [str(item) for item in parsed if item]
    return []


def _encode_string_list(values: list[str]) -> str:
    return json.dumps([str(item) for item in values if item], separators=(",", ":"), allow_nan=False)


def _profile_record(row: dict) -> AgentProfileRecord:
    try:
        return AgentProfileRecord(
            clerk_user_id=str(row["clerk_user_id"]),
            profile_id=str(row["profile_id"]),
            name=str(row["name"]),
            provider_id=str(row["provider_id"]),
            endpoint_id=str(row.get("endpoint_id") or ""),
            model=str(row["model"]),
            mode=str(row.get("mode") or ""),
            thinking=str(row.get("thinking") or ""),
            system_prompt=str(row.get("system_prompt") or ""),
            updated_at=_parse_datetime(row.get("updated_at")),
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise AgentProfilesStoreError("RDS Data API returned an invalid agent profile") from exc


def _settings_record(row: dict) -> ProviderSettingsRecord:
    try:
        return ProviderSettingsRecord(
            clerk_user_id=str(row["clerk_user_id"]),
            provider_id=str(row["provider_id"]),
            enabled=bool(row.get("enabled", True)),
            hidden_models=_parse_string_list(row.get("hidden_models")),
            additional_models=_parse_string_list(row.get("additional_models")),
            updated_at=_parse_datetime(row.get("updated_at")),
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise AgentProfilesStoreError("RDS Data API returned invalid provider settings") from exc


def _default_record(row: dict) -> PurposeDefaultRecord:
    try:
        raw_profile_id = row.get("profile_id")
        return PurposeDefaultRecord(
            clerk_user_id=str(row["clerk_user_id"]),
            purpose=str(row["purpose"]),
            profile_id=str(raw_profile_id) if raw_profile_id is not None else None,
            updated_at=_parse_datetime(row.get("updated_at")),
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise AgentProfilesStoreError("RDS Data API returned an invalid purpose default") from exc


def _profile_parameters(
    *,
    clerk_user_id: str,
    profile_id: str,
    name: str,
    provider_id: str,
    endpoint_id: str,
    model: str,
    mode: str,
    thinking: str,
    system_prompt: str,
) -> dict:
    return {
        "clerk_user_id": clerk_user_id,
        "profile_id": profile_id,
        "name": name[:120],
        "provider_id": provider_id[:64],
        "endpoint_id": endpoint_id[:64],
        "model": model[:256],
        "mode": mode[:128],
        "thinking": thinking[:128],
        "system_prompt": system_prompt,
    }


def list_profiles(clerk_user_id: str) -> list[AgentProfileRecord]:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_LIST_PROFILES_SQL, {"clerk_user_id": clerk_user_id})
    except Exception as exc:
        raise AgentProfilesStoreError("Listing agent profiles failed") from exc
    return [_profile_record(row) for row in rows]


def get_profile(clerk_user_id: str, profile_id: str) -> AgentProfileRecord | None:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _GET_PROFILE_SQL,
                {"clerk_user_id": clerk_user_id, "profile_id": profile_id},
            )
    except Exception as exc:
        raise AgentProfilesStoreError("Fetching an agent profile failed") from exc
    if not rows:
        return None
    if len(rows) != 1:
        raise AgentProfilesStoreError("Fetching an agent profile returned more than one row")
    return _profile_record(rows[0])


def insert_profile(
    *,
    clerk_user_id: str,
    profile_id: str,
    name: str,
    provider_id: str,
    endpoint_id: str,
    model: str,
    mode: str,
    thinking: str,
    system_prompt: str,
) -> None:
    parameters = _profile_parameters(
        clerk_user_id=clerk_user_id,
        profile_id=profile_id,
        name=name,
        provider_id=provider_id,
        endpoint_id=endpoint_id,
        model=model,
        mode=mode,
        thinking=thinking,
        system_prompt=system_prompt,
    )
    try:
        with _database().transaction() as transaction:
            transaction.execute(_INSERT_PROFILE_SQL, parameters)
    except Exception as exc:
        raise AgentProfilesStoreError("Inserting an agent profile failed") from exc


def update_profile(
    *,
    clerk_user_id: str,
    profile_id: str,
    name: str,
    provider_id: str,
    endpoint_id: str,
    model: str,
    mode: str,
    thinking: str,
    system_prompt: str,
) -> bool:
    parameters = _profile_parameters(
        clerk_user_id=clerk_user_id,
        profile_id=profile_id,
        name=name,
        provider_id=provider_id,
        endpoint_id=endpoint_id,
        model=model,
        mode=mode,
        thinking=thinking,
        system_prompt=system_prompt,
    )
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_UPDATE_PROFILE_SQL, parameters)
    except Exception as exc:
        raise AgentProfilesStoreError("Updating an agent profile failed") from exc
    return len(rows) == 1


def delete_profile(clerk_user_id: str, profile_id: str) -> bool:
    parameters = {"clerk_user_id": clerk_user_id, "profile_id": profile_id}
    try:
        with _database().transaction() as transaction:
            transaction.execute(_CLEAR_PROFILE_REFERENCES_SQL, parameters)
            rows = transaction.query(_DELETE_PROFILE_SQL, parameters)
    except Exception as exc:
        raise AgentProfilesStoreError("Deleting an agent profile failed") from exc
    return len(rows) == 1


def list_provider_settings(clerk_user_id: str) -> list[ProviderSettingsRecord]:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _LIST_PROVIDER_SETTINGS_SQL, {"clerk_user_id": clerk_user_id}
            )
    except Exception as exc:
        raise AgentProfilesStoreError("Listing provider settings failed") from exc
    return [_settings_record(row) for row in rows]


def save_provider_settings(
    *,
    clerk_user_id: str,
    provider_id: str,
    enabled: bool,
    hidden_models: list[str],
    additional_models: list[str],
) -> None:
    try:
        with _database().transaction() as transaction:
            transaction.execute(
                _UPSERT_PROVIDER_SETTINGS_SQL,
                {
                    "clerk_user_id": clerk_user_id,
                    "provider_id": provider_id,
                    "enabled": enabled,
                    "hidden_models": _encode_string_list(hidden_models),
                    "additional_models": _encode_string_list(additional_models),
                },
            )
    except Exception as exc:
        raise AgentProfilesStoreError("Saving provider settings failed") from exc


def list_purpose_defaults(clerk_user_id: str) -> list[PurposeDefaultRecord]:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_LIST_PURPOSE_DEFAULTS_SQL, {"clerk_user_id": clerk_user_id})
    except Exception as exc:
        raise AgentProfilesStoreError("Listing purpose defaults failed") from exc
    return [_default_record(row) for row in rows]


def save_purpose_default(clerk_user_id: str, purpose: str, profile_id: str | None) -> None:
    try:
        with _database().transaction() as transaction:
            transaction.execute(
                _SAVE_PURPOSE_DEFAULT_SQL,
                {
                    "clerk_user_id": clerk_user_id,
                    "purpose": purpose,
                    "profile_id": profile_id,
                },
            )
    except Exception as exc:
        raise AgentProfilesStoreError("Saving a purpose default failed") from exc


def seed_purpose_default(clerk_user_id: str, purpose: str, profile_id: str | None) -> None:
    try:
        with _database().transaction() as transaction:
            transaction.execute(
                _SEED_PURPOSE_DEFAULT_SQL,
                {
                    "clerk_user_id": clerk_user_id,
                    "purpose": purpose,
                    "profile_id": profile_id,
                },
            )
    except Exception as exc:
        raise AgentProfilesStoreError("Seeding a purpose default failed") from exc
