"""The one server-side catalog of selectable models.

Every picker reads this catalog: Endpoint models and external Agent Provider
models stay separate sources even when their model ids match, each source says
whether it can serve calls, and each model lists the purposes it cannot serve.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field

from app.core.config import settings as app_settings
from app.kernel import plugin_registry
from app.llm.agent_provider_registry import (
    PI_ID,
    AgentProvider,
    ProviderOption,
    agent_unsupported_reason,
    list_agent_providers,
)
from app.llm.endpoint_config_service import (
    EndpointRuntimeConfig,
    allowed_endpoints,
    endpoint_not_configured_message,
    platform_model_ids,
)
from app.llm.model_efforts import supported_efforts
from app.llm.model_source import agent_source
from app.llm.purpose_registry import PurposeDefinition, list_purposes

SOURCE_KIND_ENDPOINT = "endpoint"
SOURCE_KIND_AGENT = "agent"

_CAPABILITY_BLOCK_CODES = {
    "tools": "tools_unsupported",
    "vision": "vision_unsupported",
    "session": "sessions_unsupported",
}


@dataclass(frozen=True)
class Block:
    code: str
    reason: str


@dataclass(frozen=True)
class CatalogEntry:
    id: str
    label: str
    thinking_options: tuple[ProviderOption, ...] = ()
    blocked: dict[str, Block] = field(default_factory=dict)


@dataclass(frozen=True)
class CatalogSource:
    source: str
    provider_id: str
    endpoint_id: str
    label: str
    kind: str
    is_default: bool
    usable: bool
    code: str
    reason: str
    models: tuple[CatalogEntry, ...]
    # Wire protocol of an Endpoint; empty for external Agents.
    driver: str = ""

    def find_model(self, model_id: str) -> CatalogEntry | None:
        return next((entry for entry in self.models if entry.id == model_id), None)


@dataclass(frozen=True)
class ModelCatalog:
    sources: tuple[CatalogSource, ...]
    purposes: Mapping[str, PurposeDefinition]

    def find(self, source: str) -> CatalogSource | None:
        return next((entry for entry in self.sources if entry.source == source), None)

    def check(self, purpose_id: str, source: str, model: str) -> Block | None:
        """Why a selection cannot serve ``purpose_id``; None when it can."""
        found = self.find(source)
        if found is None:
            return Block(
                "source_missing",
                f"Source '{source}' is not in the model catalog. Choose another model.",
            )
        if not found.usable:
            return Block(found.code, found.reason)
        entry = found.find_model(model)
        if entry is None:
            return Block(
                "model_unavailable",
                f"Model '{model}' is not available on '{found.label}'. Choose another model.",
            )
        return entry.blocked.get(purpose_id)


def purpose_allowed_models(definition: PurposeDefinition, role: str) -> frozenset[str] | None:
    """Models a non-admin account may use for a purpose that follows the note-model list."""
    if role != "admin" and definition.platform_note_models:
        if app_settings.is_hosted_mode:
            return frozenset(platform_model_ids())
        from app.document_parsing.helpers import USER_NOTE_GENERATION_MODELS

        return frozenset(str(model["id"]) for model in USER_NOTE_GENERATION_MODELS if model.get("id"))
    return None


def _purpose_block(
    definition: PurposeDefinition,
    *,
    kind: str,
    provider: AgentProvider | None,
    model_id: str,
    role: str,
) -> Block | None:
    """The single capability rule for one purpose, one source kind and one model."""
    if kind == SOURCE_KIND_AGENT:
        if provider is None:
            return None
        from app.gateway.capabilities import Capability

        reason = agent_unsupported_reason(provider, Capability(definition.needs))
        if not reason:
            return None
        code = _CAPABILITY_BLOCK_CODES.get(definition.needs, "capability_unsupported")
        return Block(code, reason)
    allowed = purpose_allowed_models(definition, role)
    if allowed is not None and model_id not in allowed:
        return Block(
            "model_restricted",
            f"Model '{model_id}' is not in the note-generation model list for your account. "
            "Choose a listed model for this step.",
        )
    if definition.needs == "vision":
        from app.gateway.capabilities import model_accepts_images

        if not model_accepts_images(model_id):
            return Block(
                "vision_unsupported",
                f"Model '{model_id}' does not accept images. "
                "Choose a model that accepts images for this step.",
            )
    return None


def _blocked_purposes(
    purposes: Mapping[str, PurposeDefinition],
    *,
    kind: str,
    provider: AgentProvider | None,
    model_id: str,
    role: str,
) -> dict[str, Block]:
    blocked: dict[str, Block] = {}
    for definition in purposes.values():
        block = _purpose_block(
            definition, kind=kind, provider=provider, model_id=model_id, role=role
        )
        if block is not None:
            blocked[definition.purpose_id] = block
    return blocked


def _endpoint_source(
    endpoint: EndpointRuntimeConfig, role: str, purposes: Mapping[str, PurposeDefinition]
) -> CatalogSource:
    label = endpoint.display_name or endpoint.endpoint_id
    is_default = endpoint.is_active
    if not endpoint.enabled:
        usable, code, reason = (
            False,
            "endpoint_disabled",
            f"Endpoint '{label}' is disabled. Enable it or choose another endpoint.",
        )
    elif not is_default and not (endpoint.api_key or "").strip():
        usable, code, reason = (
            False,
            "endpoint_key_missing",
            endpoint_not_configured_message(label),
        )
    else:
        usable, code, reason = True, "", ""
    models: list[CatalogEntry] = []
    seen: set[str] = set()
    for model_id in endpoint.model_ids:
        if not isinstance(model_id, str) or not model_id or model_id in seen:
            continue
        seen.add(model_id)
        options = tuple(ProviderOption(effort, effort) for effort in supported_efforts(model_id))
        models.append(
            CatalogEntry(
                id=model_id,
                label=model_id,
                thinking_options=options,
                blocked=_blocked_purposes(
                    purposes, kind=SOURCE_KIND_ENDPOINT, provider=None, model_id=model_id, role=role
                ),
            )
        )
    return CatalogSource(
        source=endpoint.endpoint_id,
        provider_id=PI_ID,
        endpoint_id=endpoint.endpoint_id,
        label=label,
        kind=SOURCE_KIND_ENDPOINT,
        is_default=is_default,
        usable=usable,
        code=code,
        reason=reason,
        models=tuple(models),
        driver=endpoint.driver,
    )


def _agent_catalog_source(
    provider: AgentProvider, role: str, purposes: Mapping[str, PurposeDefinition]
) -> CatalogSource:
    if not provider.enabled:
        usable, code, reason = (
            False,
            "provider_disabled",
            f"Agent Provider '{provider.label}' is disabled. "
            "Enable it in Settings → Agent Providers.",
        )
    elif not provider.available:
        usable, code, reason = (
            False,
            provider.unavailable_code or "provider_unavailable",
            provider.unavailable_reason or f"Agent Provider '{provider.label}' is unavailable.",
        )
    else:
        usable, code, reason = True, "", ""
    models: list[CatalogEntry] = []
    for model in provider.models:
        if model.hidden:
            continue
        options = model.thinking_options or provider.thinking_options
        models.append(
            CatalogEntry(
                id=model.id,
                label=model.label,
                thinking_options=options,
                blocked=_blocked_purposes(
                    purposes,
                    kind=SOURCE_KIND_AGENT,
                    provider=provider,
                    model_id=model.id,
                    role=role,
                ),
            )
        )
    return CatalogSource(
        source=agent_source(provider.provider_id),
        provider_id=provider.provider_id,
        endpoint_id="",
        label=provider.label,
        kind=SOURCE_KIND_AGENT,
        is_default=False,
        usable=usable,
        code=code,
        reason=reason,
        models=tuple(models),
    )


def load_model_catalog(clerk_user_id: str, *, role: str = "user") -> ModelCatalog:
    """Build the catalog from the user's Endpoints and the external Agent Providers."""
    hidden = plugin_registry.hidden(clerk_user_id)
    purposes = {item.purpose_id: item for item in list_purposes() if item.plugin not in hidden}
    endpoints = sorted(allowed_endpoints(clerk_user_id), key=lambda endpoint: not endpoint.is_active)
    sources = [_endpoint_source(endpoint, role, purposes) for endpoint in endpoints]
    for provider in list_agent_providers(clerk_user_id):
        if provider.provider_id == PI_ID:
            continue
        sources.append(_agent_catalog_source(provider, role, purposes))
    return ModelCatalog(tuple(sources), purposes)
