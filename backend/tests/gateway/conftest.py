"""Shared fixtures for model gateway tests."""

from __future__ import annotations

import httpx
import pytest

from app.billing.token_service import TokenService
from app.gateway import mineru_batch, protocols
from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability
from app.gateway.core import PreparedChat
from app.gateway.endpoints import GatewayEndpoint

ATTRIBUTION = CallAttribution("chat")


def make_endpoint(**overrides) -> GatewayEndpoint:
    values = {
        "provider_id": "test-provider",
        "display_name": "Test Provider",
        "driver": "openai_chat",
        "protocol": "openai_chat",
        "base_url": "https://api.example.com/v1",
        "api_key": "sk-test-key",
        "model": "gpt-4o-mini",
        "default_model": "gpt-4o-mini",
        "model_ids": ("gpt-4o-mini",),
    }
    values.update(overrides)
    return GatewayEndpoint(**values)


def make_prepared(endpoint: GatewayEndpoint | None = None, capability: Capability = Capability.CHAT) -> PreparedChat:
    return PreparedChat(
        endpoint=endpoint or make_endpoint(),
        capability=capability,
        clerk_user_id="clerk_test",
        attribution=ATTRIBUTION,
    )


@pytest.fixture
def unmetered(monkeypatch):
    """For tests of the upstream call itself, whose account has no stored row."""
    monkeypatch.setattr(TokenService, "get_account_balance", lambda self, clerk_user_id: None)
    monkeypatch.setattr(TokenService, "record_usage", lambda self, record, **kwargs: record.amount)


@pytest.fixture
def gateway_http(monkeypatch):
    """Route every outbound gateway HTTP call through one replaceable handler."""
    state = {
        "handler": lambda request: httpx.Response(
            500, json={"error": {"message": "handler not configured"}}, request=request
        )
    }

    def fake_new_client(timeout: float = protocols.REQUEST_TIMEOUT_SECONDS) -> httpx.Client:
        return httpx.Client(
            transport=httpx.MockTransport(lambda request: state["handler"](request)),
            timeout=timeout,
            follow_redirects=False,
        )

    def fake_mineru_batch_client(timeout: float) -> httpx.Client:
        return httpx.Client(
            transport=httpx.MockTransport(lambda request: state["handler"](request)),
            timeout=httpx.Timeout(timeout),
            follow_redirects=False,
        )

    monkeypatch.setattr(protocols, "new_client", fake_new_client)
    monkeypatch.setattr(mineru_batch, "new_client", fake_mineru_batch_client)
    return state
