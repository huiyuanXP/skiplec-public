"""pi Agent streaming proxy and gateway-backed Chat titles."""

import json
from collections.abc import Callable, Generator
from dataclasses import dataclass

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse

from app.auth.dependencies import CurrentUser, get_current_user
from app.chat.attachments import (
    IMAGE_REJECTION_MESSAGE,
    is_image_rejection_failure,
    model_accepts_images,
)
from app.chat.pi_agent.provider_proxy import error_event, stream_provider_events
from app.chat.pi_agent.schemas import PiProxyRequest
from app.core.errors import capture_error
from app.document_parsing.streaming import SyncStreamingResponse
from app.gateway.billing import CallAttribution, negative_balance
from app.gateway.capabilities import Capability
from app.gateway.core import prepare_chat
from app.gateway.errors import (
    BillingBlockedError,
    GatewayError,
    InsufficientBalanceError,
    find_upstream_rejection,
)
from app.gateway.service import GatewayChatService, get_chat_service_for_config
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from app.llm.gpt_handler import gpt_handler
from app.shared.logger import get_logger

logger = get_logger(__name__)

router = APIRouter()


def _pi_context_has_images(request: PiProxyRequest) -> bool:
    for message in request.context.messages:
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for part in content:
            if isinstance(part, dict) and part.get("type") in {"image", "image_url", "input_image"}:
                return True
    return False


def _generate_pi_proxy_response(
    *,
    request: PiProxyRequest,
    service: GatewayChatService,
    provider_id: str,
    clerk_user_id: str,
) -> Generator[str, None, None]:
    try:
        for event in stream_provider_events(
            service=service,
            provider_id=provider_id,
            model_id=request.model.id,
            context=request.context,
            options=request.options,
            effort=request.model.effort,
        ):
            yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
    except Exception as exc:
        capture_error(exc, context="pi-agent-proxy")
        logger.error(
            "pi Agent provider proxy failed",
            exc_info=True,
            extra={
                "event_domain": "llm",
                "event_action": "provider_proxy",
                "event_outcome": "failure",
                "fields": {"provider": provider_id, "model": request.model.id},
            },
        )
        call_id = exc.call_id if isinstance(exc, GatewayError) else None
        if isinstance(exc, InsufficientBalanceError):
            # The pi client reads the HTTP status from the start of the message.
            event = error_event(
                provider_id=provider_id,
                model_id=request.model.id,
                error_message=f"{exc.status_code} {exc.message}",
                call_id=call_id,
            )
        elif is_image_rejection_failure(exc):
            event = error_event(
                provider_id=provider_id,
                model_id=request.model.id,
                error_message=IMAGE_REJECTION_MESSAGE,
                error_kind="image_not_supported",
                call_id=call_id,
            )
        else:
            rejection = find_upstream_rejection(exc)
            event = error_event(
                provider_id=provider_id,
                model_id=request.model.id,
                error_message=rejection.message if rejection is not None else None,
                call_id=call_id,
            )
        yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"


@router.post("/pi/api/stream")
def stream_pi_agent_provider(
    request: PiProxyRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Proxy pi Agent model turns while keeping provider credentials server-side."""
    if _pi_context_has_images(request) and not model_accepts_images(request.model.id):
        # The pi proxy client reads `error` from non-2xx JSON bodies; keep `detail` for API callers.
        return JSONResponse(
            status_code=422,
            content={"detail": IMAGE_REJECTION_MESSAGE, "error": IMAGE_REJECTION_MESSAGE},
        )
    clerk_user_id = current_user.clerk_user_id
    require_chat_balance(clerk_user_id)
    capability = Capability.VISION if _pi_context_has_images(request) else Capability.CHAT
    try:
        prepared = prepare_chat(
            clerk_user_id,
            request.model.provider,
            request.model.id,
            capability,
            attribution=CallAttribution(request.model.purpose, request.model.plugin),
        )
    except GatewayError:
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Unknown or unavailable model provider") from exc
    service = GatewayChatService(prepared)

    # Closing the generator on disconnect is what settles the gateway call it holds.
    return SyncStreamingResponse(
        _generate_pi_proxy_response(
            request=request,
            service=service,
            provider_id=prepared.provider_id,
            clerk_user_id=clerk_user_id,
        ),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
    )


def require_chat_balance(clerk_user_id: str) -> None:
    """Answer 402 while the balance is negative, before sources are read or a stream opens."""
    current_balance = negative_balance(clerk_user_id)
    if current_balance is None:
        return
    raise HTTPException(
        status_code=402,
        detail={
            "type": "insufficient_balance",
            "code": "INSUFFICIENT_TOKENS",
            "message": f"余额不足，当前余额 {current_balance} tokens",
            "details": {"required": 0, "current": current_balance, "action_type": "chat"},
        },
    )


@dataclass(frozen=True)
class TitleContext:
    service: GatewayChatService
    config: EndpointRuntimeConfig
    live: Callable[[], bool]


def title_context(user_id: str, endpoint_id: str | None, model: str, live: Callable[[], bool]) -> TitleContext:
    config = gpt_handler.get_endpoint_config(user_id, endpoint_id, model)
    service = get_chat_service_for_config(user_id, config, model, attribution=CallAttribution("chat"))
    return TitleContext(service, config, live)


_TITLE_SYSTEM_PROMPT = (
    "Generate a very short (3-5 words) title for this chat based on the user's message. "
    "Reply with only the title, no quotes or punctuation."
)


def _title_models(config: EndpointRuntimeConfig) -> list[str]:
    """Candidate models for title generation, drawn from the same provider config the chat turn used."""
    models = [config.default_model] if config.default_model else []
    models.extend(model for model in config.model_ids if model not in models)
    return models[:3]


def _try_generate_title(service, model: str, user_message: str) -> str | None:
    """Attempt a single title generation call through the turn's own service. Returns title or None on failure."""
    try:
        sanitized = user_message[:500].replace("\n", " ").replace("\r", " ").strip()
        response = service.generate_response(
            messages=[
                {"role": "system", "content": _TITLE_SYSTEM_PROMPT},
                {"role": "user", "content": sanitized},
            ],
            model=model,
            max_tokens=20,
            temperature=0.7,
        )
        error = response.get("error")
        if error:
            logger.warning(
                "Title generation failed",
                extra={
                    "event_domain": "llm",
                    "event_action": "title_generate",
                    "event_outcome": "failure",
                    "fields": {"model": model, "error": str(error)},
                },
            )
            return None
        choices = response.get("choices") or []
        title = str((choices[0].get("message") or {}).get("content") or "").strip() if choices else ""
        if title:
            return title[:50]
    except BillingBlockedError:
        raise
    except Exception:
        logger.warning(
            "Title generation failed",
            exc_info=True,
            extra={
                "event_domain": "llm",
                "event_action": "title_generate",
                "event_outcome": "failure",
                "fields": {"model": model},
            },
        )
    return None


def _generate_title_with_fallback(ctx: TitleContext, user_message: str) -> str:
    """Generate a title with the very service and authorized model list this chat turn
    resolved, falling back to simple truncation when every candidate model fails
    or the gateway blocks further charges."""
    try:
        for model in _title_models(ctx.config):
            if not ctx.live():
                return _truncate_title(user_message)
            title = _try_generate_title(ctx.service, model, user_message)
            if title:
                return title
    except BillingBlockedError:
        return _truncate_title(user_message)

    logger.warning(
        "All title generation models exhausted, using truncated title",
        extra={
            "event_domain": "llm",
            "event_action": "title_generate",
            "event_outcome": "fallback",
            "fields": {"provider": ctx.config.endpoint_id},
        },
    )
    return _truncate_title(user_message)


def _truncate_title(user_message: str, limit: int = 30) -> str:
    """Simple title fallback: truncate the user message."""
    trimmed = user_message.strip()
    if len(trimmed) <= limit:
        return trimmed
    return trimmed[:limit] + "..."
