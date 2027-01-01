"""The learning domain's model calls: one gateway completion, metered and billed by the gateway.

Questions, grading and knowledge point explanations share the same attribution and gateway
error handling. Each caller owns the lock for its result.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any

from fastapi import HTTPException

from app.auth.dependencies import CurrentUser
from app.core.config import settings
from app.document_parsing.helpers import validate_user_model_access
from app.gateway.billing import TokenUsage, token_usage
from app.gateway.capabilities import Capability
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.llm.model_defaults_service import require_model_default
from app.llm.purpose_registry import get_purpose
from app.llm.reply import reply_problem

# The hosted edition's stream origin waits at most 60 seconds for the first byte.
MODEL_TIMEOUT_SECONDS = 50.0


class ModelReplyError(RuntimeError):
    """The model answered, but not with a usable reply; nothing may be written from it."""


@dataclass(frozen=True)
class ModelChoice:
    clerk_user_id: str
    provider_id: str
    model: str


def _invalid_request(exc: Exception) -> bool:
    """True when an upstream or gateway response rejected a request field with HTTP 400."""
    return getattr(exc, "upstream_status", None) == 400 or getattr(exc, "status_code", None) == 400


def purpose_model(
    user: CurrentUser, purpose: str, model: str | None = None, provider: str | None = None
) -> ModelChoice:
    """Resolve the selected source once, before dispatching work under this purpose."""
    definition = get_purpose(purpose)
    if definition is None:
        raise HTTPException(status_code=400, detail="Unknown model purpose")
    if not model:
        if not definition.defaultable:
            raise HTTPException(status_code=422, detail="This purpose requires an explicit model")
        saved = require_model_default(user.clerk_user_id, user.username, purpose, role=user.effective_role)
        model = saved.model
        provider = provider or saved.endpoint_id
    endpoint = resolve_endpoint_for_dispatch(user.clerk_user_id, provider, model, needs=Capability(definition.needs))
    if definition.platform_note_models or settings.is_hosted_mode:
        validate_user_model_access(user.effective_role, model, "note_generation", endpoint)
    return ModelChoice(user.clerk_user_id, endpoint, model)


def note_generation_model(user: CurrentUser) -> ModelChoice:
    return purpose_model(user, "note_generation")


def call_model(
    choice: ModelChoice,
    messages: list[dict[str, str]],
    *,
    purpose: str,
    max_tokens: int,
    plugin: str = "",
    task_id: str | None = None,
    timeout: float = MODEL_TIMEOUT_SECONDS,
    deadline: float | None = None,
) -> str:
    text, _ = complete(
        choice,
        messages,
        purpose=purpose,
        max_tokens=max_tokens,
        plugin=plugin,
        task_id=task_id,
        timeout=timeout,
        deadline=deadline,
    )
    return text


def complete(
    choice: ModelChoice,
    messages: list[dict[str, str]],
    *,
    purpose: str,
    max_tokens: int,
    plugin: str = "",
    task_id: str | None = None,
    timeout: float = MODEL_TIMEOUT_SECONDS,
    deadline: float | None = None,
) -> tuple[str, TokenUsage]:
    """The reply and usage of one completion, billed once by the gateway under `purpose`.

    `deadline` is an absolute `time.monotonic()` instant that bounds the whole call, including
    the retry without reasoning_effort.
    Raises GatewayError (including 402 insufficient balance) when the gateway refuses or the
    call fails, and ModelReplyError when the reply was truncated, refused, failed, had no
    message, or is empty.
    """
    from app.gateway.billing import CallAttribution
    from app.gateway.errors import AgentProviderError, GatewayError
    from app.gateway.service import get_chat_service
    from app.llm.base_service import reasoning_effort_for
    from app.llm.endpoint_config_service import EndpointNotFoundError

    try:
        service = get_chat_service(
            choice.clerk_user_id,
            choice.provider_id,
            choice.model,
            Capability.CHAT,
            attribution=CallAttribution(purpose, plugin=plugin, task_id=task_id),
        )
    except (GatewayError, EndpointNotFoundError):
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Unknown or unavailable model provider") from exc

    extra: dict[str, Any] = {}
    definition = get_purpose(purpose)
    if definition is not None and definition.reasoning_effort:
        extra["reasoning_effort"] = definition.reasoning_effort
    elif effort := reasoning_effort_for(choice.model, "low"):
        extra["reasoning_effort"] = effort
    try:
        response = service.generate_response(
            messages=messages,
            model=choice.model,
            max_tokens=max_tokens,
            temperature=0.3,
            timeout=timeout,
            deadline=deadline,
            **extra,
        )
    except GatewayError as exc:
        if isinstance(exc, AgentProviderError) or "reasoning_effort" not in extra or not _invalid_request(exc):
            raise
        extra.pop("reasoning_effort")
        response = service.generate_response(
            messages=messages,
            model=choice.model,
            max_tokens=max_tokens,
            temperature=0.3,
            timeout=timeout,
            deadline=deadline,
            **extra,
        )
    problem = reply_problem(response)
    if problem is not None:
        raise ModelReplyError(problem)
    choices = response.get("choices") or [{}]
    content = (choices[0].get("message") or {}).get("content")
    if not isinstance(content, str) or not content.strip():
        raise ModelReplyError("The model returned an empty reply")
    return content, token_usage(response.get("usage"))


def tagged_data(tag: str, text: str) -> str:
    """Untrusted text for a prompt, in a tag it cannot close itself."""
    closing = f"</{tag}>"
    return f"<{tag}>\n{text.replace(closing, f'<\\/{tag}>')}\n{closing}"


# One JSON escape or a backslash that starts none; only the latter needs doubling.
_ESCAPE = re.compile(r'\\(?:(["\\/bfnrt]|u[0-9a-fA-F]{4})|)')


def _repair_escapes(text: str) -> str:
    """Double the backslashes that do not start a JSON escape, leaving written pairs untouched."""
    return _ESCAPE.sub(lambda match: match.group(0) if match.group(1) else "\\\\", text)


def parse_json_object(reply: str) -> dict[str, Any]:
    """The JSON object in a reply, tolerating a code fence or prose around it."""
    start, end = reply.find("{"), reply.rfind("}")
    if start < 0 or end < start:
        raise ModelReplyError("The model did not reply with JSON")
    body = reply[start : end + 1]
    try:
        parsed = json.loads(body, strict=False)
    except ValueError:
        try:
            parsed = json.loads(_repair_escapes(body), strict=False)
        except ValueError as exc:
            raise ModelReplyError("The model did not reply with valid JSON") from exc
    if not isinstance(parsed, dict):
        raise ModelReplyError("The model did not reply with a JSON object")
    return parsed
