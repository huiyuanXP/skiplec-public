"""BaseGPTService implementation backed by the model gateway."""

from __future__ import annotations

import json
import threading
from collections.abc import Generator, Iterable
from typing import Any

from app.chat.schemas import Message
from app.llm.base_service import BaseGPTService

from .billing import CallAttribution
from .capabilities import Capability
from .core import PreparedChat, prepare_chat, prepare_chat_from_config
from .errors import GatewayError


def _stream_usage_json(usage: dict[str, Any]) -> str:
    payload: dict[str, Any] = {}
    for key in ("prompt_tokens", "completion_tokens", "cached_tokens", "call_id", "amount"):
        if key in usage:
            payload[key] = usage[key]
    if "prompt_tokens" not in usage and "completion_tokens" not in usage:
        total = usage.get("total_tokens")
        if not isinstance(total, (int, float)) or isinstance(total, bool):
            reported = [
                usage[key]
                for key in ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")
                if isinstance(usage.get(key), (int, float)) and not isinstance(usage.get(key), bool)
            ]
            total = sum(reported) if reported else None
        if total is not None:
            payload["total_tokens"] = total
    return json.dumps(payload)


class GatewayChatService(BaseGPTService):
    """Chat service whose every call flows through an authorized gateway Endpoint."""

    def __init__(self, prepared: PreparedChat) -> None:
        self.prepared = prepared
        self.provider_id = prepared.provider_id
        self.driver = prepared.driver
        self.model = prepared.model
        self.capability = prepared.capability

    def generate_response(
        self,
        messages: Iterable[Message | dict[str, Any]],
        model: str,
        max_tokens: int | None = None,
        temperature: float = 0.7,
        timeout: float | None = None,
        deadline: float | None = None,
        cancel_event: threading.Event | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        formatted = self._format_messages(messages)
        return self.prepared.complete(
            formatted,
            model=model,
            max_tokens=max_tokens,
            temperature=temperature,
            extra=kwargs or None,
            timeout=timeout,
            deadline=deadline,
            cancel_event=cancel_event,
        )

    def generate_response_stream(
        self,
        messages: Iterable[Message | dict[str, Any]],
        model: str,
        max_tokens: int | None = None,
        temperature: float = 0.7,
        timeout: float | None = None,
        deadline: float | None = None,
        cancel_event: threading.Event | None = None,
        **kwargs: Any,
    ) -> Generator[str, None, None]:
        formatted = self._format_messages(messages)
        usage: dict[str, Any] = {}
        try:
            for event in self.prepared.stream(
                formatted,
                model=model,
                max_tokens=max_tokens,
                temperature=temperature,
                extra=kwargs or None,
                timeout=timeout,
                deadline=deadline,
                preview=True,
                cancel_event=cancel_event,
            ):
                event_type = event.get("type")
                if event_type == "text":
                    delta = event.get("text")
                    if isinstance(delta, str) and delta:
                        yield delta
                elif event_type == "final":
                    text = event.get("text")
                    if isinstance(text, str):
                        yield f"[FINAL]:{text}"
                elif event_type == "usage":
                    if isinstance(event.get("usage"), dict):
                        usage = event["usage"]
                elif event_type == "done":
                    amount = event.get("amount")
                    if amount is not None:
                        usage = {**usage, "amount": amount}
                    if usage:
                        yield f"[USAGE]:{_stream_usage_json(usage)}"
        except GatewayError as exc:
            from app.chat.attachments import IMAGE_REJECTION_MESSAGE, is_image_rejection_failure

            message = IMAGE_REJECTION_MESSAGE if is_image_rejection_failure(exc) else exc.message
            suffix = f" (call_id={exc.call_id})" if exc.call_id else ""
            yield f"[ERROR]: {message}{suffix}"


def get_chat_service(
    clerk_user_id: str,
    provider_id: str | None,
    model: str | None,
    capability: Capability = Capability.CHAT,
    *,
    attribution: CallAttribution,
) -> GatewayChatService:
    return GatewayChatService(
        prepare_chat(clerk_user_id, provider_id, model, capability, attribution=attribution)
    )


def get_chat_service_for_config(
    clerk_user_id: str,
    config: Any,
    model: str | None,
    capability: Capability = Capability.CHAT,
    *,
    attribution: CallAttribution,
) -> GatewayChatService:
    return GatewayChatService(
        prepare_chat_from_config(clerk_user_id, config, model, capability, attribution=attribution)
    )
