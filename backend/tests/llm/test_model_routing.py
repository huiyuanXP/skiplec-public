import json
from unittest.mock import MagicMock

import pytest

from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability
from app.gateway.service import GatewayChatService
from app.llm.pricing import usage_cost
from app.note_generation.chaptered.models import Usage


@pytest.mark.parametrize(
    ("model", "effort", "expected"),
    [("claude-opus-5-5", "medium", "medium"), ("qwen3.8:27b", "medium", None), ("claude-opus-5-5", None, None)],
)
def test_claude_requests_carry_the_configured_reasoning_effort(monkeypatch, model, effort, expected):
    from app.gateway.endpoints import GatewayEndpoint
    from app.gateway.protocols import chat_payload

    monkeypatch.setattr("app.gateway.protocols.settings.CLAUDE_REASONING_EFFORT", effort)
    endpoint = GatewayEndpoint(
        provider_id="custom",
        display_name="custom",
        driver="openai_chat",
        protocol="openai_chat",
        base_url="https://custom.example/v1",
        api_key="k",
        model=model,
        default_model=model,
    )
    payload = chat_payload(endpoint, [{"role": "user", "content": "hi"}], max_tokens=None, temperature=0.7)

    assert payload.get("reasoning_effort") == expected


def test_stream_usage_reports_cached_prompt_tokens(monkeypatch):
    from app.gateway.capabilities import Capability
    from app.gateway.core import PreparedChat
    from app.gateway.endpoints import GatewayEndpoint

    endpoint = GatewayEndpoint(
        provider_id="custom",
        display_name="custom",
        driver="openai_chat",
        protocol="openai_chat",
        base_url="https://custom.example/v1",
        api_key="k",
        model="claude-opus-5-5",
        default_model="claude-opus-5-5",
    )
    lines = [
        'data: {"choices":[{"delta":{"content":"hi"}}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":200,"prompt_tokens_details":{"cached_tokens":400}}}',
        "data: [DONE]",
    ]
    response = MagicMock()
    response.status_code = 200
    response.iter_lines.return_value = lines
    stream_context = MagicMock()
    stream_context.__enter__.return_value = response
    stream_context.__exit__.return_value = False
    client = MagicMock()
    client.stream.return_value = stream_context
    client.__enter__.return_value = client
    client.__exit__.return_value = False
    monkeypatch.setattr("app.gateway.protocols.new_client", lambda *args, **kwargs: client)
    service = GatewayChatService(PreparedChat(
        endpoint=endpoint, capability=Capability.CHAT, clerk_user_id="clerk_testuser", attribution=CallAttribution("chat")
    ))

    out = list(service.generate_response_stream([{"role": "user", "content": "hi"}], model="claude-opus-5-5"))

    usage = json.loads(out[-1].removeprefix("[USAGE]:"))
    assert (usage["prompt_tokens"], usage["completion_tokens"], usage["cached_tokens"]) == (1000, 200, 400)
    assert usage["call_id"].startswith("call_")


def test_gateway_chat_service_forwards_stream_timeout_and_deadline():
    from app.gateway.capabilities import Capability

    prepared = MagicMock()
    prepared.capability = Capability.CHAT
    prepared.stream.return_value = iter([{"type": "text", "text": "ok"}])
    service = GatewayChatService(prepared)

    chunks = list(
        service.generate_response_stream(
            [{"role": "user", "content": "hi"}],
            model="claude-opus-5-5",
            timeout=3.0,
            deadline=123.5,
        )
    )

    assert chunks == ["ok"]
    assert prepared.stream.call_args.kwargs["timeout"] == 3.0
    assert prepared.stream.call_args.kwargs["deadline"] == 123.5


def test_gateway_chat_service_forwards_generate_response_deadline():
    from app.gateway.capabilities import Capability

    prepared = MagicMock()
    prepared.capability = Capability.CHAT
    prepared.complete.return_value = {"choices": [{"message": {"content": "ok"}}], "usage": {}}
    service = GatewayChatService(prepared)

    service.generate_response(
        [{"role": "user", "content": "hi"}], model="claude-opus-5-5", timeout=3.0, deadline=150.0
    )

    assert prepared.complete.call_args.kwargs["timeout"] == 3.0
    assert prepared.complete.call_args.kwargs["deadline"] == 150.0
    assert prepared.complete.call_args.kwargs["extra"] is None


def test_gateway_chat_service_marks_the_final_stream_text():
    from app.gateway.capabilities import Capability

    prepared = MagicMock()
    prepared.capability = Capability.CHAT
    prepared.stream.return_value = iter(
        [
            {"type": "text", "text": "working"},
            {"type": "final", "text": "final answer"},
            {"type": "usage", "usage": {"call_id": "call_1", "input_tokens": 7}},
            {"type": "done", "call_id": "call_1", "amount": 0.0},
        ]
    )
    service = GatewayChatService(prepared)

    chunks = list(service.generate_response_stream([{"role": "user", "content": "hi"}], model="m"))

    assert chunks[0] == "working"
    assert chunks[1] == "[FINAL]:final answer"
    usage = json.loads(chunks[2].removeprefix("[USAGE]:"))
    assert usage == {"call_id": "call_1", "total_tokens": 7, "amount": 0.0}


def test_opus_cost_uses_the_price_table():
    cost = usage_cost("claude-opus-5-5", input_tokens=1_000_000, output_tokens=1_000_000, cache_read_tokens=1_000_000)

    assert cost == pytest.approx(4 + 20 + 0.20)
    assert usage_cost("qwen3.8:27b", input_tokens=5_000_000, output_tokens=5_000_000) == 0.0


@pytest.mark.parametrize(
    "raw",
    [
        {"prompt_tokens": 1500, "completion_tokens": 100, "prompt_tokens_details": {"cached_tokens": 500}},
        {"prompt_tokens": 1500, "completion_tokens": 100, "cached_tokens": 500},
        {"input_tokens": 1000, "output_tokens": 100, "cache_read_input_tokens": 500},
    ],
)
def test_usage_from_provider_payload_splits_cached_input_and_prices_it(raw):
    usage = Usage.from_provider("claude-opus-5-5", raw)

    assert (usage.input_tokens, usage.output_tokens, usage.cache_read_tokens) == (1000, 100, 500)
    assert usage.cost_usd == pytest.approx((1000 * 4 + 100 * 20 + 500 * 0.20) / 1_000_000)


def test_usage_from_provider_payload_separates_cache_writes():
    raw = {"prompt_tokens": 1300, "completion_tokens": 10, "prompt_tokens_details": {"cached_tokens": 0, "cache_write_tokens": 300}}

    usage = Usage.from_provider("claude-opus-5-5", raw)

    assert (usage.input_tokens, usage.cache_write_tokens) == (1000, 300)
    assert usage.cost_usd == pytest.approx((1000 * 4 + 10 * 20 + 300 * 5) / 1_000_000)


def test_usage_from_provider_accepts_missing_and_null_fields():
    empty = Usage.from_provider("claude-opus-5-5", {})
    null_prompt = Usage.from_provider("claude-opus-5-5", {"prompt_tokens": None, "input_tokens": 12, "output_tokens": 3})
    null_output = Usage.from_provider("claude-opus-5-5", {"input_tokens": 12, "output_tokens": None})
    prompt_only = Usage.from_provider("claude-opus-5-5", {"prompt_tokens": 5})

    assert (empty.input_tokens, empty.output_tokens, empty.cache_read_tokens, empty.cache_write_tokens) == (
        0,
        0,
        0,
        0,
    )
    assert (null_prompt.input_tokens, null_prompt.output_tokens) == (12, 3)
    assert (null_output.input_tokens, null_output.output_tokens) == (12, 0)
    assert (prompt_only.input_tokens, prompt_only.output_tokens) == (5, 0)


@pytest.mark.parametrize(("with_image", "capability"), [(True, Capability.VISION), (False, Capability.CHAT)])
def test_generate_response_picks_vision_or_chat_service(tmp_path, monkeypatch, with_image, capability):
    from app.llm.base_service import BaseGPTService
    from app.llm.gpt_handler import gpt_handler

    picture = tmp_path / "slide.png"
    picture.write_bytes(b"png")
    messages = (
        BaseGPTService.create_messages(picture_files=[str(picture)], prompt="Describe")
        if with_image
        else [{"role": "user", "content": "Describe"}]
    )
    service = MagicMock()
    service.generate_response.return_value = {"choices": [{"message": {"content": "ok"}}], "usage": {}}
    pick = MagicMock(return_value=service)
    monkeypatch.setattr("app.llm.gpt_handler.get_chat_service", pick)
    attribution = CallAttribution("slides_parse")
    model = "vision-model" if with_image else "chat-model"

    result = gpt_handler.generate_response(
        clerk_user_id="clerk_test",
        provider_id="builtin",
        messages=messages,
        model=model,
        attribution=attribution,
        max_tokens=12,
        temperature=0.3,
    )

    assert result == {"choices": [{"message": {"content": "ok"}}], "usage": {}}
    pick.assert_called_once_with("clerk_test", "builtin", model, capability, attribution=attribution)
    service.generate_response.assert_called_once_with(
        messages=messages,
        model=model,
        max_tokens=12,
        temperature=0.3,
        cancel_event=None,
    )
