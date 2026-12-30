"""Endpoint catalog discovery and connection probes through the gateway."""

from __future__ import annotations

import ipaddress
import json
import socket
import time
from typing import Any
from urllib.parse import urlparse

from app.core.config import settings
from app.llm.endpoint_config_service import (
    EndpointNotFoundError,
    EndpointRuntimeConfig,
    allowed_endpoints,
    canonical_endpoint_id,
    get_endpoint_config,
)
from app.llm.url_security import validate_provider_models_url

from . import protocols
from .billing import CallAttribution
from .capabilities import Capability
from .core import new_call_id, prepare_chat_from_config
from .endpoints import endpoint_from_config
from .errors import GatewayError

_PROBE = CallAttribution("connection_test")
_CATALOG_CONNECTED_MESSAGE = "Connection successful. Choose a model to send it one test request."
_CATALOG_MISSING_MESSAGE = (
    "This service does not provide a model catalog. Choose a model and test again; "
    "that sends one request to the model and may incur charges."
)


def _resolve_models_endpoint(provider: EndpointRuntimeConfig) -> str | None:
    if not provider.models_url:
        return None
    parsed = urlparse(provider.models_url)
    hostname = parsed.hostname
    if not hostname or parsed.scheme not in {"http", "https"}:
        return None
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        resolved = {
            ipaddress.ip_address(address[4][0])
            for address in socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
        }
    except (OSError, ValueError):
        return None
    if resolved and (settings.is_local_mode or all(address.is_global for address in resolved)):
        return str(sorted(resolved, key=lambda address: (address.version, int(address)))[0])
    return None


def _catalog_model(config: EndpointRuntimeConfig) -> str:
    if config.default_model:
        return config.default_model
    if config.model_ids:
        return config.model_ids[0]
    return "model"


def _list_models_from_url(provider: EndpointRuntimeConfig) -> list[dict[str, Any]]:
    if not provider.models_url or not provider.api_key:
        return []
    try:
        validate_provider_models_url(provider.models_url)
    except ValueError:
        return []
    resolved_address = _resolve_models_endpoint(provider)
    if not resolved_address:
        return []
    try:
        return protocols.fetch_models_url(
            provider.models_url,
            api_key=provider.api_key,
            resolved_address=resolved_address,
        )
    except Exception:  # noqa: BLE001 - catalog discovery falls back to stored model IDs
        return []


def list_models(clerk_user_id: str, provider_id: str | None) -> list[dict[str, Any]]:
    providers = allowed_endpoints(clerk_user_id)
    target = canonical_endpoint_id(provider_id)
    provider = next(
        (item for item in providers if item.enabled and (item.endpoint_id == target if target else item.is_active)),
        None,
    )
    if provider is None:
        raise EndpointNotFoundError(f"Unknown endpoint: {target or 'active'}")
    if provider.models_url:
        return _list_models_from_url(provider)
    if not provider.base_url:
        return [{"id": model, "name": model} for model in provider.model_ids]
    try:
        endpoint = endpoint_from_config(clerk_user_id, provider, _catalog_model(provider), Capability.CHAT)
        discovered = protocols.list_models(endpoint, call_id=new_call_id())
    except Exception:  # noqa: BLE001 - catalog discovery falls back to stored model IDs
        discovered = []
    if discovered:
        return discovered
    if provider.model_ids:
        return [{"id": model, "name": model} for model in provider.model_ids]
    return []


def _failure(message: str, started: float) -> dict[str, Any]:
    return {
        "success": False,
        "message": message,
        "latency_ms": round((time.perf_counter() - started) * 1000),
    }


def _is_auth_failure(exc: Exception) -> bool:
    status = getattr(exc, "upstream_status", None)
    if status is None:
        status = getattr(exc, "status_code", None)
    return status in (401, 403)


def _catalog_missing(exc: Exception) -> bool:
    """404/405/501 and invalid JSON mean the service offers no model catalog."""
    if isinstance(exc, json.JSONDecodeError):
        return True
    return getattr(exc, "upstream_status", None) in (404, 405, 501)


def _is_connection_failure(exc: Exception) -> bool:
    return not getattr(exc, "reached_upstream", True)


def _probe_model(
    clerk_user_id: str,
    config: EndpointRuntimeConfig,
    model: str,
    started: float,
) -> dict[str, Any]:
    try:
        prepared = prepare_chat_from_config(clerk_user_id, config, model, Capability.CHAT, attribution=_PROBE)
        response = prepared.complete(
            [{"role": "user", "content": "Reply with OK."}],
            max_tokens=16,
            temperature=0.1,
        )
    except Exception as exc:  # noqa: BLE001 - probe failure is the answer
        return {
            "success": False,
            "message": f"Model {model} failed: {exc}",
            "model": model,
            "latency_ms": round((time.perf_counter() - started) * 1000),
        }
    return {
        "success": True,
        "message": f"Model {model} responded",
        "model": model,
        "call_id": response.get("call_id"),
        "latency_ms": round((time.perf_counter() - started) * 1000),
    }


def test_connection(
    clerk_user_id: str,
    provider_id: str | None,
    model: str | None = None,
    *,
    config: EndpointRuntimeConfig | None = None,
) -> dict[str, Any]:
    """Read the provider's model catalog for free; with ``model``, send that model one probe."""
    if config is None:
        config = get_endpoint_config(clerk_user_id, provider_id, model)
    started = time.perf_counter()
    if model and config.driver == "openai_responses":
        return _probe_model(clerk_user_id, config, model, started)
    try:
        endpoint = endpoint_from_config(clerk_user_id, config, _catalog_model(config), Capability.CHAT)
    except Exception as exc:  # noqa: BLE001 - the caller renders the failed connection result
        return _failure(str(exc), started)
    try:
        protocols.list_models(endpoint, call_id=new_call_id(), timeout=15.0)
    except Exception as exc:  # noqa: BLE001 - the caller renders the failed connection result
        if not model:
            message = _CATALOG_MISSING_MESSAGE if _catalog_missing(exc) else str(exc)
            return _failure(message, started)
        if not _catalog_missing(exc) and (
            not isinstance(exc, GatewayError) or _is_auth_failure(exc) or _is_connection_failure(exc)
        ):
            return _failure(str(exc), started)
    else:
        if not model:
            return {
                "success": True,
                "message": _CATALOG_CONNECTED_MESSAGE,
                "latency_ms": round((time.perf_counter() - started) * 1000),
            }
    return _probe_model(clerk_user_id, config, model, started)
