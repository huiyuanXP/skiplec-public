"""Agent Provider registry: built-in pi, daemon-driven external providers and per-user settings.

The external model, Mode, Thinking and availability catalogs come only from the
host daemon's handshake. When the daemon is unreachable or its catalog is malformed,
the three built-in external providers stay listed as unavailable and keep any
user-added models.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from app.core.config import settings as app_settings
from app.llm import profile_store
from app.llm.daemon_client import AgentProviderError, DaemonClient
from app.llm.model_efforts import supported_efforts
from app.llm.model_source import PI_PROVIDER_ID, agent_provider_id
from app.shared.logger import get_logger

if TYPE_CHECKING:
    from app.gateway.capabilities import Capability

logger = get_logger(__name__)

PI_ID = PI_PROVIDER_ID
PI_LABEL = "Pi"

_MAX_MODEL_ID_LENGTH = 256
_MAX_MODEL_ENTRIES = 200

_RESERVED_PROVIDER_IDS = frozenset({PI_ID, "claude", "codex", "antigravity"})


@dataclass(frozen=True)
class ProviderOption:
    id: str
    label: str


@dataclass(frozen=True)
class CatalogModel:
    id: str
    label: str
    endpoint_id: str = ""
    thinking_options: tuple[ProviderOption, ...] = ()
    hidden: bool = False
    added: bool = False


@dataclass(frozen=True)
class ProviderCapabilities:
    images: bool
    structured_output: str
    streaming: bool
    sessions: bool = False


@dataclass(frozen=True)
class AgentProvider:
    provider_id: str
    label: str
    description: str
    extends: str
    enabled: bool
    available: bool
    unavailable_reason: str
    unavailable_code: str
    models: tuple[CatalogModel, ...]
    modes: tuple[ProviderOption, ...]
    thinking_options: tuple[ProviderOption, ...]
    capabilities: ProviderCapabilities


@dataclass(frozen=True)
class _BuiltinExternal:
    provider_id: str
    label: str
    extends: str


_BUILTIN_EXTERNAL = (
    _BuiltinExternal("claude", "Claude Code", "claude"),
    _BuiltinExternal("codex", "Codex", "codex"),
    _BuiltinExternal("antigravity", "Antigravity", "antigravity"),
)
_BUILTIN_EXTERNAL_BY_ID = {entry.provider_id: entry for entry in _BUILTIN_EXTERNAL}


@dataclass(frozen=True)
class _Descriptor:
    id: str
    label: str
    description: str
    extends: str
    models: tuple[CatalogModel, ...]
    modes: tuple[ProviderOption, ...]
    thinking_options: tuple[ProviderOption, ...]
    status_available: bool
    status_code: str
    status_reason: str
    capabilities: ProviderCapabilities


def _required_text(value: object, path: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{path} must be a non-empty string")
    return value.strip()


def _parse_option_list(raw: object, path: str) -> tuple[ProviderOption, ...]:
    if not isinstance(raw, list):
        raise ValueError(f"{path} must be an array")
    options: list[ProviderOption] = []
    seen: set[str] = set()
    for index, entry in enumerate(raw):
        entry_path = f"{path}[{index}]"
        if not isinstance(entry, dict):
            raise ValueError(f"{entry_path} must be an object")
        option_id = _required_text(entry.get("id"), f"{entry_path}.id")
        if option_id in seen:
            continue
        seen.add(option_id)
        label = _required_text(entry.get("label", option_id), f"{entry_path}.label")
        options.append(ProviderOption(option_id, label))
    return tuple(options)


def _parse_models(raw: object, path: str) -> tuple[CatalogModel, ...]:
    if not isinstance(raw, list):
        raise ValueError(f"{path} must be an array")
    models: list[CatalogModel] = []
    seen: set[str] = set()
    for index, entry in enumerate(raw):
        entry_path = f"{path}[{index}]"
        if not isinstance(entry, dict):
            raise ValueError(f"{entry_path} must be an object")
        model_id = _required_text(entry.get("id"), f"{entry_path}.id")
        if model_id in seen:
            raise ValueError(f"{entry_path}.id duplicates model id '{model_id}'")
        seen.add(model_id)
        label = _required_text(entry.get("label", model_id), f"{entry_path}.label")
        thinking = _parse_option_list(entry.get("thinking_options"), f"{entry_path}.thinking_options")
        models.append(CatalogModel(id=model_id, label=label, thinking_options=thinking))
    return tuple(models)


def _parse_status(raw: object, path: str) -> tuple[bool, str, str]:
    if not isinstance(raw, dict):
        raise ValueError(f"{path} must be an object")
    available = raw.get("available")
    if not isinstance(available, bool):
        raise ValueError(f"{path}.available must be a boolean")
    code = raw.get("code")
    reason = raw.get("reason")
    if not isinstance(code, str):
        raise ValueError(f"{path}.code must be a string")
    if not isinstance(reason, str):
        raise ValueError(f"{path}.reason must be a string")
    return available, code.strip(), reason.strip()


def _parse_capabilities(raw: object, path: str) -> ProviderCapabilities:
    if not isinstance(raw, dict):
        raise ValueError(f"{path} must be an object")
    images = raw.get("images")
    structured_output = raw.get("structured_output")
    streaming = raw.get("streaming")
    sessions = raw.get("sessions", False)
    if not isinstance(images, bool):
        raise ValueError(f"{path}.images must be a boolean")
    if structured_output not in {"native", "prompted"}:
        raise ValueError(f"{path}.structured_output must be 'native' or 'prompted'")
    if not isinstance(streaming, bool):
        raise ValueError(f"{path}.streaming must be a boolean")
    if not isinstance(sessions, bool):
        raise ValueError(f"{path}.sessions must be a boolean")
    return ProviderCapabilities(
        images=images, structured_output=str(structured_output), streaming=streaming, sessions=sessions
    )


def _parse_descriptor(raw: object, path: str) -> _Descriptor:
    if not isinstance(raw, dict):
        raise ValueError(f"{path} must be an object")
    provider_id = _required_text(raw.get("id"), f"{path}.id")
    label = _required_text(raw.get("label", provider_id), f"{path}.label")
    extends = _required_text(raw.get("extends"), f"{path}.extends")
    description_raw = raw.get("description", "")
    if not isinstance(description_raw, str):
        raise ValueError(f"{path}.description must be a string")
    description = description_raw.strip()
    if provider_id in _BUILTIN_EXTERNAL_BY_ID:
        if extends != provider_id:
            raise ValueError(f"{path}.extends must be '{provider_id}' for provider '{provider_id}'")
    elif extends == "acp":
        if provider_id in _RESERVED_PROVIDER_IDS:
            raise ValueError(f"{path}.id '{provider_id}' conflicts with a built-in provider")
    else:
        raise ValueError(f"{path} must extend 'acp' to add a custom provider")
    models = _parse_models(raw.get("models"), f"{path}.models")
    modes = _parse_option_list(raw.get("modes"), f"{path}.modes")
    thinking = _parse_option_list(raw.get("thinking_options"), f"{path}.thinking_options")
    available, code, reason = _parse_status(raw.get("status"), f"{path}.status")
    capabilities = _parse_capabilities(raw.get("capabilities"), f"{path}.capabilities")
    return _Descriptor(
        id=provider_id,
        label=label,
        description=description,
        extends=extends,
        models=models,
        modes=modes,
        thinking_options=thinking,
        status_available=available,
        status_code=code,
        status_reason=reason,
        capabilities=capabilities,
    )


def _parse_catalog(raw: object) -> dict[str, _Descriptor]:
    if not isinstance(raw, list):
        raise ValueError("provider_catalog must be an array")
    descriptors: dict[str, _Descriptor] = {}
    for index, entry in enumerate(raw):
        descriptor = _parse_descriptor(entry, f"provider_catalog[{index}]")
        if descriptor.id in descriptors:
            raise ValueError(
                f"provider_catalog[{index}].id duplicates provider id '{descriptor.id}'"
            )
        descriptors[descriptor.id] = descriptor
    return descriptors


def _load_daemon_catalog() -> list[dict]:
    with DaemonClient() as client:
        return client.provider_catalog()


def _daemon_descriptors() -> tuple[dict[str, _Descriptor] | None, str, str]:
    try:
        raw = _load_daemon_catalog()
    except AgentProviderError as exc:
        return None, str(exc), exc.code or "provider_unavailable"
    try:
        return _parse_catalog(raw), "", ""
    except (TypeError, ValueError) as exc:
        logger.warning(f"Invalid provider catalog from Skiplec daemon: {exc}")
        return None, f"Skiplec daemon returned an invalid provider catalog: {exc}", "invalid_catalog"


def _pi_provider(clerk_user_id: str) -> AgentProvider:
    from app.llm.endpoint_config_service import allowed_endpoints

    models: list[CatalogModel] = []
    for endpoint in allowed_endpoints(clerk_user_id):
        if not endpoint.enabled:
            continue
        endpoint_id = endpoint.endpoint_id
        for model_id in endpoint.model_ids:
            if not isinstance(model_id, str) or not model_id:
                continue
            options = tuple(
                ProviderOption(effort, effort) for effort in supported_efforts(model_id)
            )
            models.append(
                CatalogModel(
                    id=model_id,
                    label=model_id,
                    endpoint_id=endpoint_id,
                    thinking_options=options,
                )
            )
    return AgentProvider(
        provider_id=PI_ID,
        label=PI_LABEL,
        description="",
        extends="pi",
        enabled=True,
        available=True,
        unavailable_reason="",
        unavailable_code="",
        models=tuple(models),
        modes=(),
        thinking_options=(),
        capabilities=ProviderCapabilities(
            images=True, structured_output="native", streaming=True, sessions=True
        ),
    )


def _external_provider(
    *,
    provider_id: str,
    label: str,
    extends: str,
    descriptor: _Descriptor | None,
    user_settings: profile_store.ProviderSettings,
    fallback_reason: str,
    fallback_code: str,
) -> AgentProvider:
    hidden = set(user_settings.hidden_models)
    models: list[CatalogModel] = []
    seen: set[str] = set()
    if descriptor is not None:
        for model in descriptor.models:
            models.append(replace(model, hidden=model.id in hidden))
            seen.add(model.id)
        provider_thinking = descriptor.thinking_options
        modes = descriptor.modes
        thinking = descriptor.thinking_options
        description = descriptor.description if extends == "acp" else ""
        available = descriptor.status_available
        unavailable_code = "" if available else (descriptor.status_code or "provider_unavailable")
        unavailable_reason = (
            ""
            if available
            else (
                descriptor.status_reason
                or f"Agent Provider '{label}' is not available. Check it in Settings → Agent Providers."
            )
        )
        capabilities = descriptor.capabilities
    else:
        provider_thinking = ()
        modes = ()
        thinking = ()
        description = ""
        available = False
        unavailable_code = fallback_code
        unavailable_reason = fallback_reason
        capabilities = ProviderCapabilities(
            images=False, structured_output="prompted", streaming=False, sessions=False
        )
    for model_id in user_settings.additional_models:
        if model_id in seen:
            continue
        seen.add(model_id)
        models.append(
            CatalogModel(
                id=model_id,
                label=model_id,
                thinking_options=provider_thinking,
                hidden=model_id in hidden,
                added=True,
            )
        )
    return AgentProvider(
        provider_id=provider_id,
        label=label,
        description=description,
        extends=extends,
        enabled=user_settings.enabled,
        available=available,
        unavailable_reason=unavailable_reason,
        unavailable_code=unavailable_code,
        models=tuple(models),
        modes=modes,
        thinking_options=thinking,
        capabilities=capabilities,
    )


def _compose_providers(
    clerk_user_id: str,
    descriptors: dict[str, _Descriptor] | None,
    reason: str,
    reason_code: str,
    provider_settings: dict[str, profile_store.ProviderSettings],
) -> list[AgentProvider]:
    providers = [_pi_provider(clerk_user_id)]
    for spec in _BUILTIN_EXTERNAL:
        descriptor = descriptors.get(spec.provider_id) if descriptors is not None else None
        failure = ""
        failure_code = ""
        if descriptor is None:
            if reason:
                failure = reason
                failure_code = reason_code
            else:
                failure = f"Skiplec daemon does not report Agent Provider '{spec.provider_id}'."
                failure_code = "not_reported"
                logger.warning(failure)
        providers.append(
            _external_provider(
                provider_id=spec.provider_id,
                label=spec.label,
                extends=spec.extends,
                descriptor=descriptor,
                user_settings=provider_settings.get(spec.provider_id, profile_store.ProviderSettings()),
                fallback_reason=failure,
                fallback_code=failure_code,
            )
        )
    if descriptors is not None:
        custom = sorted(
            (
                descriptor
                for descriptor_id, descriptor in descriptors.items()
                if descriptor_id not in _BUILTIN_EXTERNAL_BY_ID
            ),
            key=lambda descriptor: descriptor.id,
        )
        for descriptor in custom:
            providers.append(
                _external_provider(
                    provider_id=descriptor.id,
                    label=descriptor.label,
                    extends="acp",
                    descriptor=descriptor,
                    user_settings=provider_settings.get(descriptor.id, profile_store.ProviderSettings()),
                    fallback_reason="",
                    fallback_code="",
                )
            )
    return providers


def list_agent_providers(clerk_user_id: str) -> list[AgentProvider]:
    if app_settings.is_hosted_mode:
        return [_pi_provider(clerk_user_id)]
    descriptors, reason, reason_code = _daemon_descriptors()
    provider_settings = profile_store.list_provider_settings(clerk_user_id)
    return _compose_providers(clerk_user_id, descriptors, reason, reason_code, provider_settings)


def get_agent_provider(clerk_user_id: str, provider_id: str) -> AgentProvider | None:
    return next(
        (provider for provider in list_agent_providers(clerk_user_id) if provider.provider_id == provider_id),
        None,
    )


def offered_thinking(provider: AgentProvider, model: str) -> tuple[str, ...]:
    """Thinking option ids offered for ``model``: the model's own, else the provider's."""
    options = next(
        (entry.thinking_options for entry in provider.models if entry.id == model),
        (),
    ) or provider.thinking_options
    return tuple(option.id for option in options)


def _clean_model_list(values: object, field: str) -> tuple[str, ...]:
    if not isinstance(values, (list, tuple)):
        raise ValueError(f"{field} must be a list of model ids")
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in values:
        if not isinstance(raw, str):
            raise ValueError(f"{field} entries must be strings")
        item = raw.strip()
        if not item:
            raise ValueError(f"{field} entries must not be empty")
        if len(item) > _MAX_MODEL_ID_LENGTH:
            raise ValueError(f"{field} entries must be at most {_MAX_MODEL_ID_LENGTH} characters")
        if item not in seen:
            seen.add(item)
            cleaned.append(item)
    if len(cleaned) > _MAX_MODEL_ENTRIES:
        raise ValueError(f"{field} can have at most {_MAX_MODEL_ENTRIES} entries")
    return tuple(cleaned)


def update_provider_settings(
    clerk_user_id: str,
    provider_id: str,
    *,
    enabled: bool | None = None,
    hidden_models: list[str] | None = None,
    additional_models: list[str] | None = None,
) -> AgentProvider:
    if provider_id == PI_ID:
        raise ValueError("Models for the built-in pi provider are managed in Endpoint settings")
    if app_settings.is_hosted_mode:
        raise LookupError(f"Unknown Agent Provider: {provider_id}")
    descriptors, reason, reason_code = _daemon_descriptors()
    provider_settings = profile_store.list_provider_settings(clerk_user_id)
    providers = _compose_providers(
        clerk_user_id, descriptors, reason, reason_code, provider_settings
    )
    if not any(provider.provider_id == provider_id for provider in providers):
        raise LookupError(f"Unknown Agent Provider: {provider_id}")
    if enabled is not None and not isinstance(enabled, bool):
        raise ValueError("enabled must be a boolean")
    cleaned_hidden = (
        _clean_model_list(hidden_models, "hidden_models") if hidden_models is not None else None
    )
    cleaned_additional = (
        _clean_model_list(additional_models, "additional_models")
        if additional_models is not None
        else None
    )
    if enabled is None and cleaned_hidden is None and cleaned_additional is None:
        return next(provider for provider in providers if provider.provider_id == provider_id)
    current = provider_settings.get(provider_id, profile_store.ProviderSettings())
    hidden_next = current.hidden_models if cleaned_hidden is None else cleaned_hidden
    additional_next = (
        current.additional_models if cleaned_additional is None else cleaned_additional
    )
    if cleaned_additional is not None:
        removed = set(current.additional_models) - set(cleaned_additional)
        descriptor = descriptors.get(provider_id) if descriptors is not None else None
        catalog_ids = {model.id for model in descriptor.models} if descriptor is not None else set()
        cleared = removed - catalog_ids if descriptors is not None else removed
        if cleared:
            hidden_next = tuple(model_id for model_id in hidden_next if model_id not in cleared)
    updated = profile_store.ProviderSettings(
        enabled=current.enabled if enabled is None else enabled,
        hidden_models=hidden_next,
        additional_models=additional_next,
    )
    profile_store.save_provider_settings(clerk_user_id, provider_id, updated)
    provider_settings[provider_id] = updated
    rebuilt = _compose_providers(
        clerk_user_id, descriptors, reason, reason_code, provider_settings
    )
    return next(provider for provider in rebuilt if provider.provider_id == provider_id)


def agent_unsupported_reason(provider: AgentProvider, capability: Capability) -> str:
    """Why an Agent Provider cannot serve a capability; empty when it can."""
    from app.gateway.capabilities import Capability

    if capability == Capability.CHAT:
        return ""
    if capability == Capability.SESSION:
        if provider.capabilities.sessions:
            return ""
        return (
            f"{provider.label} needs a newer Skiplec daemon to hold a conversation. "
            "Update Skiplec on the computer that runs the daemon and restart the daemon, "
            "or choose another model."
        )
    if capability == Capability.TOOLS:
        return (
            f"{provider.label} is not supported for this step yet: "
            "this step runs in Skiplec's built-in agent. Choose an API model for this step."
        )
    if capability == Capability.VISION:
        if provider.capabilities.images:
            return ""
        return (
            f"{provider.label} does not accept images. "
            "Choose a model that accepts images or a Pi model for this step."
        )
    return (
        f"{provider.label} does not support {capability.value}. "
        "Choose a Pi model or the matching Endpoint for this step."
    )


def require_agent_model(
    clerk_user_id: str,
    source: str,
    model: str | None,
    *,
    providers: Mapping[str, AgentProvider] | None = None,
    needs: Capability | None = None,
) -> AgentProvider:
    """Resolve an agent source to an enabled, available Agent Provider and a usable model, checking that it serves ``needs`` when given."""
    provider_id = agent_provider_id(source) or ""
    subject = provider_id or source
    if app_settings.is_hosted_mode:
        raise AgentProviderError(
            "provider_unknown",
            f"Agent Provider '{subject}' is available in the self-hosted edition only. "
            "Choose a model on the platform Endpoint.",
            provider=provider_id or None,
        )
    if provider_id:
        provider = (
            providers.get(provider_id)
            if providers is not None
            else get_agent_provider(clerk_user_id, provider_id)
        )
    else:
        provider = None
    if provider is None:
        # Only a running daemon can list custom Providers, so its own failure is the cause to report.
        descriptors, reason, reason_code = _daemon_descriptors()
        if descriptors is None and provider_id:
            raise AgentProviderError(reason_code, reason, provider=provider_id)
        raise AgentProviderError(
            "provider_unknown",
            f"Unknown Agent Provider '{subject}'. Check the provider id in Settings → Agent Providers.",
            provider=provider_id or None,
        )
    if not provider.enabled:
        raise AgentProviderError(
            "provider_disabled",
            f"Agent Provider '{provider.label}' is disabled. Enable it in Settings → Agent Providers.",
            provider=provider_id,
        )
    if not provider.available:
        raise AgentProviderError(
            provider.unavailable_code or "provider_unavailable",
            provider.unavailable_reason or f"Agent Provider '{provider.label}' is unavailable.",
            provider=provider_id,
        )
    if model is not None:
        chosen = next((item for item in provider.models if item.id == model), None)
        if chosen is None or chosen.hidden:
            raise AgentProviderError(
                "model_unavailable",
                f"Model '{model}' is not available for Agent Provider '{provider.label}'. "
                "Choose another model in Settings → Agent Providers.",
                provider=provider_id,
            )
    if needs is not None:
        reason = agent_unsupported_reason(provider, needs)
        if reason:
            raise AgentProviderError("capability_unsupported", reason, provider=provider_id)
    return provider
