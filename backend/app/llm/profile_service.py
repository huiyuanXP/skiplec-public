"""Profile lifecycle: one place validates and stores named Provider, model and prompt bundles."""

from __future__ import annotations

from uuid import uuid4

from app.llm import profile_store
from app.llm.agent_provider_registry import PI_ID, get_agent_provider, offered_thinking
from app.llm.endpoint_config_service import canonical_endpoint_id
from app.llm.model_efforts import supported_efforts
from app.llm.model_source import join_source, split_source
from app.persistence.locking import named_lock

_MAX_NAME = 120
_MAX_PROVIDER_ID = 64
_MAX_ENDPOINT_ID = 64
_MAX_MODEL = 256
_MAX_MODE = 128
_MAX_THINKING = 128
_MAX_SYSTEM_PROMPT = 50000


class ProfileNotFoundError(LookupError):
    pass


class ProfileValidationError(ValueError):
    pass


def _required_text(value: str, field: str, max_length: int) -> str:
    text = value.strip()
    if not text:
        raise ProfileValidationError(f"{field} is required.")
    if len(text) > max_length:
        raise ProfileValidationError(f"{field} must be at most {max_length} characters.")
    return text


def _checked_text(value: str, field: str, max_length: int) -> str:
    if len(value) > max_length:
        raise ProfileValidationError(f"{field} must be at most {max_length} characters.")
    return value


def _validated_pi_thinking(model: str, thinking: str) -> None:
    """pi models accept only the thinking efforts the model declares."""
    if thinking and thinking not in supported_efforts(model):
        raise ProfileValidationError(
            f"Thinking option '{thinking}' is not available for model '{model}'."
        )


def _validated_profile(
    clerk_user_id: str,
    *,
    profile_id: str,
    name: str,
    provider_id: str,
    model: str,
    endpoint_id: str = "",
    mode: str = "",
    thinking: str = "",
    system_prompt: str = "",
) -> profile_store.Profile:
    clean_name = _required_text(name, "Name", _MAX_NAME)
    clean_provider_id = _required_text(provider_id, "Agent Provider", _MAX_PROVIDER_ID)
    clean_model = _required_text(model, "Model", _MAX_MODEL)
    clean_mode = _checked_text(mode, "Mode", _MAX_MODE)
    clean_thinking = _checked_text(thinking, "Thinking option", _MAX_THINKING)
    clean_system_prompt = _checked_text(system_prompt, "System prompt", _MAX_SYSTEM_PROMPT)

    provider = get_agent_provider(clerk_user_id, clean_provider_id)
    if provider is None:
        raise ProfileValidationError(f"Unknown Agent Provider: {clean_provider_id}")
    if not provider.available:
        reason = provider.unavailable_reason or "it is not available on this host"
        raise ProfileValidationError(
            f"Agent Provider '{clean_provider_id}' is unavailable: {reason}"
        )
    if not provider.enabled:
        raise ProfileValidationError(f"Agent Provider '{clean_provider_id}' is disabled.")

    if clean_provider_id == PI_ID:
        resolved_endpoint_id = canonical_endpoint_id(endpoint_id)
        if len(resolved_endpoint_id) > _MAX_ENDPOINT_ID:
            raise ProfileValidationError(
                f"Endpoint must be at most {_MAX_ENDPOINT_ID} characters."
            )
        if not any(
            entry.id == clean_model
            and entry.endpoint_id == resolved_endpoint_id
            and not entry.hidden
            for entry in provider.models
        ):
            raise ProfileValidationError(
                f"Model '{clean_model}' is not available for Endpoint '{resolved_endpoint_id}'."
            )
        _validated_pi_thinking(clean_model, clean_thinking)
        clean_endpoint_id = resolved_endpoint_id
    else:
        if endpoint_id.strip():
            raise ProfileValidationError(
                f"Endpoint must be empty for Agent Provider '{clean_provider_id}'."
            )
        catalog_model = next(
            (entry for entry in provider.models if entry.id == clean_model and not entry.hidden),
            None,
        )
        if catalog_model is None:
            raise ProfileValidationError(
                f"Model '{clean_model}' is not available for Agent Provider '{clean_provider_id}'."
            )
        if provider.modes and clean_mode and clean_mode not in {option.id for option in provider.modes}:
            raise ProfileValidationError(
                f"Mode '{clean_mode}' is not available for Agent Provider '{clean_provider_id}'."
            )
        offered = offered_thinking(provider, clean_model)
        if offered and clean_thinking and clean_thinking not in offered:
            raise ProfileValidationError(
                f"Thinking option '{clean_thinking}' is not available for Agent Provider '{clean_provider_id}'."
            )
        clean_endpoint_id = ""

    return profile_store.Profile(
        profile_id=profile_id,
        name=clean_name,
        provider_id=clean_provider_id,
        endpoint_id=clean_endpoint_id,
        model=clean_model,
        mode=clean_mode,
        thinking=clean_thinking,
        system_prompt=clean_system_prompt,
    )


def create_profile(
    clerk_user_id: str,
    *,
    name: str,
    provider_id: str,
    model: str,
    endpoint_id: str = "",
    mode: str = "",
    thinking: str = "",
    system_prompt: str = "",
) -> profile_store.Profile:
    profile = _validated_profile(
        clerk_user_id,
        profile_id=uuid4().hex,
        name=name,
        provider_id=provider_id,
        model=model,
        endpoint_id=endpoint_id,
        mode=mode,
        thinking=thinking,
        system_prompt=system_prompt,
    )
    profile_store.insert_profile(clerk_user_id, profile)
    return profile


def update_profile(
    clerk_user_id: str,
    profile_id: str,
    *,
    name: str,
    provider_id: str,
    model: str,
    endpoint_id: str = "",
    mode: str = "",
    thinking: str = "",
    system_prompt: str = "",
) -> profile_store.Profile:
    if profile_store.get_profile(clerk_user_id, profile_id) is None:
        raise ProfileNotFoundError(f"Profile not found: {profile_id}")
    profile = _validated_profile(
        clerk_user_id,
        profile_id=profile_id,
        name=name,
        provider_id=provider_id,
        model=model,
        endpoint_id=endpoint_id,
        mode=mode,
        thinking=thinking,
        system_prompt=system_prompt,
    )
    if not profile_store.update_profile(clerk_user_id, profile):
        raise ProfileNotFoundError(f"Profile not found: {profile_id}")
    return profile


def delete_profile(clerk_user_id: str, profile_id: str) -> None:
    if not profile_store.delete_profile(clerk_user_id, profile_id):
        raise ProfileNotFoundError(f"Profile not found: {profile_id}")


def profile_source(profile: profile_store.Profile) -> str:
    """The source string a Profile selects: its Provider and canonical Endpoint."""
    return join_source(profile.provider_id, canonical_endpoint_id(profile.endpoint_id))


def _source_key(source: str) -> str:
    provider_id, endpoint_id = split_source(source)
    return join_source(provider_id, canonical_endpoint_id(endpoint_id))


def session_profile(
    clerk_user_id: str, purpose: str, source: str, model: str
) -> profile_store.Profile | None:
    """The Profile whose Mode and system prompt apply to a session turn for this source and model.

    A purpose default with the same source and model wins. Otherwise the one
    Profile of that source and model that carries a Mode or system prompt is
    used; several or none leave the turn without a Profile.
    """
    wanted_source = _source_key(source)
    default_id = profile_store.list_purpose_defaults(clerk_user_id).get(purpose)
    profiles = profile_store.list_profiles(clerk_user_id)
    if default_id:
        default = next((profile for profile in profiles if profile.profile_id == default_id), None)
        if (
            default is not None
            and profile_source(default) == wanted_source
            and default.model == model
        ):
            return default
    matching = [
        profile
        for profile in profiles
        if profile_source(profile) == wanted_source
        and profile.model == model
        and (profile.mode or profile.system_prompt)
    ]
    return matching[0] if len(matching) == 1 else None


def ensure_profile(
    clerk_user_id: str, source: str, model: str, thinking: str = ""
) -> profile_store.Profile:
    """Reuse the bare Profile for this source, model and thinking, or create one."""
    provider_id, endpoint_id = split_source(source)
    if provider_id == PI_ID:
        resolved_endpoint_id = canonical_endpoint_id(endpoint_id)
        _validated_pi_thinking(model, thinking)
        prefix = ""
    else:
        resolved_endpoint_id = ""
        provider = get_agent_provider(clerk_user_id, provider_id)
        prefix = f"{provider.label if provider is not None else provider_id} · "
    suffix = f" · {thinking}" if thinking else ""
    name = f"{prefix}{model}{suffix}"[:_MAX_NAME]
    # A page load can ask for the same missing profile twice at once.
    with named_lock(f"profile:{clerk_user_id}"):
        for profile in profile_store.list_profiles(clerk_user_id):
            if (
                profile.provider_id == provider_id
                and profile.endpoint_id == resolved_endpoint_id
                and profile.model == model
                and profile.thinking == thinking
                and profile.mode == ""
                and profile.system_prompt == ""
            ):
                return profile
        profile = profile_store.Profile(
            profile_id=uuid4().hex,
            name=name,
            provider_id=provider_id,
            endpoint_id=resolved_endpoint_id,
            model=model,
            thinking=thinking,
        )
        profile_store.insert_profile(clerk_user_id, profile)
        return profile
