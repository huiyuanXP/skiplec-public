"""Gateway-backed Chat title generation."""

from collections.abc import Callable
from dataclasses import dataclass

from app.gateway.billing import CallAttribution
from app.gateway.errors import BillingBlockedError
from app.gateway.service import GatewayChatService, get_chat_service_for_config
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from app.llm.gpt_handler import gpt_handler
from app.shared.logger import get_logger

logger = get_logger(__name__)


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
