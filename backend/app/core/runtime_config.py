"""AWS runtime settings source with Railway/local compatibility."""

import json
import os
from functools import cache
from typing import Any, TypeGuard

import boto3

_REQUIRED_KEYS = frozenset(
    {
        "ADMIN_API_KEY",
        "SECRET_KEY",
        "CLERK_ISSUER",
        "CLERK_JWKS_URL",
        "CLERK_SECRET_KEY",
    }
)
_ADMIN_KEY_PLACEHOLDER_MARKERS = (
    "change-me",
    "changeme",
    "default",
    "example",
    "placeholder",
)


class RuntimeConfigError(ValueError):
    """AWS runtime configuration is absent or unsafe to use."""


def is_strong_admin_api_key(value: object) -> TypeGuard[str]:
    if not isinstance(value, str) or value != value.strip():
        return False
    lowered = value.lower()
    return (
        len(value) >= 32
        and len(set(value)) >= 12
        and not any(marker in lowered for marker in _ADMIN_KEY_PLACEHOLDER_MARKERS)
    )


@cache
def _secretsmanager_client() -> Any:
    return boto3.client("secretsmanager")


def _read_runtime_config(secret_arn: str, client: Any) -> dict[str, object]:
    try:
        secret = client.get_secret_value(SecretId=secret_arn)["SecretString"]
    except Exception:
        raise RuntimeConfigError("Runtime configuration could not be loaded") from None
    try:
        payload = json.loads(secret)
    except (TypeError, json.JSONDecodeError):
        raise RuntimeConfigError("Runtime configuration is invalid") from None
    if not isinstance(payload, dict) or any(
        not isinstance(payload.get(key), str) or not payload[key].strip() for key in _REQUIRED_KEYS
    ) or not is_strong_admin_api_key(payload.get("ADMIN_API_KEY")):
        raise RuntimeConfigError("Runtime configuration is invalid")
    return payload


@cache
def _cached_runtime_config(secret_arn: str) -> dict[str, object]:
    return _read_runtime_config(secret_arn, _secretsmanager_client())


def load_runtime_config(secret_arn: str, *, client: Any | None = None) -> dict[str, object]:
    """Load validated JSON, using one cached default client/read per process."""
    payload = (
        _cached_runtime_config(secret_arn)
        if client is None
        else _read_runtime_config(secret_arn, client)
    )
    return dict(payload)


def runtime_config_settings_source() -> dict[str, object]:
    secret_arn = os.getenv("RUNTIME_CONFIG_SECRET_ARN")
    if secret_arn:
        return load_runtime_config(secret_arn)
    environment = os.getenv("ENV", "").strip().lower()
    if environment.startswith("staging") or os.getenv("DATABASE_CLUSTER_ARN") or os.getenv(
        "DATABASE_SECRET_ARN"
    ):
        raise RuntimeConfigError("Runtime configuration secret is required")
    return {}
