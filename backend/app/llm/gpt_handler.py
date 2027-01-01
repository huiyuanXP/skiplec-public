"""Single facade for Endpoint configuration, gateway services, and model probes."""

from __future__ import annotations

import threading
from collections.abc import Generator
from typing import Any

from app.chat.schemas import Message
from app.gateway import catalog as gateway_catalog
from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability, messages_capability
from app.gateway.service import get_chat_service, get_chat_service_for_config
from app.llm.base_service import BaseGPTService
from app.llm.endpoint_config_service import (
    EndpointRuntimeConfig,
    get_endpoint_config,
)
from app.shared.logger import get_logger

logger = get_logger(__name__)


class GPTHandler:
    """Facade over Endpoint configuration and the model gateway."""

    def get_endpoint_config(
        self, clerk_user_id: str, endpoint_id: str | None, model: str | None = None
    ) -> EndpointRuntimeConfig:
        """Resolve the selected endpoint, or the account default when none is given."""
        return get_endpoint_config(clerk_user_id, endpoint_id, model)

    def get_service_for_user(
        self,
        clerk_user_id: str,
        provider_id: str | None,
        model: str | None = None,
        capability: Capability = Capability.CHAT,
        *,
        attribution: CallAttribution,
    ) -> BaseGPTService:
        return get_chat_service(clerk_user_id, provider_id, model, capability, attribution=attribution)

    def get_service_for_config(
        self,
        provider: EndpointRuntimeConfig,
        clerk_user_id: str,
        model: str | None = None,
        capability: Capability = Capability.CHAT,
        *,
        attribution: CallAttribution,
    ) -> BaseGPTService:
        return get_chat_service_for_config(
            clerk_user_id,
            provider,
            model or provider.default_model,
            capability,
            attribution=attribution,
        )

    def list_models(self, clerk_user_id: str, provider_id: str | None) -> list[dict[str, Any]]:
        return gateway_catalog.list_models(clerk_user_id, provider_id)

    def test_connection(
        self,
        clerk_user_id: str,
        provider_id: str | None,
        model: str | None = None,
        *,
        config: EndpointRuntimeConfig | None = None,
    ) -> dict[str, Any]:
        """Check the provider; with ``model``, finish with a one-token gateway chat probe."""
        return gateway_catalog.test_connection(
            clerk_user_id,
            provider_id,
            model=model,
            config=config,
        )

    def generate_response(
        self,
        *,
        clerk_user_id: str,
        provider_id: str | None,
        messages: list[Message | dict[str, Any]],
        model: str,
        attribution: CallAttribution,
        max_tokens: int | None = None,
        temperature: float = 0.7,
        cancel_event: threading.Event | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        capability = messages_capability([message for message in messages if isinstance(message, dict)])
        service = self.get_service_for_user(
            clerk_user_id, provider_id, model, capability=capability, attribution=attribution
        )
        return service.generate_response(
            messages=messages,
            model=model,
            max_tokens=max_tokens,
            temperature=temperature,
            cancel_event=cancel_event,
            **kwargs,
        )

    def generate_response_stream(
        self,
        *,
        clerk_user_id: str,
        provider_id: str | None,
        messages: list[Message | dict[str, Any]],
        model: str,
        attribution: CallAttribution,
        max_tokens: int | None = None,
        temperature: float = 0.7,
        cancel_event: threading.Event | None = None,
        **kwargs: Any,
    ) -> Generator[str, None, None]:
        service = self.get_service_for_user(clerk_user_id, provider_id, model, attribution=attribution)
        yield from service.generate_response_stream(
            messages=messages,
            model=model,
            max_tokens=max_tokens,
            temperature=temperature,
            cancel_event=cancel_event,
            **kwargs,
        )


gpt_handler = GPTHandler()
