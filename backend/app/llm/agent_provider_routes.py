"""Agent Provider listing and settings routes, mounted at `/api/settings`."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.auth.dependencies import CurrentUser, get_current_user

from .agent_provider_registry import (
    AgentProvider,
    CatalogModel,
    ProviderCapabilities,
    ProviderOption,
    list_agent_providers,
    update_provider_settings,
)

router = APIRouter(prefix="/settings")


class ProviderOptionResponse(BaseModel):
    id: str
    label: str


class CatalogModelResponse(BaseModel):
    id: str
    label: str
    endpoint_id: str = ""
    thinking_options: list[ProviderOptionResponse] = []
    hidden: bool = False
    added: bool = False


class ProviderCapabilitiesResponse(BaseModel):
    images: bool
    structured_output: str
    streaming: bool
    sessions: bool


class AgentProviderResponse(BaseModel):
    provider_id: str
    label: str
    description: str
    extends: str
    enabled: bool
    available: bool
    unavailable_reason: str
    unavailable_code: str
    models: list[CatalogModelResponse]
    modes: list[ProviderOptionResponse]
    thinking_options: list[ProviderOptionResponse]
    capabilities: ProviderCapabilitiesResponse


class AgentProviderListResponse(BaseModel):
    providers: list[AgentProviderResponse]


class ProviderSettingsUpdateRequest(BaseModel):
    enabled: bool | None = None
    hidden_models: list[str] | None = None
    additional_models: list[str] | None = None


def _option_response(option: ProviderOption) -> ProviderOptionResponse:
    return ProviderOptionResponse(id=option.id, label=option.label)


def _model_response(model: CatalogModel) -> CatalogModelResponse:
    return CatalogModelResponse(
        id=model.id,
        label=model.label,
        endpoint_id=model.endpoint_id,
        thinking_options=[_option_response(option) for option in model.thinking_options],
        hidden=model.hidden,
        added=model.added,
    )


def _capabilities_response(capabilities: ProviderCapabilities) -> ProviderCapabilitiesResponse:
    return ProviderCapabilitiesResponse(
        images=capabilities.images,
        structured_output=capabilities.structured_output,
        streaming=capabilities.streaming,
        sessions=capabilities.sessions,
    )


def _provider_response(provider: AgentProvider) -> AgentProviderResponse:
    return AgentProviderResponse(
        provider_id=provider.provider_id,
        label=provider.label,
        description=provider.description,
        extends=provider.extends,
        enabled=provider.enabled,
        available=provider.available,
        unavailable_reason=provider.unavailable_reason,
        unavailable_code=provider.unavailable_code,
        models=[_model_response(model) for model in provider.models],
        modes=[_option_response(option) for option in provider.modes],
        thinking_options=[_option_response(option) for option in provider.thinking_options],
        capabilities=_capabilities_response(provider.capabilities),
    )


@router.get("/agent-providers", response_model=AgentProviderListResponse)
def get_agent_providers(
    current_user: CurrentUser = Depends(get_current_user),
) -> AgentProviderListResponse:
    return AgentProviderListResponse(
        providers=[_provider_response(provider) for provider in list_agent_providers(current_user.clerk_user_id)]
    )


@router.put("/agent-providers/{provider_id}", response_model=AgentProviderResponse)
def put_agent_provider(
    provider_id: str,
    request: ProviderSettingsUpdateRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> AgentProviderResponse:
    try:
        provider = update_provider_settings(
            current_user.clerk_user_id,
            provider_id,
            enabled=request.enabled,
            hidden_models=request.hidden_models,
            additional_models=request.additional_models,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _provider_response(provider)
