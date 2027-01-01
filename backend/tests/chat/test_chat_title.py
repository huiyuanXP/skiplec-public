"""Title generation reuses the exact configuration and service the chat turn authorized.

The first message's title used to re-resolve the active provider with
`(clerk_user_id, None, None)`, so a locally selected provider B still sent the
first message to the default service A. These tests pin the reuse.
"""

from unittest.mock import MagicMock, patch

import pytest

from app.chat.routes import TitleContext, _generate_title_with_fallback, _title_models
from app.gateway.errors import GatewayBillingError, InsufficientBalanceError
from app.llm.endpoint_config_service import EndpointRuntimeConfig


def _config(provider_id: str = "openrouter", default_model: str = "model-b") -> EndpointRuntimeConfig:
    return EndpointRuntimeConfig(
        endpoint_id=provider_id,
        display_name=provider_id,
        driver="openai_chat",
        base_url="https://b.example/v1",
        models_url="",
        api_key="key-b-0000",
        default_model=default_model,
        model_ids=[default_model, "model-c"],
        is_active=True,
    )


def _context(service, config) -> TitleContext:
    return TitleContext(service, config, lambda: True)


def test_title_uses_the_turns_own_service_and_models():
    service = MagicMock()
    service.generate_response.return_value = {"choices": [{"message": {"content": "  A Short Title  "}}]}
    config = _config()

    title = _generate_title_with_fallback(_context(service, config), "hello world")

    assert title == "A Short Title"
    call = service.generate_response.call_args
    assert call.kwargs["model"] == "model-b"
    assert call.kwargs["max_tokens"] == 20


def test_title_falls_back_to_truncation_when_the_turn_service_fails():
    service = MagicMock()
    service.generate_response.return_value = {"error": "upstream down"}
    config = _config()

    title = _generate_title_with_fallback(_context(service, config), "explain quantum tunneling")

    assert title == "explain quantum tunneling"[:30]
    assert [call.kwargs["model"] for call in service.generate_response.call_args_list] == [
        "model-b",
        "model-c",
    ]


@pytest.mark.parametrize("error", [InsufficientBalanceError, GatewayBillingError])
def test_title_stops_calling_models_once_the_gateway_blocks_billing(error):
    service = MagicMock()
    service.generate_response.side_effect = error("The gateway cannot charge this account")

    title = _generate_title_with_fallback(_context(service, _config()), "explain quantum tunneling")

    assert title == "explain quantum tunneling"[:30]
    assert service.generate_response.call_count == 1


def test_title_models_draw_from_the_turn_config_only():
    models = _title_models(_config(default_model="model-b"))

    assert models == ["model-b", "model-c"]


def test_title_checks_liveness_before_each_fallback():
    service = MagicMock()
    service.generate_response.return_value = {"error": "unavailable"}
    live = MagicMock(side_effect=[True, False])
    assert _generate_title_with_fallback(TitleContext(service, _config(), live), "Hello") == "Hello"
    service.generate_response.assert_called_once()


def test_title_uses_explicit_turn_endpoint(local_chat_account, store_endpoint):
    from tests.chat.test_chat_api import ask

    owner = local_chat_account
    store_endpoint(owner.clerk_id, "openrouter", model_ids=["model-b", "model-c"], is_active=True)
    provider = MagicMock()
    service = MagicMock()
    service.generate_response.return_value = {"choices": [{"message": {"content": "Short title"}}]}
    with (
        patch("app.chat.routes.gpt_handler.get_endpoint_config", return_value=_config()) as resolve,
        patch("app.chat.routes.get_chat_service_for_config", return_value=service),
    ):
        turn = ask(owner, provider, message="Hello", model="model-b", provider="openrouter")
    assert turn.result["meta"]["title"] == "Short title"
    assert all(call.args[1:] == ("openrouter", "model-b") for call in resolve.call_args_list)
    service.generate_response.assert_called_once()
