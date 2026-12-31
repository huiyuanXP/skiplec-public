"""LLM endpoint configuration routes backed by the GPT handler."""

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from app.auth.dependencies import CurrentUser, get_current_user, require_admin
from app.core.config import settings
from app.llm.endpoint_config_service import (
    BuiltinEndpointNotConfiguredError,
    EndpointConflictError,
    EndpointNotFoundError,
    EndpointRuntimeConfig,
    allowed_endpoints,
    delete_endpoint_config,
    get_active_endpoint_id,
    reorder_endpoints,
    set_active_endpoint,
    set_endpoint_enabled,
    upsert_endpoint_config,
)
from app.llm.gpt_handler import gpt_handler
from app.llm.task_calls import TaskCall, list_task_calls

# FastAPI runs def handlers in its thread pool so synchronous HTTP, DNS and
# database calls leave the event loop free to serve other requests.
router = APIRouter()


class TaskCallsResponse(BaseModel):
    calls: list[TaskCall]


class EndpointConfigResponse(BaseModel):
    endpoint_id: str
    display_name: str
    driver: str
    base_url: str
    models_url: str
    default_model: str
    model_ids: list[str]
    max_output_tokens: int | None = None
    is_active: bool
    is_system: bool
    enabled: bool
    api_key_configured: bool
    api_key_hint: str


class EndpointConfigListResponse(BaseModel):
    active_endpoint_id: str
    endpoints: list[EndpointConfigResponse]


def require_hosted_endpoint_admin(
    current_user: CurrentUser = Depends(get_current_user),
) -> CurrentUser:
    """Endpoint configuration is administrator-only in the hosted edition; the self-hosted edition stays open."""
    if settings.is_hosted_mode:
        return require_admin(current_user)
    return current_user


class EndpointConfigUpsertRequest(BaseModel):
    endpoint_id: str = Field(..., min_length=1, max_length=64)
    display_name: str = Field(..., min_length=1, max_length=128)
    driver: str = Field("openai_chat", min_length=1, max_length=32)
    base_url: str = Field("", max_length=512)
    models_url: str = Field("", max_length=512)
    api_key: str | None = Field(None, max_length=4096)
    default_model: str = Field("", max_length=256)
    model_ids: list[str] = Field(default_factory=list, max_length=200)
    max_output_tokens: int | None = Field(None, ge=1, le=1_000_000)
    is_active: bool = False


class EndpointEnabledRequest(BaseModel):
    enabled: bool
    successor: str | None = Field(None, max_length=64)


class EndpointOrderRequest(BaseModel):
    endpoint_ids: list[str] = Field(..., max_length=100)


class EndpointTestRequest(BaseModel):
    model: str | None = Field(None, min_length=1, max_length=256)


class EndpointConnectionResponse(BaseModel):
    success: bool
    message: str
    latency_ms: int | None = None
    model: str | None = None


def _endpoint_to_response(
    endpoint: EndpointRuntimeConfig,
    *,
    include_admin_fields: bool = True,
) -> EndpointConfigResponse:
    """Shape one endpoint for the API.

    Hosted regular users only pick models, so the administrator-managed fields
    (base URL, models endpoint, key state and hint) stay hidden from them.
    """
    return EndpointConfigResponse(
        endpoint_id=endpoint.endpoint_id,
        display_name=endpoint.display_name,
        driver=endpoint.driver,
        base_url=endpoint.base_url if include_admin_fields else "",
        models_url=endpoint.models_url if include_admin_fields else "",
        default_model=endpoint.default_model,
        model_ids=endpoint.model_ids,
        max_output_tokens=endpoint.max_output_tokens if include_admin_fields else None,
        is_active=endpoint.is_active,
        is_system=endpoint.is_system,
        enabled=endpoint.enabled,
        api_key_configured=bool(endpoint.api_key) if include_admin_fields else False,
        api_key_hint=endpoint.api_key_hint if include_admin_fields else "",
    )


def _admin_field_visibility(current_user: CurrentUser) -> bool:
    """Admin-managed endpoint fields are visible to the self-hosted owner and hosted administrators."""
    return bool(settings.is_local_mode or current_user.effective_role == "admin")


def _user_visible_models(current_user: CurrentUser, endpoint_id: str | None) -> list[dict]:
    """The models a user may pick. Hosted regular users read the administrator's stored
    model list only — no live catalog request and no environment fallback; administrators
    (and the self-hosted owner) see the endpoint's full live catalog."""
    if settings.is_hosted_mode and current_user.effective_role != "admin":
        from app.llm.endpoint_config_service import (
            EndpointNotFoundError,
            canonical_endpoint_id,
            platform_model_ids,
        )

        requested = canonical_endpoint_id(endpoint_id)
        if requested and requested != get_active_endpoint_id(current_user.clerk_user_id):
            raise EndpointNotFoundError(f"Unknown endpoint: {requested}")
        return [{"id": model_id, "name": model_id} for model_id in platform_model_ids()]
    return gpt_handler.list_models(current_user.clerk_user_id, endpoint_id)


@router.get("/task-calls", response_model=TaskCallsResponse)
def get_task_calls(
    task_id: list[str] = Query(..., min_length=1, max_length=10),
    current_user: CurrentUser = Depends(get_current_user),
) -> TaskCallsResponse:
    return TaskCallsResponse(calls=list_task_calls(current_user.clerk_user_id, task_id))


@router.get("/endpoints", response_model=EndpointConfigListResponse)
def get_endpoint_configs(current_user: CurrentUser = Depends(get_current_user)) -> EndpointConfigListResponse:
    endpoints = allowed_endpoints(current_user.clerk_user_id)
    return EndpointConfigListResponse(
        active_endpoint_id=get_active_endpoint_id(current_user.clerk_user_id),
        endpoints=[
            _endpoint_to_response(endpoint, include_admin_fields=_admin_field_visibility(current_user))
            for endpoint in endpoints
        ],
    )


@router.post("/endpoints", response_model=EndpointConfigResponse)
def save_endpoint_config(
    request: EndpointConfigUpsertRequest,
    current_user: CurrentUser = Depends(require_hosted_endpoint_admin),
) -> EndpointConfigResponse:
    try:
        endpoint = upsert_endpoint_config(
            clerk_user_id=current_user.clerk_user_id,
            endpoint_id=request.endpoint_id,
            display_name=request.display_name,
            driver=request.driver,
            base_url=request.base_url,
            models_url=request.models_url,
            api_key=request.api_key,
            default_model=request.default_model,
            model_ids=request.model_ids,
            is_active=request.is_active,
            max_output_tokens=request.max_output_tokens,
        )
    except EndpointConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _endpoint_to_response(endpoint, include_admin_fields=_admin_field_visibility(current_user))


@router.put("/endpoints/order", response_model=EndpointConfigListResponse)
def reorder_endpoint_configs(
    request: EndpointOrderRequest,
    current_user: CurrentUser = Depends(require_hosted_endpoint_admin),
) -> EndpointConfigListResponse:
    try:
        endpoints = reorder_endpoints(current_user.clerk_user_id, request.endpoint_ids)
    except EndpointNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return EndpointConfigListResponse(
        active_endpoint_id=get_active_endpoint_id(current_user.clerk_user_id),
        endpoints=[
            _endpoint_to_response(endpoint, include_admin_fields=_admin_field_visibility(current_user))
            for endpoint in endpoints
        ],
    )


@router.post("/endpoints/{endpoint_id}/enabled", response_model=EndpointConfigResponse)
def set_endpoint_config_enabled(
    endpoint_id: str,
    request: EndpointEnabledRequest,
    current_user: CurrentUser = Depends(require_hosted_endpoint_admin),
) -> EndpointConfigResponse:
    try:
        endpoint = set_endpoint_enabled(
            current_user.clerk_user_id,
            endpoint_id,
            request.enabled,
            successor=request.successor,
        )
    except EndpointNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EndpointConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _endpoint_to_response(endpoint, include_admin_fields=_admin_field_visibility(current_user))


@router.post("/endpoints/{endpoint_id}/activate", response_model=EndpointConfigResponse)
def activate_endpoint_config(
    endpoint_id: str,
    current_user: CurrentUser = Depends(require_hosted_endpoint_admin),
) -> EndpointConfigResponse:
    try:
        endpoint = set_active_endpoint(current_user.clerk_user_id, endpoint_id)
    except EndpointConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return _endpoint_to_response(endpoint, include_admin_fields=_admin_field_visibility(current_user))


@router.delete("/endpoints/{endpoint_id}")
def delete_endpoint(
    endpoint_id: str,
    successor: str | None = Query(None),
    current_user: CurrentUser = Depends(require_hosted_endpoint_admin),
) -> dict:
    try:
        active_endpoint_id = delete_endpoint_config(
            current_user.clerk_user_id,
            endpoint_id,
            successor=successor,
        )
    except EndpointNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EndpointConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"deleted": endpoint_id, "active_endpoint_id": active_endpoint_id}


@router.get("/endpoints/{endpoint_id}/models")
def get_endpoint_models(endpoint_id: str, current_user: CurrentUser = Depends(get_current_user)):
    try:
        return {"models": _user_visible_models(current_user, endpoint_id)}
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/endpoints/{endpoint_id}/test", response_model=EndpointConnectionResponse)
def test_endpoint_connection(
    endpoint_id: str,
    request: EndpointTestRequest | None = None,
    current_user: CurrentUser = Depends(get_current_user),
) -> EndpointConnectionResponse:
    """Check the endpoint's catalog endpoint; with a model, also send it a one-token probe."""
    model = request.model if request else None
    if settings.is_hosted_mode and current_user.effective_role != "admin":
        # A probe spends the platform key; regular users pick from the administrator's model list.
        raise HTTPException(status_code=403, detail="Only the administrator can test the platform endpoint")
    try:
        endpoint_config = None
        if model is not None:
            endpoint_config = gpt_handler.get_endpoint_config(current_user.clerk_user_id, endpoint_id)
            if model not in endpoint_config.model_ids:
                raise HTTPException(status_code=400, detail="Model is not selected for this endpoint")
        # One resolution: the probe reuses this authorized configuration's service, so a
        # concurrent administrator switch can never pair the validated model with a
        # different endpoint.

        result = gpt_handler.test_connection(
            current_user.clerk_user_id,
            endpoint_id,
            model=model,
            config=endpoint_config,
        )
    except BuiltinEndpointNotConfiguredError:
        # The app-level handler answers 503 with the shared unconfigured detail.
        raise
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return EndpointConnectionResponse(
        success=bool(result.get("success")),
        message=str(result.get("message") or ""),
        latency_ms=result.get("latency_ms"),
        model=result.get("model"),
    )


@router.get("/announcement")
def get_announcement():
    """Return admin-set announcement banners (no auth required)."""
    return {
        "en": settings.ANNOUNCEMENT_BANNER_EN,
        "zh": settings.ANNOUNCEMENT_BANNER_ZH,
    }
