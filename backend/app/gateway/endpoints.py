"""Resolve Endpoint credentials, protocol, and authorization for gateway calls."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

from fastapi import HTTPException

from app.core.config import settings
from app.llm.endpoint_config_service import (
    BuiltinEndpointNotConfiguredError,
    EndpointNotFoundError,
    EndpointRuntimeConfig,
    endpoint_not_configured_message,
    get_endpoint_config,
)
from app.llm.url_security import is_private_address, validate_provider_base_url
from app.transcription.settings_service import read_settings

from .capabilities import AGENT_PROTOCOL, Capability, require_capability, require_chat_driver
from .errors import (
    AgentProviderError,
    EndpointNotConfiguredError,
    GatewayAuthError,
    GatewayError,
    GatewayNotFoundError,
    GatewayRequestError,
    SttNotReadyError,
)

STT_NOT_READY_MESSAGE = (
    "Transcription is not set up. Choose a connection and model in Settings → Models → Transcription."
)


@dataclass(frozen=True)
class GatewayEndpoint:
    provider_id: str
    display_name: str
    driver: str
    protocol: str
    base_url: str
    api_key: str
    model: str
    default_model: str
    model_ids: tuple[str, ...] = ()
    max_output_tokens: int | None = None
    config: EndpointRuntimeConfig | None = None
    extra: dict[str, Any] = field(default_factory=dict)


def _require_identity(clerk_user_id: str | None) -> str:
    if not isinstance(clerk_user_id, str) or not clerk_user_id.strip():
        raise GatewayAuthError("Authentication is required for model gateway calls")
    return clerk_user_id.strip()


def _authorize_account(clerk_user_id: str | None) -> str:
    """Authorize service-endpoint calls through the same get_endpoint_config access path."""
    uid = _require_identity(clerk_user_id)
    try:
        get_endpoint_config(uid, None, None)
    except GatewayError:
        raise
    except BuiltinEndpointNotConfiguredError as exc:
        raise EndpointNotConfiguredError(str(exc)) from exc
    except EndpointNotFoundError as exc:
        if exc.code == "endpoint_disabled":
            # Speech and document services use their own settings, so a disabled
            # default endpoint only stops model calls.
            return uid
        raise GatewayAuthError("Account is not authorized for model gateway calls") from exc
    except HTTPException as exc:
        raise GatewayError(str(exc.detail), status_code=exc.status_code) from exc
    except Exception as exc:  # noqa: BLE001 - configuration failures are not authentication failures
        raise GatewayError("Model gateway authorization failed") from exc
    return uid


def _map_provider_error(exc: Exception) -> GatewayError:
    if isinstance(exc, BuiltinEndpointNotConfiguredError):
        return EndpointNotConfiguredError(str(exc))
    if isinstance(exc, EndpointNotFoundError):
        return GatewayNotFoundError(str(exc), status_code=404)
    if isinstance(exc, HTTPException):
        return GatewayError(str(exc.detail), status_code=exc.status_code)
    if isinstance(exc, ValueError):
        return GatewayRequestError(str(exc))
    return GatewayError("Model gateway endpoint resolution failed")


def _validate_base_url(base_url: str, missing_message: str) -> str:
    cleaned = (base_url or "").strip().rstrip("/")
    if not cleaned:
        raise EndpointNotConfiguredError(missing_message)
    try:
        validate_provider_base_url(cleaned)
    except ValueError as exc:
        raise GatewayRequestError(str(exc)) from exc
    return cleaned


def resolve_chat_endpoint(
    clerk_user_id: str,
    provider_id: str | None,
    model: str | None,
    capability: Capability = Capability.CHAT,
) -> GatewayEndpoint:
    """Authorize and resolve a chat/vision Endpoint through get_endpoint_config."""
    uid = _require_identity(clerk_user_id)
    try:
        config = get_endpoint_config(uid, provider_id, model)
    except GatewayError:
        raise
    except Exception as exc:  # noqa: BLE001 - map all provider resolution failures explicitly
        raise _map_provider_error(exc) from exc

    return endpoint_from_config(uid, config, model, capability)


def _resolve_hosted_stt_endpoint(clerk_user_id: str, model: str | None) -> GatewayEndpoint:
    _authorize_account(clerk_user_id)
    if not settings.MISTRAL_API_KEY:
        raise EndpointNotConfiguredError("MISTRAL_API_KEY is not configured")
    return GatewayEndpoint(
        provider_id="mistral",
        display_name="Mistral STT",
        driver="mistral_stt",
        protocol="mistral_audio",
        base_url=_validate_base_url(settings.MISTRAL_BASE_URL, "MISTRAL_BASE_URL is not configured"),
        api_key=settings.MISTRAL_API_KEY,
        model=(model or settings.MISTRAL_STT_MODEL).strip(),
        default_model=settings.MISTRAL_STT_MODEL,
        model_ids=(settings.MISTRAL_STT_MODEL, settings.MISTRAL_STT_FALLBACK_MODEL),
        extra={"fallback_model": settings.MISTRAL_STT_FALLBACK_MODEL},
    )


def _resolve_local_stt_endpoint(
    clerk_user_id: str, model: str | None, endpoint_id: str | None
) -> GatewayEndpoint:
    uid = _require_identity(clerk_user_id)
    requested_endpoint = endpoint_id
    requested_model = model
    if requested_endpoint is None:
        stored = read_settings(uid)
        if stored is None:
            raise SttNotReadyError(STT_NOT_READY_MESSAGE, reason="not_configured")
        requested_endpoint = stored.endpoint_id
        if not requested_model:
            requested_model = stored.model
    try:
        config = get_endpoint_config(uid, requested_endpoint)
    except EndpointNotFoundError as exc:
        raise SttNotReadyError(str(exc), reason=exc.code) from exc
    except BuiltinEndpointNotConfiguredError as exc:
        raise SttNotReadyError(str(exc), reason="not_configured") from exc
    except GatewayError:
        raise
    except HTTPException as exc:
        raise GatewayError(str(exc.detail), status_code=exc.status_code) from exc
    except Exception as exc:  # noqa: BLE001 - configuration failures are not authentication failures
        raise GatewayError("Model gateway authorization failed") from exc

    missing_message = endpoint_not_configured_message(config.display_name)
    try:
        base_url = _validate_base_url(config.base_url, missing_message)
    except EndpointNotConfiguredError as exc:
        raise SttNotReadyError(str(exc), reason="not_configured") from exc
    if not config.api_key and not is_private_address(base_url):
        raise SttNotReadyError(missing_message, reason="key_missing")
    resolved_model = (requested_model or config.default_model or "").strip()
    if not resolved_model:
        raise EndpointNotConfiguredError("STT model is not configured")
    return GatewayEndpoint(
        provider_id=config.endpoint_id,
        display_name=config.display_name,
        driver="openai_audio",
        protocol="openai_audio",
        base_url=base_url,
        api_key=config.api_key,
        model=resolved_model,
        default_model=config.default_model,
        model_ids=tuple(config.model_ids),
        config=config,
        extra={},
    )


def resolve_stt_endpoint(
    clerk_user_id: str,
    *,
    model: str | None = None,
    endpoint_id: str | None = None,
) -> GatewayEndpoint:
    """Resolve the speech-to-text Endpoint; the only gate deciding whether transcription can run."""
    if settings.is_hosted_mode:
        endpoint = _resolve_hosted_stt_endpoint(clerk_user_id, model)
    else:
        endpoint = _resolve_local_stt_endpoint(clerk_user_id, model, endpoint_id)
    if not endpoint.model:
        raise EndpointNotConfiguredError("STT model is not configured")
    require_capability(
        Capability.STT,
        protocol=endpoint.protocol,
        driver=endpoint.driver,
        model=endpoint.model,
        provider_id=endpoint.provider_id,
    )
    return endpoint


def _validate_service_url(url: str, label: str) -> str:
    cleaned = (url or "").strip()
    parsed = urlparse(cleaned)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise EndpointNotConfiguredError(f"{label} must be a valid HTTP(S) URL")
    return cleaned


def resolve_mineru_batch_endpoint(
    clerk_user_id: str,
    *,
    username: str | None = None,
    capability: Capability = Capability.DOCUMENT_PARSE,
) -> GatewayEndpoint:
    """Resolve the MinerU batch parsing Endpoint after account authorization."""
    _authorize_account(clerk_user_id)
    from app.paper_reader.mineru_settings import resolve_mineru_token

    token = resolve_mineru_token(username)
    if not token:
        raise EndpointNotConfiguredError("MINERU_API_TOKEN is not configured")
    base_url = _validate_service_url(
        settings.MINERU_API_BASE_URL or "https://mineru.net/api/v4",
        "MINERU_API_BASE_URL",
    ).rstrip("/")
    endpoint = GatewayEndpoint(
        provider_id="mineru",
        display_name="MinerU",
        driver="mineru_batch",
        protocol="mineru_batch",
        base_url=base_url,
        api_key=token,
        model="mineru",
        default_model="mineru",
        model_ids=("mineru",),
    )
    require_capability(
        capability,
        protocol=endpoint.protocol,
        driver=endpoint.driver,
        model=endpoint.model,
        provider_id=endpoint.provider_id,
    )
    return endpoint


def endpoint_from_config(
    clerk_user_id: str,
    config: EndpointRuntimeConfig,
    model: str | None,
    capability: Capability = Capability.CHAT,
) -> GatewayEndpoint:
    """Build an endpoint for an already-authorized provider configuration."""
    if config.agent is not None:
        from app.llm.agent_provider_registry import agent_unsupported_reason

        reason = agent_unsupported_reason(config.agent, capability)
        if reason:
            raise AgentProviderError(
                "capability_unsupported", reason, provider=config.agent.provider_id
            )
        requested_model = (model or config.default_model or "").strip()
        if not requested_model:
            raise AgentProviderError(
                "model_unavailable",
                f"No model is selected for Agent Provider '{config.agent.label}'. "
                "Choose a model in Settings → Agent Providers.",
                provider=config.agent.provider_id,
            )
        return GatewayEndpoint(
            provider_id=config.endpoint_id,
            display_name=config.display_name,
            driver=AGENT_PROTOCOL,
            protocol=AGENT_PROTOCOL,
            base_url="",
            api_key="",
            model=requested_model,
            default_model=config.default_model,
            model_ids=tuple(config.model_ids),
            config=config,
        )
    require_chat_driver(config.driver)
    missing_message = endpoint_not_configured_message(config.display_name)
    if not config.api_key:
        raise EndpointNotConfiguredError(missing_message)
    base_url = _validate_base_url(config.base_url, missing_message)
    requested_model = (model or config.default_model or "").strip()
    if not requested_model:
        raise GatewayRequestError("Model is required for a model gateway call")
    require_capability(
        capability,
        protocol=config.driver,
        driver=config.driver,
        model=requested_model,
        provider_id=config.endpoint_id,
    )
    return GatewayEndpoint(
        provider_id=config.endpoint_id,
        display_name=config.display_name,
        driver=config.driver,
        protocol=config.driver,
        base_url=base_url,
        api_key=config.api_key,
        model=requested_model,
        default_model=config.default_model,
        model_ids=tuple(config.model_ids),
        max_output_tokens=config.max_output_tokens,
        config=config,
    )
