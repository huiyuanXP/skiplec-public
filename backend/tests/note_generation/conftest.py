"""Shared fixtures for note generation tests."""

import pytest

from app.gateway import endpoints
from app.llm.endpoint_config_service import EndpointRuntimeConfig


@pytest.fixture
def chapter_endpoint(monkeypatch, self_hosted_edition):
    config = EndpointRuntimeConfig(
        endpoint_id="custom",
        display_name="Custom",
        driver="openai_chat",
        base_url="https://custom.example/v1",
        models_url="",
        api_key="provider-key",
        default_model="m",
        model_ids=["m"],
        is_active=True,
    )
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *_: config)
    return config
