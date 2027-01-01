"""Per-purpose default models stored as Profile references.

A purpose default names a Profile; resolution asks the user's model catalog
whether that Profile's source and model can serve the purpose. Settings report
fallback candidates and invalidated Profiles. Dispatch requires the saved
source and model to stay usable and raises the reason otherwise.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.core.config import settings as app_settings
from app.llm import profile_store
from app.llm.agent_provider_registry import PI_ID
from app.llm.endpoint_config_service import (
    ENDPOINT_NOT_CONFIGURED_DETAIL,
    BuiltinEndpointNotConfiguredError,
    DispatchSelectionError,
    canonical_endpoint_id,
    resolve_endpoint_for_dispatch,
)
from app.llm.model_catalog import (
    SOURCE_KIND_ENDPOINT,
    Block,
    ModelCatalog,
    load_model_catalog,
)
from app.llm.model_source import join_source, split_source
from app.llm.profile_service import ensure_profile, profile_source
from app.llm.profile_store import Profile
from app.llm.purpose_registry import PurposeDefinition

_CAPABILITY_BLOCK_CODES = frozenset(
    {"tools_unsupported", "sessions_unsupported", "vision_unsupported", "capability_unsupported"}
)
_ENDPOINT_BLOCK_REASONS = {
    "source_missing": "endpoint_missing",
    "endpoint_disabled": "endpoint_disabled",
    "endpoint_key_missing": "model_unavailable",
    "model_unavailable": "model_unavailable",
    "model_restricted": "model_unavailable",
}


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
    thinking: str = ""


def _purpose_definition(catalog: ModelCatalog, purpose: str) -> PurposeDefinition:
    definition = catalog.purposes.get(purpose)
    if definition is None or not definition.defaultable:
        raise LookupError(f"Unknown purpose: {purpose}")
    return definition


def _defaultable_purposes(catalog: ModelCatalog) -> list[PurposeDefinition]:
    return [definition for definition in catalog.purposes.values() if definition.defaultable]


def _invalid_reason_code(block: Block, *, is_agent: bool) -> str:
    if block.code in _CAPABILITY_BLOCK_CODES:
        return "provider_unsupported"
    if is_agent:
        if block.code in ("model_unavailable", "model_restricted"):
            return "model_unavailable"
        return "provider_unavailable"
    return _ENDPOINT_BLOCK_REASONS.get(block.code, "model_unavailable")


def _fallback_choice(definition: PurposeDefinition, catalog: ModelCatalog) -> tuple[str, str, str]:
    for source in catalog.sources:
        if source.kind != SOURCE_KIND_ENDPOINT or not source.usable:
            continue
        for entry in source.models:
            if catalog.check(definition.purpose_id, source.source, entry.id) is None:
                return source.endpoint_id, entry.id, ""
    return "", "", ""


def _resolve(
    definition: PurposeDefinition,
    stored_profile_id: str | None,
    profiles: dict[str, Profile],
    catalog: ModelCatalog,
    *,
    saved: dict[str, str | None] | None = None,
    visited: frozenset[str] = frozenset(),
) -> ResolvedModelDefault:
    invalidated = None
    profile = profiles.get(stored_profile_id) if stored_profile_id else None
    if profile is not None:
        source = profile_source(profile)
        is_agent = profile.provider_id != PI_ID
        block = catalog.check(definition.purpose_id, source, profile.model)
        if block is None:
            return ResolvedModelDefault(
                source, profile.model, "saved", profile, thinking=profile.thinking
            )
        reason = _invalid_reason_code(block, is_agent=is_agent)
        if is_agent:
            endpoint_label = source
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
    endpoint_id, model, thinking = _fallback_choice(definition, catalog)
    fallback = definition.fallback_purpose
    if fallback and fallback not in visited and fallback != definition.purpose_id:
        fallback_definition = catalog.purposes.get(fallback)
        if fallback_definition is not None:
            resolved = _resolve(
                fallback_definition,
                (saved or {}).get(fallback),
                profiles,
                catalog,
                saved=saved,
                visited=visited | {definition.purpose_id},
            )
            if resolved.endpoint_id and resolved.model:
                endpoint_id, model, thinking = resolved.endpoint_id, resolved.model, resolved.thinking
            # Following a disabled choice must fail like that choice, not spend on another endpoint.
            invalidated = invalidated or resolved.invalidated
    return ResolvedModelDefault(
        endpoint_id, model, "fallback", None, invalidated, thinking=thinking
    )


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
        profile = ensure_profile(clerk_user_id, canonical_endpoint_id(endpoint_id), model)
        profile_id = profile.profile_id
    # A null row records the completed lookup so later reads skip the legacy file.
    profile_store.seed_purpose_default(clerk_user_id, "translation", profile_id)
    return profile_store.list_purpose_defaults(clerk_user_id)


def _resolve_all(
    saved: dict[str, str | None],
    profiles: list[Profile],
    catalog: ModelCatalog,
    definitions: list[PurposeDefinition],
) -> dict[str, ResolvedModelDefault]:
    profiles_by_id = {profile.profile_id: profile for profile in profiles}
    return {
        definition.purpose_id: _resolve(
            definition,
            saved.get(definition.purpose_id),
            profiles_by_id,
            catalog,
            saved=saved,
        )
        for definition in definitions
    }


def _external_dispatch_default(
    clerk_user_id: str,
    definition: PurposeDefinition,
    profile: Profile,
) -> ResolvedModelDefault:
    """Keep a saved external Profile selected and explain why dispatch cannot use it."""
    from app.gateway.capabilities import Capability
    from app.gateway.errors import AgentProviderError
    from app.llm.agent_provider_registry import (
        AgentProvider,
        agent_unsupported_reason,
        list_agent_providers,
        require_agent_model,
    )

    source = join_source(profile.provider_id, "")
    providers = {
        provider.provider_id: provider
        for provider in list_agent_providers(clerk_user_id)
        if isinstance(provider, AgentProvider)
    }
    provider = require_agent_model(
        clerk_user_id, source, profile.model, providers=providers
    )
    reason = agent_unsupported_reason(provider, Capability(definition.needs))
    if reason:
        raise AgentProviderError(
            "capability_unsupported", reason, provider=provider.provider_id
        )
    return ResolvedModelDefault(
        source, profile.model, "saved", profile, thinking=profile.thinking
    )


def resolve_model_default(
    clerk_user_id: str, username: str, purpose: str, *, role: str = "user"
) -> ResolvedModelDefault:
    catalog = load_model_catalog(clerk_user_id, role=role)
    definition = _purpose_definition(catalog, purpose)
    saved = (
        migrate_legacy_translation_default(clerk_user_id, username)
        if purpose == "translation"
        else profile_store.list_purpose_defaults(clerk_user_id)
    )
    profiles = profile_store.list_profiles(clerk_user_id)
    resolved = _resolve_all(saved, profiles, catalog, [definition])[purpose]
    invalidated = resolved.invalidated
    if not app_settings.is_local_mode or invalidated is None:
        return resolved
    profile = next((item for item in profiles if item.profile_id == invalidated.profile_id), None)
    if profile is not None and profile.provider_id != PI_ID:
        return _external_dispatch_default(clerk_user_id, definition, profile)
    if invalidated.reason in ("endpoint_missing", "endpoint_disabled", "model_unavailable"):
        # Raises the reason, so the work never moves to a model the user did not choose.
        endpoint_id = resolve_endpoint_for_dispatch(
            clerk_user_id, invalidated.endpoint_id, invalidated.model
        )
        # Reached when the selection became valid after the catalog snapshot, or when only the
        # API key is missing; the gateway reports a missing key.
        return ResolvedModelDefault(
            endpoint_id,
            invalidated.model,
            "saved",
            profile,
            thinking=profile.thinking if profile is not None else "",
        )
    return resolved


def require_model_default(
    clerk_user_id: str, username: str, purpose: str, *, role: str = "user"
) -> ResolvedModelDefault:
    """Resolve a purpose default, or explain why no model is available."""
    resolved = resolve_model_default(clerk_user_id, username, purpose, role=role)
    if resolved.model:
        return resolved
    if app_settings.is_hosted_mode:
        raise BuiltinEndpointNotConfiguredError(ENDPOINT_NOT_CONFIGURED_DETAIL)
    raise DispatchSelectionError(
        "model_not_configured",
        resolved.endpoint_id,
        None,
        message="No model is set up yet. Add an API key and choose models in Settings → Models.",
    )


def resolve_model_defaults(
    clerk_user_id: str, username: str, *, role: str = "user"
) -> dict[str, ResolvedModelDefault]:
    saved = migrate_legacy_translation_default(clerk_user_id, username)
    profiles = profile_store.list_profiles(clerk_user_id)
    catalog = load_model_catalog(clerk_user_id, role=role)
    return _resolve_all(saved, profiles, catalog, _defaultable_purposes(catalog))


def save_profile_default(
    clerk_user_id: str,
    username: str,
    purpose: str,
    profile_id: str | None,
    *,
    role: str = "user",
) -> dict[str, ResolvedModelDefault]:
    """Bind a purpose to one of the user's Profiles; None returns it to the automatic choice."""
    catalog = load_model_catalog(clerk_user_id, role=role)
    definition = _purpose_definition(catalog, purpose)
    saved = migrate_legacy_translation_default(clerk_user_id, username)
    profiles = profile_store.list_profiles(clerk_user_id)
    if profile_id is not None:
        profile = next((item for item in profiles if item.profile_id == profile_id), None)
        if profile is None:
            raise ValueError(f"Unknown profile: {profile_id}")
        block = catalog.check(definition.purpose_id, profile_source(profile), profile.model)
        if block is not None:
            raise ValueError(block.reason)
    profile_store.save_purpose_default(clerk_user_id, purpose, profile_id)
    return _resolve_all(
        {**saved, purpose: profile_id}, profiles, catalog, _defaultable_purposes(catalog)
    )


def save_model_default(
    clerk_user_id: str,
    username: str,
    purpose: str,
    endpoint_id: str,
    model: str,
    thinking: str = "",
    *,
    role: str = "user",
) -> dict[str, ResolvedModelDefault]:
    """Bind a purpose to the bare Profile for this source, model and thinking."""
    catalog = load_model_catalog(clerk_user_id, role=role)
    definition = _purpose_definition(catalog, purpose)
    provider_id, raw_endpoint_id = split_source(endpoint_id)
    source = join_source(provider_id, canonical_endpoint_id(raw_endpoint_id))
    block = catalog.check(definition.purpose_id, source, model)
    if block is not None:
        raise ValueError(block.reason)
    saved = migrate_legacy_translation_default(clerk_user_id, username)
    profile = ensure_profile(clerk_user_id, source, model, thinking)
    profile_store.save_purpose_default(clerk_user_id, purpose, profile.profile_id)
    profiles = profile_store.list_profiles(clerk_user_id)
    return _resolve_all(
        {**saved, purpose: profile.profile_id}, profiles, catalog, _defaultable_purposes(catalog)
    )
