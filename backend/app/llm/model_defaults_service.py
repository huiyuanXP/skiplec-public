"""Per-purpose default models stored as Profile references.

A purpose default names a Profile; resolution validates that Profile's Provider,
Endpoint, model and capability against the user's current catalog. External
Agent Profiles are valid in the self-hosted edition when the Provider is
available, the model is visible and the Provider serves the purpose's capability.
Settings report fallback candidates and invalidated Profiles. Dispatch requires
the saved source to stay usable and carries the Agent Provider error otherwise.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.core.config import settings as app_settings
from app.llm import profile_store
from app.llm.endpoint_config_service import (
    EndpointRuntimeConfig,
    allowed_endpoints,
    canonical_endpoint_id,
    platform_model_ids,
    resolve_endpoint_for_dispatch,
)
from app.llm.model_source import agent_source
from app.llm.profile_service import ensure_pi_profile
from app.llm.profile_store import Profile
from app.llm.purpose_registry import PurposeDefinition, get_purpose, list_purposes


@dataclass(frozen=True)
class InvalidatedModelDefault:
    profile_id: str
    profile_name: str
    endpoint_id: str
    model: str
    reason: str


@dataclass(frozen=True)
class ResolvedModelDefault:
    endpoint_id: str
    model: str
    source: str
    profile: Profile | None = None
    invalidated: InvalidatedModelDefault | None = None


class _AgentCatalog:
    """Lazily reads the Agent Provider catalog at most once per request."""

    def __init__(self, clerk_user_id: str) -> None:
        self.clerk_user_id = clerk_user_id
        self._providers: dict[str, object] | None = None

    def providers(self) -> dict[str, object]:
        if self._providers is None:
            from app.llm.agent_provider_registry import list_agent_providers

            self._providers = {
                provider.provider_id: provider
                for provider in list_agent_providers(self.clerk_user_id)
            }
        return self._providers


def _purpose_definition(purpose: str) -> PurposeDefinition:
    definition = get_purpose(purpose)
    if definition is None:
        raise LookupError(f"Unknown purpose: {purpose}")
    return definition


def _endpoint_model_ids(endpoint: EndpointRuntimeConfig) -> list[str]:
    return [model for model in endpoint.model_ids if model]


def _resolves_to(model: str, endpoint: EndpointRuntimeConfig, allowed: frozenset[str] | None) -> bool:
    return model in endpoint.model_ids and (allowed is None or model in allowed)


def _endpoints_by_id(endpoints: list[EndpointRuntimeConfig]) -> dict[str, EndpointRuntimeConfig]:
    return {canonical_endpoint_id(endpoint.endpoint_id): endpoint for endpoint in endpoints}


def _external_reason(
    profile: Profile,
    definition: PurposeDefinition,
    catalog: _AgentCatalog | None,
) -> str | None:
    if app_settings.is_hosted_mode:
        return "provider_unsupported"
    if catalog is None:
        return "provider_unavailable"
    from app.gateway.capabilities import Capability
    from app.llm.agent_provider_registry import AgentProvider, agent_unsupported_reason

    provider = catalog.providers().get(profile.provider_id)
    if not isinstance(provider, AgentProvider) or not provider.enabled or not provider.available:
        return "provider_unavailable"
    if not any(item.id == profile.model and not item.hidden for item in provider.models):
        return "model_unavailable"
    if agent_unsupported_reason(provider, Capability(definition.needs)):
        return "provider_unsupported"
    return None


def _invalid_reason(
    endpoints: dict[str, EndpointRuntimeConfig],
    profile: Profile,
    allowed: frozenset[str] | None,
    definition: PurposeDefinition,
    catalog: _AgentCatalog | None,
) -> str | None:
    if profile.provider_id != "pi":
        return _external_reason(profile, definition, catalog)
    endpoint = endpoints.get(canonical_endpoint_id(profile.endpoint_id))
    if endpoint is None:
        return "endpoint_missing"
    if not endpoint.enabled:
        return "endpoint_disabled"
    if not _resolves_to(profile.model, endpoint, allowed):
        return "model_unavailable"
    return None


def _candidate_endpoints(endpoints: list[EndpointRuntimeConfig]) -> list[EndpointRuntimeConfig]:
    ordered = sorted(endpoints, key=lambda endpoint: not endpoint.is_active)
    return [
        endpoint
        for endpoint in ordered
        if endpoint.enabled and (endpoint.is_active or bool(endpoint.api_key))
    ]


def _purpose_allowed_models(definition: PurposeDefinition, role: str) -> frozenset[str] | None:
    if role != "admin" and definition.platform_note_models:
        if app_settings.is_hosted_mode:
            return frozenset(platform_model_ids())
        from app.document_parsing.helpers import USER_NOTE_GENERATION_MODELS

        return frozenset(str(model["id"]) for model in USER_NOTE_GENERATION_MODELS if model.get("id"))
    return None


def _fallback_pair(
    allowed: frozenset[str] | None, endpoints: list[EndpointRuntimeConfig]
) -> tuple[str, str]:
    for endpoint in _candidate_endpoints(endpoints):
        for model in _endpoint_model_ids(endpoint):
            if allowed is None or model in allowed:
                return endpoint.endpoint_id, model
    return "", ""


def _resolve(
    definition: PurposeDefinition,
    stored_profile_id: str | None,
    profiles: dict[str, Profile],
    endpoints: list[EndpointRuntimeConfig],
    role: str,
    catalog: _AgentCatalog | None = None,
    *,
    saved: dict[str, str | None] | None = None,
    visited: frozenset[str] = frozenset(),
) -> ResolvedModelDefault:
    allowed = _purpose_allowed_models(definition, role)
    invalidated = None
    profile = profiles.get(stored_profile_id) if stored_profile_id else None
    if profile is not None:
        reason = _invalid_reason(
            _endpoints_by_id(endpoints), profile, allowed, definition, catalog
        )
        if reason is None:
            if profile.provider_id != "pi":
                return ResolvedModelDefault(
                    agent_source(profile.provider_id),
                    profile.model,
                    "saved",
                    profile,
                )
            # The stored Profile keeps its own endpoint id; the resolved default uses the
            # current endpoint vocabulary (the hosted platform alias maps to builtin).
            return ResolvedModelDefault(
                canonical_endpoint_id(profile.endpoint_id),
                profile.model,
                "saved",
                profile,
            )
        if profile.provider_id != "pi":
            endpoint_label = agent_source(profile.provider_id)
        elif reason == "provider_unsupported":
            endpoint_label = ""
        else:
            endpoint_label = canonical_endpoint_id(profile.endpoint_id)
        invalidated = InvalidatedModelDefault(
            profile.profile_id,
            profile.name,
            endpoint_label,
            profile.model,
            reason,
        )
    endpoint_id, model = _fallback_pair(allowed, endpoints)
    fallback = definition.fallback_purpose
    if fallback and fallback not in visited and fallback != definition.purpose_id:
        fallback_definition = get_purpose(fallback)
        if fallback_definition is not None:
            resolved = _resolve(
                fallback_definition,
                (saved or {}).get(fallback),
                profiles,
                endpoints,
                role,
                catalog,
                saved=saved,
                visited=visited | {definition.purpose_id},
            )
            if resolved.endpoint_id and resolved.model:
                endpoint_id, model = resolved.endpoint_id, resolved.model
            # Following a disabled choice must fail like that choice, not spend on another endpoint.
            invalidated = invalidated or resolved.invalidated
    return ResolvedModelDefault(endpoint_id, model, "fallback", None, invalidated)


def migrate_legacy_translation_default(clerk_user_id: str, username: str) -> dict[str, str | None]:
    """Copy a translation endpoint/model from the legacy settings file into purpose defaults once."""
    saved = profile_store.list_purpose_defaults(clerk_user_id)
    if "translation" in saved:
        return saved
    from app.paper_reader.settings_service import read_legacy_translation_model

    legacy = read_legacy_translation_model(username)
    profile_id = None
    if legacy is not None:
        endpoint_id, model = legacy
        profile = ensure_pi_profile(clerk_user_id, canonical_endpoint_id(endpoint_id), model)
        profile_id = profile.profile_id
    # A null row records the completed lookup so later reads skip the legacy file.
    profile_store.seed_purpose_default(clerk_user_id, "translation", profile_id)
    return profile_store.list_purpose_defaults(clerk_user_id)


def _resolve_all(
    saved: dict[str, str | None],
    profiles: list[Profile],
    endpoints: list[EndpointRuntimeConfig],
    role: str,
    definitions: list[PurposeDefinition],
    catalog: _AgentCatalog,
) -> dict[str, ResolvedModelDefault]:
    profiles_by_id = {profile.profile_id: profile for profile in profiles}
    return {
        definition.purpose_id: _resolve(
            definition,
            saved.get(definition.purpose_id),
            profiles_by_id,
            endpoints,
            role,
            catalog,
            saved=saved,
        )
        for definition in definitions
    }


def _external_dispatch_default(
    clerk_user_id: str,
    definition: PurposeDefinition,
    profile: Profile,
    catalog: _AgentCatalog,
) -> ResolvedModelDefault:
    """Keep a saved external Profile selected and explain why dispatch cannot use it."""
    from app.gateway.capabilities import Capability
    from app.gateway.errors import AgentProviderError
    from app.llm.agent_provider_registry import AgentProvider, agent_unsupported_reason, require_agent_model

    source = agent_source(profile.provider_id)
    providers = catalog.providers()
    provider = require_agent_model(
        clerk_user_id,
        source,
        profile.model,
        providers={key: value for key, value in providers.items() if isinstance(value, AgentProvider)},
    )
    reason = agent_unsupported_reason(provider, Capability(definition.needs))
    if reason:
        raise AgentProviderError(
            "capability_unsupported", reason, provider=provider.provider_id
        )
    return ResolvedModelDefault(source, profile.model, "saved", profile)


def resolve_model_default(
    clerk_user_id: str, username: str, purpose: str, *, role: str = "user"
) -> ResolvedModelDefault:
    definition = _purpose_definition(purpose)
    saved = (
        migrate_legacy_translation_default(clerk_user_id, username)
        if purpose == "translation"
        else profile_store.list_purpose_defaults(clerk_user_id)
    )
    profiles = profile_store.list_profiles(clerk_user_id)
    endpoints = allowed_endpoints(clerk_user_id)
    catalog = _AgentCatalog(clerk_user_id)
    resolved = _resolve_all(saved, profiles, endpoints, role, [definition], catalog)[purpose]
    invalidated = resolved.invalidated
    if not app_settings.is_local_mode or invalidated is None:
        return resolved
    profile = next((item for item in profiles if item.profile_id == invalidated.profile_id), None)
    if profile is not None and profile.provider_id != "pi":
        return _external_dispatch_default(clerk_user_id, definition, profile, catalog)
    if invalidated.reason in ("endpoint_missing", "endpoint_disabled"):
        endpoint_id = resolve_endpoint_for_dispatch(clerk_user_id, invalidated.endpoint_id, None)
        # The user restored the Endpoint between the settings snapshot and the dispatch check.
        return ResolvedModelDefault(endpoint_id, invalidated.model, "saved", profile)
    return resolved


def resolve_model_defaults(
    clerk_user_id: str, username: str, *, role: str = "user"
) -> dict[str, ResolvedModelDefault]:
    saved = migrate_legacy_translation_default(clerk_user_id, username)
    profiles = profile_store.list_profiles(clerk_user_id)
    endpoints = allowed_endpoints(clerk_user_id)
    catalog = _AgentCatalog(clerk_user_id)
    return _resolve_all(saved, profiles, endpoints, role, list_purposes(), catalog)


def _validate_endpoint_model(
    endpoints: list[EndpointRuntimeConfig],
    endpoint_id: str,
    model: str,
    allowed: frozenset[str] | None,
) -> EndpointRuntimeConfig:
    canonical = canonical_endpoint_id(endpoint_id)
    endpoint = _endpoints_by_id(endpoints).get(canonical)
    if endpoint is None:
        raise ValueError(f"Unknown endpoint: {endpoint_id}")
    if not endpoint.enabled:
        raise ValueError("Endpoint is disabled")
    if not _resolves_to(model, endpoint, allowed):
        raise ValueError("Model is not available for this endpoint")
    return endpoint


def _validate_external_profile(
    clerk_user_id: str,
    definition: PurposeDefinition,
    profile: Profile,
    catalog: _AgentCatalog,
) -> Profile:
    from app.gateway.capabilities import Capability
    from app.gateway.errors import AgentProviderError
    from app.llm.agent_provider_registry import AgentProvider, agent_unsupported_reason, require_agent_model

    source = agent_source(profile.provider_id)
    providers = catalog.providers()
    try:
        provider = require_agent_model(
            clerk_user_id,
            source,
            profile.model,
            providers={
                key: value for key, value in providers.items() if isinstance(value, AgentProvider)
            },
        )
    except AgentProviderError as exc:
        raise ValueError(exc.message) from exc
    reason = agent_unsupported_reason(provider, Capability(definition.needs))
    if reason:
        raise ValueError(reason)
    return profile


def _validate_profile(
    clerk_user_id: str,
    definition: PurposeDefinition,
    profiles: list[Profile],
    profile_id: str,
    endpoints: list[EndpointRuntimeConfig],
    allowed: frozenset[str] | None,
    catalog: _AgentCatalog,
) -> Profile:
    profile = next((item for item in profiles if item.profile_id == profile_id), None)
    if profile is None:
        raise ValueError(f"Unknown profile: {profile_id}")
    if profile.provider_id != "pi":
        return _validate_external_profile(clerk_user_id, definition, profile, catalog)
    reason = _invalid_reason(
        _endpoints_by_id(endpoints), profile, allowed, definition, catalog
    )
    if reason == "endpoint_missing":
        raise ValueError(f"Unknown endpoint: {profile.endpoint_id}")
    if reason == "endpoint_disabled":
        raise ValueError("Endpoint is disabled")
    if reason == "model_unavailable":
        raise ValueError("Model is not available for this endpoint")
    return profile


def save_profile_default(
    clerk_user_id: str,
    username: str,
    purpose: str,
    profile_id: str | None,
    *,
    role: str = "user",
) -> dict[str, ResolvedModelDefault]:
    """Bind a purpose to one of the user's Profiles; None returns it to the automatic choice."""
    definition = _purpose_definition(purpose)
    endpoints = allowed_endpoints(clerk_user_id)
    saved = migrate_legacy_translation_default(clerk_user_id, username)
    profiles = profile_store.list_profiles(clerk_user_id)
    catalog = _AgentCatalog(clerk_user_id)
    if profile_id is not None:
        _validate_profile(
            clerk_user_id,
            definition,
            profiles,
            profile_id,
            endpoints,
            _purpose_allowed_models(definition, role),
            catalog,
        )
    profile_store.save_purpose_default(clerk_user_id, purpose, profile_id)
    return _resolve_all(
        {**saved, purpose: profile_id}, profiles, endpoints, role, list_purposes(), catalog
    )


def save_model_default(
    clerk_user_id: str,
    username: str,
    purpose: str,
    endpoint_id: str,
    model: str,
    *,
    role: str = "user",
) -> dict[str, ResolvedModelDefault]:
    """Bind a purpose to a plain pi Profile for this Endpoint and model, creating it when missing."""
    definition = _purpose_definition(purpose)
    endpoints = allowed_endpoints(clerk_user_id)
    endpoint = _validate_endpoint_model(
        endpoints, endpoint_id, model, _purpose_allowed_models(definition, role)
    )
    saved = migrate_legacy_translation_default(clerk_user_id, username)
    profile = ensure_pi_profile(clerk_user_id, endpoint.endpoint_id, model)
    profile_store.save_purpose_default(clerk_user_id, purpose, profile.profile_id)
    profiles = profile_store.list_profiles(clerk_user_id)
    catalog = _AgentCatalog(clerk_user_id)
    return _resolve_all(
        {**saved, purpose: profile.profile_id}, profiles, endpoints, role, list_purposes(), catalog
    )
