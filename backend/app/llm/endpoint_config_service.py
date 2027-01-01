from __future__ import annotations

import re
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from typing import TYPE_CHECKING
from urllib.parse import urlparse

from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, col, select

from app.auth.dependencies import account_role, has_admin_access
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, LLMProviderConfig, PlatformProviderConfig
from app.llm.model_efforts import supported_efforts
from app.llm.model_source import agent_provider_id, agent_source
from app.llm.url_security import validate_provider_base_url, validate_provider_models_url

if TYPE_CHECKING:
    from app.gateway.capabilities import Capability
    from app.llm.agent_provider_registry import AgentProvider

_ENDPOINT_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")

DEFAULT_MAX_OUTPUT_TOKENS = 32768
MAX_OUTPUT_TOKENS_LIMIT = 1_000_000


@dataclass(frozen=True)
class EndpointRuntimeConfig:
    endpoint_id: str
    display_name: str
    driver: str
    base_url: str
    models_url: str
    api_key: str
    default_model: str
    model_ids: list[str]
    is_active: bool
    is_system: bool = False
    enabled: bool = True
    sort_order: int | None = None
    # Last characters of the user's own stored key; the key itself never leaves the backend.
    api_key_hint: str = ""
    # Administrator-configured output cap for the hosted built-in endpoint; None is uncapped.
    max_output_tokens: int | None = None
    agent: AgentProvider | None = None


SYSTEM_ENDPOINT = EndpointRuntimeConfig(
    endpoint_id="openrouter",
    display_name="OpenRouter",
    driver="openai_chat",
    base_url="https://openrouter.ai/api/v1",
    models_url="",
    api_key="",
    default_model="openrouter/auto",
    model_ids=[],
    is_active=True,
    is_system=True,
    enabled=True,
)


def _key_hint(stored_key: str) -> str:
    return stored_key[-4:] if len(stored_key) >= 8 else ""


def _utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _is_data_api_runtime() -> bool:
    return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


# The hosted edition stores the administrator-managed built-in endpoint in a dedicated
# single-row table, so `llm_provider_configs` keeps its user foreign key untouched.
BUILTIN_ENDPOINT_ID = "builtin"
BUILTIN_ENDPOINT_ALIAS = "dmxapi"
BUILTIN_ENDPOINT_NAME = "内置"
ENDPOINT_NOT_CONFIGURED_DETAIL = (
    "The platform model service is not configured yet. Please contact the administrator."
)


def endpoint_not_configured_message(display_name: str | None) -> str:
    """The one wording for an endpoint missing its configuration or API key."""
    name = (display_name or "").strip() or "This endpoint"
    return f"{name} is not configured. Add its API key in Settings → Models."


def platform_model_ids() -> list[str]:
    """The model list the administrator configured for the built-in endpoint."""
    if not settings.is_hosted_mode:
        return []
    return next(
        (endpoint.model_ids for endpoint in _hosted_endpoints() if endpoint.endpoint_id == BUILTIN_ENDPOINT_ID),
        [],
    )


def _empty_builtin_endpoint() -> EndpointRuntimeConfig:
    """The hosted built-in endpoint before the administrator configures it: empty key, base URL and model list."""
    return EndpointRuntimeConfig(
        endpoint_id=BUILTIN_ENDPOINT_ID,
        display_name=BUILTIN_ENDPOINT_NAME,
        driver="openai_chat",
        base_url="",
        models_url="",
        api_key="",
        default_model="",
        model_ids=[],
        is_active=True,
        is_system=True,
        max_output_tokens=DEFAULT_MAX_OUTPUT_TOKENS,
    )


def _read_platform_row():
    """The administrator-managed endpoint row, or None before the first save.

    Persistence failures propagate so a Data API outage surfaces as an error;
    reporting the built-in endpoint as unconfigured here could tempt an
    administrator into re-saving and overwriting the stored key.
    """
    if _is_data_api_runtime():
        from app.persistence import platform_provider_config as data_api_platform

        return data_api_platform.read_platform_config()
    with Session(engine) as session:
        return session.get(PlatformProviderConfig, 1)


def validate_max_output_tokens(value: int) -> int:
    """Validate the administrator's per-call output-token cap."""
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError("max_output_tokens must be an integer")
    if value < 1 or value > MAX_OUTPUT_TOKENS_LIMIT:
        raise ValueError(f"max_output_tokens must be between 1 and {MAX_OUTPUT_TOKENS_LIMIT}")
    return value


def _stored_max_output_tokens(row) -> int:
    value = getattr(row, "max_output_tokens", None)
    if isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= MAX_OUTPUT_TOKENS_LIMIT:
        return value
    return DEFAULT_MAX_OUTPUT_TOKENS


def _platform_to_runtime(row) -> EndpointRuntimeConfig:
    """The stored platform row as the hosted built-in endpoint."""
    return EndpointRuntimeConfig(
        endpoint_id=BUILTIN_ENDPOINT_ID,
        display_name=BUILTIN_ENDPOINT_NAME,
        driver=row.driver or "openai_chat",
        base_url=row.base_url,
        models_url=row.models_url,
        api_key=row.api_key,
        default_model=row.default_model,
        model_ids=row.model_ids or [],
        is_active=True,
        is_system=True,
        api_key_hint=_key_hint(row.api_key),
        max_output_tokens=_stored_max_output_tokens(row),
    )


def _hosted_endpoints() -> list[EndpointRuntimeConfig]:
    row = _read_platform_row()
    if row is None:
        return [_empty_builtin_endpoint()]
    return [_platform_to_runtime(row)]


def validate_endpoint_id(endpoint_id: str) -> str:
    endpoint_id = endpoint_id.strip()
    if not _ENDPOINT_ID_RE.fullmatch(endpoint_id):
        raise ValueError("Endpoint id must use letters, numbers, dashes, or underscores")
    return endpoint_id


def _row_to_runtime(row: LLMProviderConfig) -> EndpointRuntimeConfig:
    return EndpointRuntimeConfig(
        endpoint_id=row.provider_id,
        display_name=row.display_name,
        driver=row.driver,
        base_url=row.base_url,
        models_url=row.models_url,
        api_key=row.api_key,
        default_model=row.default_model,
        model_ids=row.model_ids if row.model_ids is not None else [],
        is_active=row.is_active,
        is_system=row.provider_id == SYSTEM_ENDPOINT.endpoint_id,
        enabled=row.enabled,
        sort_order=row.sort_order,
        api_key_hint=_key_hint(row.api_key or ""),
    )


def _ordered(endpoints: list[EndpointRuntimeConfig]) -> list[EndpointRuntimeConfig]:
    """Explicitly ordered endpoints first by `sort_order`; the rest keep their default positions after them."""
    positioned = list(enumerate(endpoints))
    positioned.sort(
        key=lambda item: (item[1].sort_order is None, item[1].sort_order or 0, item[0]),
    )
    return [endpoint for _, endpoint in positioned]


def _runtime_list_from_rows(rows: dict[str, LLMProviderConfig]) -> list[EndpointRuntimeConfig]:
    endpoints = [_row_to_runtime(row) for row in rows.values()]
    if SYSTEM_ENDPOINT.endpoint_id not in rows:
        endpoints.append(replace(SYSTEM_ENDPOINT))
    active = next((endpoint for endpoint in endpoints if endpoint.is_active), None)
    if active is None:
        active_id = SYSTEM_ENDPOINT.endpoint_id
    else:
        active_id = active.endpoint_id
    endpoints = [
        replace(endpoint, is_active=endpoint.endpoint_id == active_id)
        for endpoint in endpoints
    ]
    return _ordered(endpoints)


def _active_endpoint_id(rows: dict[str, LLMProviderConfig]) -> str:
    return next((provider_id for provider_id, row in rows.items() if row.is_active), SYSTEM_ENDPOINT.endpoint_id)


def list_endpoint_configs(clerk_user_id: str) -> list[EndpointRuntimeConfig]:
    """The endpoint list for one user.

    The hosted edition returns the administrator-managed built-in endpoint and
    leaves the per-user rows from earlier self-configured endpoints untouched in storage.
    """
    if settings.is_hosted_mode:
        return _hosted_endpoints()
    with Session(engine) as session:
        rows = session.exec(
            select(LLMProviderConfig)
            .where(
                LLMProviderConfig.clerk_user_id == clerk_user_id,
                col(LLMProviderConfig.deleted_at).is_(None),
            )
            .order_by(col(LLMProviderConfig.created_at), col(LLMProviderConfig.id))
        ).all()
    return _runtime_list_from_rows({row.provider_id: row for row in rows})


def _is_admin(clerk_user_id: str) -> bool:
    return has_admin_access(clerk_user_id, account_role(clerk_user_id))


def _endpoint_access(clerk_user_id: str) -> tuple[list[EndpointRuntimeConfig], str]:
    """Evaluate endpoint and model permissions against the same account role."""
    endpoints = list_endpoint_configs(clerk_user_id)
    if settings.is_hosted_mode:
        # The built-in endpoint is the single choice; administrators edit it, users pick from its model list.
        return endpoints, ("admin" if _is_admin(clerk_user_id) else "user")
    return endpoints, ""


def allowed_endpoints(clerk_user_id: str) -> list[EndpointRuntimeConfig]:
    endpoints, _ = _endpoint_access(clerk_user_id)
    return endpoints


def _selection_failure(
    reason: str,
    endpoint_id: str,
    model: str | None = None,
    *,
    display_name: str = "",
) -> tuple[str, str]:
    if reason == "missing":
        return "endpoint_missing", f"Endpoint '{endpoint_id}' no longer exists. Choose another endpoint."
    if reason == "trashed":
        return "endpoint_missing", (
            f"Endpoint '{display_name or endpoint_id}' is in the Trash. "
            "Restore it or choose another endpoint."
        )
    if reason == "disabled":
        return "endpoint_disabled", (
            f"Endpoint '{display_name or endpoint_id}' is disabled. "
            "Enable it or choose another endpoint."
        )
    return "model_unavailable", (
        f"Model '{model}' is unavailable on endpoint '{endpoint_id}'. Choose another model."
    )


def _selection_error(reason: str, endpoint_id: str, *, display_name: str = "") -> EndpointNotFoundError:
    code, message = _selection_failure(reason, endpoint_id, display_name=display_name)
    return EndpointNotFoundError(message, code=code)


def _local_endpoint_selection(
    clerk_user_id: str, endpoints: list[EndpointRuntimeConfig], endpoint_id: str
) -> EndpointRuntimeConfig:
    target = endpoint_id.strip()
    endpoint = next((item for item in endpoints if item.endpoint_id == target), None)
    if endpoint is not None:
        if endpoint.enabled:
            return endpoint
        raise _selection_error("disabled", target, display_name=endpoint.display_name)
    with Session(engine) as session:
        row = session.exec(
            select(LLMProviderConfig).where(
                LLMProviderConfig.clerk_user_id == clerk_user_id,
                LLMProviderConfig.provider_id == target,
            )
        ).first()
    if row is not None and row.deleted_at is not None:
        raise _selection_error("trashed", target, display_name=row.display_name)
    raise _selection_error("missing", target)


def resolve_endpoint_for_user(clerk_user_id: str, provider: str | None) -> str:
    """Validate explicit choices while preserving omission for model-aware worker routing."""
    if not (provider or "").strip():
        return ""
    if agent_provider_id(provider) is not None:
        from app.llm.agent_provider_registry import require_agent_model

        agent = require_agent_model(clerk_user_id, provider or "", None)
        return agent_source(agent.provider_id)
    endpoints, _ = _endpoint_access(clerk_user_id)
    target = canonical_endpoint_id(provider)
    if settings.is_hosted_mode:
        return _selected_endpoint(endpoints, target).endpoint_id
    try:
        return _local_endpoint_selection(clerk_user_id, endpoints, target).endpoint_id
    except EndpointNotFoundError as exc:
        raise DispatchSelectionError(exc.code, target, None, message=str(exc)) from None


def resolve_endpoint_for_dispatch(
    clerk_user_id: str,
    provider: str | None,
    model: str | None,
    *,
    needs: Capability | None = None,
) -> str:
    """Validate the choice and gate dispatch on the configured credentials.

    Queueing and streaming endpoints answer before any model work starts, so the
    hosted edition surfaces an unconfigured built-in endpoint (empty key or base
    URL) as the shared 503 before the task or stream begins. Work that uses no
    model keeps the identity check only. An agent source (``agent:<provider_id>``)
    dispatches to the host daemon when that Provider is enabled, available and can
    serve ``needs``; Endpoint ids keep the Endpoint checks.
    """
    from app.gateway.capabilities import Capability

    resolved_needs = Capability.CHAT if needs is None else needs
    if agent_provider_id(provider) is not None:
        from app.llm.agent_provider_registry import require_agent_model

        agent = require_agent_model(clerk_user_id, provider or "", model, needs=resolved_needs)
        return agent_source(agent.provider_id)
    target = canonical_endpoint_id(provider)
    if not target:
        if settings.is_hosted_mode:
            if model is not None:
                get_endpoint_config(clerk_user_id, None)
            return ""
        endpoints, _ = _endpoint_access(clerk_user_id)
        active_id = next(
            (item.endpoint_id for item in endpoints if item.is_active), SYSTEM_ENDPOINT.endpoint_id
        )
        try:
            endpoint = _local_endpoint_selection(clerk_user_id, endpoints, active_id)
        except EndpointNotFoundError as exc:
            raise DispatchSelectionError(exc.code, active_id, model, message=str(exc)) from None
        return endpoint.endpoint_id

    endpoints, role = _endpoint_access(clerk_user_id)
    if settings.is_hosted_mode:
        try:
            endpoint = _selected_endpoint(endpoints, target)
        except EndpointNotFoundError:
            if any(item.endpoint_id == target for item in endpoints):
                code, message = _selection_failure("disabled", target)
                raise DispatchSelectionError(code, target, model, message=message) from None
            code, message = _selection_failure("missing", target)
            raise DispatchSelectionError(code, target, model, message=message) from None
    else:
        try:
            endpoint = _local_endpoint_selection(clerk_user_id, endpoints, target)
        except EndpointNotFoundError as exc:
            raise DispatchSelectionError(exc.code, target, model, message=str(exc)) from None

    if model is not None:
        if settings.is_hosted_mode:
            _require_hosted_credentials(endpoint)
        if model not in endpoint.model_ids:
            code, message = _selection_failure("model_unavailable", target, model)
            raise DispatchSelectionError(code, target, model, message=message)
    return target


def validate_thinking(
    clerk_user_id: str,
    source: str | None,
    model: str | None,
    thinking: str | None,
) -> None:
    """Reject a thinking effort the selected model does not offer; empty means the model default."""
    if not thinking:
        return
    from fastapi import HTTPException

    provider_id = agent_provider_id(source)
    if provider_id is not None:
        from app.llm.agent_provider_registry import get_agent_provider, offered_thinking

        provider = get_agent_provider(clerk_user_id, provider_id)
        offered = offered_thinking(provider, model or "") if provider is not None else ()
        if not offered or thinking in offered:
            return
        raise HTTPException(
            status_code=422,
            detail=f"Model '{model or ''}' supports these thinking efforts: {', '.join(offered)}",
        )
    supported = supported_efforts(model or "")
    if thinking in supported:
        return
    detail = (
        f"Model '{model or ''}' supports these thinking efforts: {', '.join(supported)}"
        if supported
        else f"Model '{model or ''}' supports no thinking efforts"
    )
    raise HTTPException(status_code=422, detail=detail)


def _require_hosted_credentials(config: EndpointRuntimeConfig) -> None:
    if not config.api_key or not config.base_url:
        raise BuiltinEndpointNotConfiguredError(ENDPOINT_NOT_CONFIGURED_DETAIL)


def canonical_endpoint_id(endpoint_id: str | None) -> str:
    """The hosted edition maps the legacy platform alias to the built-in endpoint everywhere:
    call routing, model catalogs and stored defaults share one meaning for the name."""
    target = (endpoint_id or "").strip()
    if settings.is_hosted_mode and target == BUILTIN_ENDPOINT_ALIAS:
        return BUILTIN_ENDPOINT_ID
    return target


def _selected_endpoint(endpoints: list[EndpointRuntimeConfig], endpoint_id: str | None) -> EndpointRuntimeConfig:
    target = canonical_endpoint_id(endpoint_id)
    for item in endpoints:
        if item.enabled and (item.endpoint_id == target if target else item.is_active):
            return item
    raise EndpointNotFoundError(f"Unknown endpoint: {target or 'active'}")


def get_active_endpoint_id(clerk_user_id: str) -> str:
    for endpoint in allowed_endpoints(clerk_user_id):
        if endpoint.is_active:
            return endpoint.endpoint_id
    return BUILTIN_ENDPOINT_ID if settings.is_hosted_mode else SYSTEM_ENDPOINT.endpoint_id


def _agent_endpoint_config(
    clerk_user_id: str,
    source: str,
    model: str | None,
) -> EndpointRuntimeConfig:
    from app.gateway.capabilities import AGENT_PROTOCOL
    from app.llm.agent_provider_registry import require_agent_model

    agent = require_agent_model(clerk_user_id, source, model)
    return EndpointRuntimeConfig(
        endpoint_id=agent_source(agent.provider_id),
        display_name=agent.label,
        driver=AGENT_PROTOCOL,
        base_url="",
        models_url="",
        api_key="",
        default_model=model or "",
        model_ids=[item.id for item in agent.models if not item.hidden],
        is_active=False,
        agent=agent,
    )


def get_endpoint_config(
    clerk_user_id: str,
    endpoint_id: str | None,
    model: str | None = None,
) -> EndpointRuntimeConfig:
    """Resolve the endpoint for a call.

    The hosted edition serves the built-in endpoint only: a regular user's model
    must be on the administrator's list, and an unconfigured built-in endpoint
    (empty key or base URL) raises before any request is sent. The self-hosted
    edition resolves the explicitly requested endpoint or the current default,
    without falling back to another endpoint.
    """
    if agent_provider_id(endpoint_id) is not None:
        return _agent_endpoint_config(clerk_user_id, endpoint_id or "", model)
    endpoints, role = _endpoint_access(clerk_user_id)
    explicit_endpoint = bool((endpoint_id or "").strip())
    if settings.is_hosted_mode:
        config = _selected_endpoint(endpoints, endpoint_id if explicit_endpoint else None)
        # The unconfigured service is the clearer error while the model list is also empty.
        _require_hosted_credentials(config)
        if model is not None:
            _validate_hosted_model_call(role, model, config)
        return config
    if explicit_endpoint:
        return _local_endpoint_selection(clerk_user_id, endpoints, endpoint_id or "")
    active_id = next(
        (item.endpoint_id for item in endpoints if item.is_active), SYSTEM_ENDPOINT.endpoint_id
    )
    return _local_endpoint_selection(clerk_user_id, endpoints, active_id)


class BuiltinEndpointNotConfiguredError(ValueError):
    """The hosted built-in endpoint has no administrator-managed credentials yet."""


def _validate_hosted_model_call(role: str, model: str, config: EndpointRuntimeConfig) -> None:
    """Gate a hosted model call against the same resolved configuration snapshot.

    The model is checked against `config`'s own list — one read, no re-fetch — so a
    concurrent administrator switch can never pair a validated model with another
    endpoint. An absent or blank model name is rejected before any billing or
    request, and regular users may only call listed models.
    """
    from fastapi import HTTPException

    stripped = model.strip()
    if not stripped:
        raise HTTPException(status_code=400, detail="Model is required for a platform model call")
    if stripped != model:
        # The stripped name validated here is the name the call and the billing would
        # carry; a padded variant is a different identifier and is rejected outright.
        raise HTTPException(status_code=400, detail="Model name must not contain leading or trailing whitespace")
    if role != "admin" and stripped not in config.model_ids:
        raise HTTPException(
            status_code=403,
            detail="The requested model is not available for your account. Please select from the allowed models.",
        )


class DispatchSelectionError(ValueError):
    """An explicit generation selection cannot be dispatched with the current settings."""

    def __init__(
        self,
        code: str,
        endpoint_id: str,
        model: str | None,
        *,
        message: str | None = None,
    ) -> None:
        self.code = code
        self.endpoint_id = endpoint_id
        self.model = model
        if message is None:
            _, message = _selection_failure(code, endpoint_id, model)
        super().__init__(message)


class EndpointNotFoundError(ValueError):
    """The endpoint id is not configured for this user."""

    def __init__(self, message: str, *, code: str = "endpoint_missing") -> None:
        self.code = code
        super().__init__(message)


class EndpointConflictError(ValueError):
    """The request conflicts with the endpoint's current state (default endpoint, disabled endpoint)."""


def _find_endpoint(clerk_user_id: str, endpoint_id: str) -> EndpointRuntimeConfig:
    endpoint = next((item for item in allowed_endpoints(clerk_user_id) if item.endpoint_id == endpoint_id), None)
    if endpoint is None:
        raise EndpointNotFoundError(f"Unknown endpoint: {endpoint_id}")
    return endpoint


def _validate_models_url_against_base(models_url: str, base_url: str) -> None:
    """The models endpoint stays on the endpoint base URL's origin without embedded credentials."""
    parsed_models_url = urlparse(models_url)
    if parsed_models_url.scheme not in {"http", "https"} or not parsed_models_url.netloc:
        raise ValueError("Models endpoint must use http:// or https://")
    if parsed_models_url.username or parsed_models_url.password:
        raise ValueError("Models endpoint must use the endpoint base URL origin")
    if not base_url:
        raise ValueError("Models endpoint requires the endpoint base URL to be configured")
    parsed_base_url = urlparse(base_url)
    try:
        models_origin = (
            parsed_models_url.scheme,
            parsed_models_url.hostname,
            parsed_models_url.port or (443 if parsed_models_url.scheme == "https" else 80),
        )
        base_origin = (
            parsed_base_url.scheme,
            parsed_base_url.hostname,
            parsed_base_url.port or (443 if parsed_base_url.scheme == "https" else 80),
        )
    except ValueError as exc:
        raise ValueError("Models endpoint must use http:// or https://") from exc
    if models_origin != base_origin:
        raise ValueError("Models endpoint must use the endpoint base URL origin")


def _url_origin(url: str) -> tuple[str, str, int] | None:
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return None
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        return None
    return (parsed.scheme, parsed.hostname, port)


def _enforce_key_binding(
    stored_base_url: str, stored_api_key: str, base_url: str, api_key: str | None
) -> None:
    """The stored key stays bound to the origin it was saved with.

    Omitting the key keeps the stored credential only when there is none, or when both
    the stored and the new base URL carry one valid, identical origin. A moved origin
    or a cleared URL therefore needs an explicit key decision — re-entered or cleared —
    so the old credential is never sent to a new host.
    """
    if api_key is not None or not (stored_api_key or "").strip():
        return
    stored_origin = _url_origin(stored_base_url or "")
    new_origin = _url_origin(base_url)
    if stored_origin is not None and stored_origin == new_origin:
        return
    raise ValueError("Keeping the stored API key requires the same base URL origin; re-enter or clear the key")


def _normalize_platform_default_model(default_model: str, model_ids: list[str]) -> str:
    """A stored default must stay on the model list; a removed model never keeps the default seat."""
    stripped = default_model.strip()
    if not model_ids or stripped not in model_ids:
        return ""
    return stripped


def _upsert_platform_endpoint(
    *,
    driver: str,
    base_url: str,
    models_url: str,
    api_key: str | None,
    default_model: str,
    model_ids: list[str] | None,
    max_output_tokens: int | None = None,
) -> EndpointRuntimeConfig:
    """Store the administrator-managed built-in endpoint; empty fields keep it unconfigured."""
    # Every hosted consumer of the built-in endpoint speaks OpenAI-compatible
    # completions (chat, note parsing, image descriptions, pi agent), so the row
    # accepts that driver only.
    if driver != "openai_chat":
        raise ValueError("The hosted built-in endpoint supports the OpenAI-compatible driver only")
    if base_url:
        validate_provider_base_url(base_url)
    if models_url:
        validate_provider_models_url(models_url)
        _validate_models_url_against_base(models_url, base_url)

    cleaned_model_ids = [model.strip() for model in model_ids or [] if model.strip()]
    cleaned_default_model = _normalize_platform_default_model(default_model, cleaned_model_ids)
    cleaned_max_output_tokens = (
        validate_max_output_tokens(max_output_tokens) if max_output_tokens is not None else None
    )

    if _is_data_api_runtime():
        from app.persistence import platform_provider_config as data_api_platform

        data_api_platform.upsert_platform_config(
            driver=driver,
            base_url=base_url,
            models_url=models_url,
            # api_key=None keeps the stored key; only an explicit value rewrites it.
            api_key=api_key,
            default_model=cleaned_default_model,
            model_ids=cleaned_model_ids,
            max_output_tokens=cleaned_max_output_tokens,
            on_stored_row=lambda stored_base_url, stored_api_key: _enforce_key_binding(
                stored_base_url, stored_api_key, base_url, api_key
            ),
        )
    else:
        with Session(engine) as session:
            # The read, the binding check and the write share one row-locked
            # transaction; a lost first-insert race re-reads the winner first.
            row = session.exec(
                select(PlatformProviderConfig).where(PlatformProviderConfig.id == 1).with_for_update()
            ).first()
            if row is None:
                row = PlatformProviderConfig(
                    id=1,
                    driver=driver,
                    base_url=base_url,
                    models_url=models_url,
                    api_key=(api_key or "").strip(),
                    default_model=cleaned_default_model,
                    model_ids=cleaned_model_ids,
                    max_output_tokens=(
                        cleaned_max_output_tokens
                        if cleaned_max_output_tokens is not None
                        else DEFAULT_MAX_OUTPUT_TOKENS
                    ),
                    updated_at=_utc_now(),
                )
                session.add(row)
                try:
                    session.flush()
                except IntegrityError:
                    # A concurrent first insert won the race; re-read its committed row
                    # so the binding check sees the winner's key and origin.
                    session.rollback()
                    row = session.exec(
                        select(PlatformProviderConfig).where(PlatformProviderConfig.id == 1).with_for_update()
                    ).first()
            if row is None:
                raise ValueError("The platform endpoint row disappeared while saving")
            _enforce_key_binding(row.base_url or "", row.api_key or "", base_url, api_key)
            row.driver = driver
            row.base_url = base_url
            row.models_url = models_url
            if api_key is not None:
                row.api_key = api_key.strip()
            row.default_model = cleaned_default_model
            row.model_ids = cleaned_model_ids
            if cleaned_max_output_tokens is not None:
                row.max_output_tokens = cleaned_max_output_tokens
            row.updated_at = _utc_now()
            session.commit()
    return _hosted_endpoints()[0]


def _lock_user_endpoints(session: Session, clerk_user_id: str) -> AuthUser | None:
    """Serialize one user's endpoint writes, so a repeated click finds the row the first one stored."""
    return session.get(AuthUser, clerk_user_id, with_for_update={"key_share": True})


@contextmanager
def _locked_user_endpoints(
    clerk_user_id: str,
) -> Iterator[tuple[Session, dict[str, LLMProviderConfig]]]:
    with Session(engine) as session:
        if _lock_user_endpoints(session, clerk_user_id) is None:
            raise ValueError("User not found")
        rows = session.exec(
            select(LLMProviderConfig)
            .where(
                LLMProviderConfig.clerk_user_id == clerk_user_id,
                col(LLMProviderConfig.deleted_at).is_(None),
            )
            .order_by(col(LLMProviderConfig.created_at), col(LLMProviderConfig.id))
        ).all()
        by_id = {row.provider_id: row for row in rows}
        system_row = by_id.get(SYSTEM_ENDPOINT.endpoint_id)
        if system_row is not None and not any(row.is_active for row in rows):
            # An account without a stored default uses OpenRouter; storing that lets every write rely on `is_active`.
            system_row.is_active = True
        yield session, by_id
        session.commit()


def _trashed_row(session: Session, clerk_user_id: str, endpoint_id: str) -> LLMProviderConfig | None:
    return session.exec(
        select(LLMProviderConfig).where(
            LLMProviderConfig.clerk_user_id == clerk_user_id,
            LLMProviderConfig.provider_id == endpoint_id,
            col(LLMProviderConfig.deleted_at).is_not(None),
        )
    ).first()


def _ensure_system_row(session: Session, by_id: dict[str, LLMProviderConfig], clerk_user_id: str) -> LLMProviderConfig:
    row = by_id.get(SYSTEM_ENDPOINT.endpoint_id)
    if row is not None:
        return row
    has_active = any(existing.is_active for existing in by_id.values())
    row = LLMProviderConfig(
        clerk_user_id=clerk_user_id,
        provider_id=SYSTEM_ENDPOINT.endpoint_id,
        display_name=SYSTEM_ENDPOINT.display_name,
        driver=SYSTEM_ENDPOINT.driver,
        base_url=SYSTEM_ENDPOINT.base_url,
        models_url=SYSTEM_ENDPOINT.models_url,
        api_key=SYSTEM_ENDPOINT.api_key,
        default_model=SYSTEM_ENDPOINT.default_model,
        model_ids=list(SYSTEM_ENDPOINT.model_ids),
        is_active=not has_active,
        enabled=True,
        updated_at=_utc_now(),
    )
    session.add(row)
    by_id[row.provider_id] = row
    return row


def _successor_row(
    session: Session,
    by_id: dict[str, LLMProviderConfig],
    clerk_user_id: str,
    endpoint_id: str,
    successor: str | None,
) -> LLMProviderConfig | None:
    if successor is None:
        return None
    successor_id = successor.strip()
    if successor_id == endpoint_id:
        raise ValueError("Successor must be a different endpoint")
    if successor_id == SYSTEM_ENDPOINT.endpoint_id:
        return _ensure_system_row(session, by_id, clerk_user_id)
    row = by_id.get(successor_id)
    if row is None:
        raise EndpointNotFoundError(f"Unknown endpoint: {successor_id}")
    return row


def upsert_endpoint_config(
    *,
    clerk_user_id: str,
    endpoint_id: str,
    display_name: str,
    driver: str,
    base_url: str,
    models_url: str,
    api_key: str | None,
    default_model: str,
    model_ids: list[str] | None,
    is_active: bool = False,
    max_output_tokens: int | None = None,
) -> EndpointRuntimeConfig:
    if settings.is_hosted_mode:
        # The hosted edition manages the single built-in endpoint; user-created endpoints stay read-only history.
        if endpoint_id != BUILTIN_ENDPOINT_ID:
            raise ValueError("The hosted edition configures the built-in endpoint only")
        driver = driver.strip().lower()
        return _upsert_platform_endpoint(
            driver=driver,
            base_url=base_url.strip(),
            models_url=models_url.strip(),
            api_key=api_key,
            default_model=default_model,
            model_ids=model_ids,
            max_output_tokens=max_output_tokens,
        )
    if max_output_tokens is not None:
        raise ValueError("max_output_tokens is configured on the hosted built-in endpoint")
    endpoint_id = validate_endpoint_id(endpoint_id)
    driver = driver.strip().lower()
    if driver not in {"openai_chat", "openai_responses"}:
        raise ValueError("Unsupported endpoint driver")
    base_url = base_url.strip()
    if not base_url:
        raise ValueError("Endpoint base URL is required")
    validate_provider_base_url(base_url)
    models_url = models_url.strip()
    if models_url:
        validate_provider_models_url(models_url)
        _validate_models_url_against_base(models_url, base_url)
    is_system_endpoint = endpoint_id == SYSTEM_ENDPOINT.endpoint_id
    if is_system_endpoint:
        display_name = SYSTEM_ENDPOINT.display_name
        driver = SYSTEM_ENDPOINT.driver
    else:
        display_name = display_name.strip() or endpoint_id
    cleaned_models = [model.strip() for model in model_ids or [] if model.strip()]
    cleaned_default_model = default_model.strip()
    cleaned_api_key = api_key.strip() if api_key is not None else None

    with _locked_user_endpoints(clerk_user_id) as (session, by_id):
        if _trashed_row(session, clerk_user_id, endpoint_id) is not None:
            raise EndpointConflictError("This endpoint is in the Trash. Restore it or use another ID.")
        row: LLMProviderConfig | None
        if is_system_endpoint:
            row = _ensure_system_row(session, by_id, clerk_user_id)
        else:
            row = by_id.get(endpoint_id)
            if row is None:
                row = LLMProviderConfig(
                    clerk_user_id=clerk_user_id,
                    provider_id=endpoint_id,
                    display_name=display_name,
                    driver=driver,
                    base_url=base_url,
                    models_url=models_url,
                    api_key="",
                    default_model=cleaned_default_model,
                    model_ids=cleaned_models,
                    is_active=False,
                    enabled=True,
                    updated_at=_utc_now(),
                )
                session.add(row)
                by_id[endpoint_id] = row
        _enforce_key_binding(row.base_url or "", row.api_key or "", base_url, cleaned_api_key)
        if is_active and not row.enabled and not row.is_active:
            raise EndpointConflictError("Enable the endpoint before making it the default")
        row.display_name = display_name
        row.driver = driver
        row.base_url = base_url
        row.models_url = models_url
        if cleaned_api_key is not None:
            row.api_key = cleaned_api_key
        row.default_model = cleaned_default_model
        row.model_ids = cleaned_models
        row.updated_at = _utc_now()
        if is_active:
            for existing in by_id.values():
                existing.is_active = existing.provider_id == endpoint_id
        result = _row_to_runtime(row)
    return result


def delete_endpoint_config(clerk_user_id: str, endpoint_id: str, successor: str | None = None) -> str:
    """Soft-delete a user endpoint and transfer the default in the same transaction when needed."""
    if settings.is_hosted_mode:
        _find_endpoint(clerk_user_id, endpoint_id)
        raise ValueError("Built-in endpoints cannot be deleted")
    with _locked_user_endpoints(clerk_user_id) as (session, by_id):
        if endpoint_id == SYSTEM_ENDPOINT.endpoint_id:
            raise ValueError("Built-in endpoints cannot be deleted")
        trashed = _trashed_row(session, clerk_user_id, endpoint_id)
        if trashed is not None:
            return _active_endpoint_id(by_id)
        row = by_id.get(endpoint_id)
        if row is None:
            raise EndpointNotFoundError(f"Unknown endpoint: {endpoint_id}")
        successor_row = _successor_row(session, by_id, clerk_user_id, endpoint_id, successor)
        if row.is_active:
            if successor_row is None:
                raise EndpointConflictError("Choose another default endpoint before deleting this endpoint")
            for existing in by_id.values():
                existing.is_active = existing.provider_id == successor_row.provider_id
            successor_row.enabled = True
            successor_row.updated_at = _utc_now()
        row.deleted_at = _utc_now()
        row.is_active = False
        row.updated_at = _utc_now()
        return _active_endpoint_id(by_id)


def set_active_endpoint(clerk_user_id: str, endpoint_id: str) -> EndpointRuntimeConfig:
    if settings.is_hosted_mode:
        # The built-in endpoint is the only and always-active choice.
        return _find_endpoint(clerk_user_id, endpoint_id)
    with _locked_user_endpoints(clerk_user_id) as (session, by_id):
        row: LLMProviderConfig | None
        if endpoint_id == SYSTEM_ENDPOINT.endpoint_id:
            row = _ensure_system_row(session, by_id, clerk_user_id)
        else:
            row = by_id.get(endpoint_id)
            if row is None:
                raise EndpointNotFoundError(f"Unknown endpoint: {endpoint_id}")
        if not row.enabled:
            raise EndpointConflictError("Enable the endpoint before making it the default")
        for existing in by_id.values():
            existing.is_active = existing.provider_id == endpoint_id
        row.is_active = True
        row.updated_at = _utc_now()
    return _find_endpoint(clerk_user_id, endpoint_id)


def set_endpoint_enabled(
    clerk_user_id: str,
    endpoint_id: str,
    enabled: bool,
    successor: str | None = None,
) -> EndpointRuntimeConfig:
    """Show or hide an endpoint and its models in the pickers; the default endpoint stays enabled."""
    if settings.is_hosted_mode:
        # The built-in endpoint serves every user and is always enabled.
        return _find_endpoint(clerk_user_id, endpoint_id)
    with _locked_user_endpoints(clerk_user_id) as (session, by_id):
        row: LLMProviderConfig | None
        if endpoint_id == SYSTEM_ENDPOINT.endpoint_id:
            row = _ensure_system_row(session, by_id, clerk_user_id)
        else:
            row = by_id.get(endpoint_id)
            if row is None:
                trashed = _trashed_row(session, clerk_user_id, endpoint_id)
                if trashed is not None:
                    raise _selection_error("trashed", endpoint_id, display_name=trashed.display_name)
                raise EndpointNotFoundError(f"Unknown endpoint: {endpoint_id}")
        successor_row = _successor_row(session, by_id, clerk_user_id, endpoint_id, successor)
        if not enabled:
            if row.is_active:
                if successor_row is None:
                    raise EndpointConflictError("Choose another default endpoint before disabling this endpoint")
                for existing in by_id.values():
                    existing.is_active = existing.provider_id == successor_row.provider_id
                successor_row.enabled = True
                successor_row.updated_at = _utc_now()
            row.enabled = False
        else:
            row.enabled = True
        row.updated_at = _utc_now()
    return _find_endpoint(clerk_user_id, endpoint_id)


def reorder_endpoints(clerk_user_id: str, endpoint_ids: list[str]) -> list[EndpointRuntimeConfig]:
    """Store the endpoint list order: the given ids first, every other endpoint after them in its current order."""
    if len(set(endpoint_ids)) != len(endpoint_ids):
        raise ValueError("Endpoint ids must not repeat")
    if settings.is_hosted_mode:
        current = {endpoint.endpoint_id: endpoint for endpoint in allowed_endpoints(clerk_user_id)}
        unknown = next((endpoint_id for endpoint_id in endpoint_ids if endpoint_id not in current), None)
        if unknown is not None:
            raise EndpointNotFoundError(f"Unknown endpoint: {unknown}")
        # One endpoint keeps a fixed position; the request is acknowledged without writing order rows.
        return list_endpoint_configs(clerk_user_id)
    with _locked_user_endpoints(clerk_user_id) as (session, by_id):
        current = {endpoint.endpoint_id: endpoint for endpoint in _runtime_list_from_rows(by_id)}
        unknown = next((endpoint_id for endpoint_id in endpoint_ids if endpoint_id not in current), None)
        if unknown is not None:
            raise EndpointNotFoundError(f"Unknown endpoint: {unknown}")
        ordered = [current[endpoint_id] for endpoint_id in endpoint_ids] + [
            endpoint
            for endpoint_id, endpoint in current.items()
            if endpoint_id not in set(endpoint_ids)
        ]
        for position, endpoint in enumerate(ordered):
            row = by_id.get(endpoint.endpoint_id) or _ensure_system_row(session, by_id, clerk_user_id)
            row.sort_order = position
            row.updated_at = _utc_now()
    return allowed_endpoints(clerk_user_id)
