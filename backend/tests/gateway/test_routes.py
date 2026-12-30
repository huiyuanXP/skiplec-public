"""HTTP gateway endpoints: OpenAI, Anthropic Messages and Responses compatibility."""

from __future__ import annotations

import json

import httpx
import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import PlatformProviderConfig
from app.gateway import endpoints
from app.gateway.capabilities import Capability
from tests.gateway.conftest import ATTRIBUTION


def _sse(*chunks: dict | str) -> bytes:
    return "".join(
        f"data: {chunk}\n\n" if isinstance(chunk, str) else f"data: {json.dumps(chunk)}\n\n" for chunk in chunks
    ).encode()


def _completion(text: str = "hello", *, call_id_suffix: str = "") -> dict:
    return {
        "id": f"chatcmpl-test{call_id_suffix}",
        "choices": [
            {
                "message": {"role": "assistant", "content": text},
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6},
    }


@pytest.fixture
def gateway_client(authenticated_client, configured_platform_provider, monkeypatch):
    """An authenticated hosted-edition client with a configured platform provider."""
    monkeypatch.setattr(endpoints, "validate_provider_base_url", lambda base_url: base_url)
    return authenticated_client


def test_gateway_requires_authentication(client):
    response = client.post(
        "/api/gateway/v1/chat/completions",
        json={"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}]},
    )

    assert response.status_code == 401


def test_gateway_missing_platform_key_answers_503(authenticated_client, monkeypatch):
    monkeypatch.setattr(endpoints, "validate_provider_base_url", lambda base_url: base_url)
    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        if row is not None:
            session.delete(row)
            session.commit()

    response = authenticated_client.post(
        "/api/gateway/v1/chat/completions",
        json={"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}]},
    )

    assert response.status_code == 503
    payload = response.json()
    assert payload["error"]["code"] == "endpoint_not_configured"
    assert payload["error"]["call_id"].startswith("call_")
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]


def test_gateway_openai_chat_success(gateway_client, gateway_http):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json=_completion("openai ok"), request=request)

    gateway_http["handler"] = handler
    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 32,
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert response.headers["X-Skiplec-Call-Id"] == payload["call_id"]
    assert payload["call_id"].startswith("call_")
    assert payload["usage"]["call_id"] == payload["call_id"]
    assert payload["choices"][0]["message"]["content"] == "openai ok"
    request = captured[0]
    assert str(request.url) == "https://platform.example/v1/chat/completions"
    assert request.headers["authorization"] == "Bearer hosted-test-key"
    assert json.loads(request.content)["model"] == "gpt-4o-mini"


def test_gateway_anthropic_messages_success(gateway_client, gateway_http):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {"role": "assistant", "content": "anthropic ok"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            },
            request=request,
        )

    gateway_http["handler"] = handler
    response = gateway_client.post(
        "/api/gateway/v1/messages",
        json={
            "model": "gpt-4o-mini",
            "system": "be brief",
            "max_tokens": 64,
            "messages": [{"role": "user", "content": [{"type": "text", "text": "hello"}]}],
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert response.headers["X-Skiplec-Call-Id"] == payload["call_id"]
    assert payload["content"] == [{"type": "text", "text": "anthropic ok"}]
    assert payload["usage"]["input_tokens"] == 3
    assert payload["usage"]["output_tokens"] == 2
    assert payload["usage"]["call_id"] == payload["call_id"]
    body = json.loads(captured[0].content)
    assert body["messages"][0] == {"role": "system", "content": "be brief"}
    assert body["messages"][1] == {"role": "user", "content": "hello"}


def test_gateway_responses_success(gateway_client, gateway_http):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {"role": "assistant", "content": "responses ok"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 5, "completion_tokens": 1, "total_tokens": 6},
            },
            request=request,
        )

    gateway_http["handler"] = handler
    response = gateway_client.post(
        "/api/gateway/v1/responses",
        json={
            "model": "gpt-4o-mini",
            "instructions": "be brief",
            "input": "hello",
            "max_output_tokens": 64,
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert response.headers["X-Skiplec-Call-Id"] == payload["call_id"]
    assert payload["output_text"] == "responses ok"
    assert payload["usage"]["input_tokens"] == 5
    assert payload["usage"]["output_tokens"] == 1
    assert payload["usage"]["call_id"] == payload["call_id"]
    body = json.loads(captured[0].content)
    assert body["messages"][0] == {"role": "system", "content": "be brief"}
    assert body["messages"][1] == {"role": "user", "content": "hello"}


def test_gateway_responses_input_image_reaches_chat_endpoint(gateway_client, gateway_http):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json=_completion(), request=request)

    gateway_http["handler"] = handler
    response = gateway_client.post(
        "/api/gateway/v1/responses",
        json={
            "model": "gpt-4o-mini",
            "input": [
                {
                    "role": "user",
                    "content": [
                        {"type": "input_text", "text": "look"},
                        {"type": "input_image", "image_url": "https://example.com/a.png"},
                    ],
                }
            ],
        },
    )

    assert response.status_code == 200, response.text
    body = json.loads(captured[0].content)
    assert body["messages"] == [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "look"},
                {"type": "image_url", "image_url": {"url": "https://example.com/a.png"}},
            ],
        }
    ]


def test_gateway_openai_stream_success(gateway_client, gateway_http):
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_sse(
            {"choices": [{"delta": {"content": "str"}}]},
            {"choices": [{"delta": {"content": "eam"}, "finish_reason": "stop"}]},
            {"choices": [], "usage": {"prompt_tokens": 2, "completion_tokens": 2, "total_tokens": 4}},
            "[DONE]",
        ),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )

    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={"model": "gpt-4o-mini", "stream": True, "messages": [{"role": "user", "content": "hi"}]},
    )

    assert response.status_code == 200
    assert response.headers["X-Skiplec-Call-Id"].startswith("call_")
    chunks = [line[6:] for line in response.text.splitlines() if line.startswith("data: ") and line != "data: [DONE]"]
    parsed = [json.loads(chunk) for chunk in chunks]
    assert "".join(part["choices"][0]["delta"].get("content", "") for part in parsed if part.get("choices")) == "stream"
    assert any(part["call_id"] == response.headers["X-Skiplec-Call-Id"] for part in parsed)
    assert any(part.get("usage", {}).get("call_id") == response.headers["X-Skiplec-Call-Id"] for part in parsed)


@pytest.mark.usefixtures("self_hosted_edition", "unmetered")
def test_gateway_openai_stream_returns_the_agent_final_answer(gateway_client, monkeypatch):
    from app.llm import agent_provider_registry
    from tests.gateway.test_agent_provider import FakeDaemon, _install, _provider

    monkeypatch.setattr(
        agent_provider_registry, "get_agent_provider", lambda clerk_user_id, provider_id: _provider()
    )
    _install(
        monkeypatch,
        FakeDaemon(
            stream_effects=[
                [
                    {"type": "text", "text": "Let me check the source."},
                    {
                        "type": "result",
                        "text": "Final answer.",
                        "usage": {"input_tokens": 4, "output_tokens": 2},
                    },
                ]
            ]
        ),
    )

    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={
            "provider": "agent:codex",
            "model": "gpt-6",
            "stream": True,
            "messages": [{"role": "user", "content": "hi"}],
        },
    )

    assert response.status_code == 200
    chunks = [line[6:] for line in response.text.splitlines() if line.startswith("data: ") and line != "data: [DONE]"]
    parsed = [json.loads(chunk) for chunk in chunks]
    assert "".join(
        part["choices"][0]["delta"].get("content", "") for part in parsed if part.get("choices")
    ) == "Final answer."


def test_gateway_anthropic_stream_success(gateway_client, gateway_http):
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_sse(
            {"choices": [{"delta": {"content": "Hi"}}]},
            {"choices": [], "usage": {"prompt_tokens": 2, "completion_tokens": 1, "total_tokens": 3}},
            "[DONE]",
        ),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )

    response = gateway_client.post(
        "/api/gateway/v1/messages",
        json={"model": "gpt-4o-mini", "stream": True, "messages": [{"role": "user", "content": "hi"}]},
    )

    assert response.status_code == 200
    call_id = response.headers["X-Skiplec-Call-Id"]
    assert "event: message_start" in response.text
    assert "event: content_block_delta" in response.text
    assert '"text": "Hi"' in response.text or '"text":"Hi"' in response.text
    assert "event: message_stop" in response.text
    assert call_id in response.text


def test_gateway_responses_stream_success(gateway_client, gateway_http):
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_sse(
            {"choices": [{"delta": {"content": "Hi"}}]},
            {"choices": [], "usage": {"prompt_tokens": 2, "completion_tokens": 1, "total_tokens": 3}},
            "[DONE]",
        ),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )

    response = gateway_client.post(
        "/api/gateway/v1/responses",
        json={"model": "gpt-4o-mini", "stream": True, "input": "hi"},
    )

    assert response.status_code == 200
    call_id = response.headers["X-Skiplec-Call-Id"]
    assert "response.output_text.delta" in response.text
    assert "response.completed" in response.text
    assert call_id in response.text


def test_gateway_stream_interruption_emits_error_with_call_id(gateway_client, gateway_http):
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_sse({"choices": [{"delta": {"content": "partial"}}]}),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )

    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={"model": "gpt-4o-mini", "stream": True, "messages": [{"role": "user", "content": "hi"}]},
    )

    assert response.status_code == 200
    call_id = response.headers["X-Skiplec-Call-Id"]
    assert call_id.startswith("call_")
    error_chunk = next(
        json.loads(line[6:])
        for line in response.text.splitlines()
        if line.startswith("data: ") and line != "data: [DONE]" and '"error"' in line
    )
    assert error_chunk["error"]["code"] == "upstream_stream_interrupted"
    assert error_chunk["error"]["call_id"] == call_id


@pytest.mark.parametrize("path", ["/api/gateway/v1/chat/completions", "/api/gateway/v1/messages"])
def test_gateway_upstream_5xx_answers_with_call_id(gateway_client, gateway_http, path):
    gateway_http["handler"] = lambda request: httpx.Response(
        503,
        json={"error": {"message": "overloaded"}},
        request=request,
    )
    body = (
        {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}]}
        if "chat" in path
        else {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}], "max_tokens": 10}
    )

    response = gateway_client.post(path, json=body)

    assert response.status_code == 502
    payload = response.json()
    assert payload["error"]["code"] == "upstream_error"
    assert payload["error"]["message"] == "Upstream returned HTTP 503"
    assert "overloaded" not in payload["error"]["message"]
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]


def test_gateway_upstream_timeout_answers_504(gateway_client, gateway_http):
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    gateway_http["handler"] = handler
    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}]},
    )

    assert response.status_code == 504
    payload = response.json()
    assert payload["error"]["code"] == "upstream_timeout"
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]


def test_gateway_rejects_capability_mismatch(gateway_client):
    image_message = {
        "model": "gpt-4o-mini",
        "messages": [
            {
                "role": "user",
                "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}],
            }
        ],
        "capability": "chat",
    }
    image_response = gateway_client.post("/api/gateway/v1/chat/completions", json=image_message)
    assert image_response.status_code == 400
    image_error = image_response.json()["error"]
    assert image_error["code"] == "capability_mismatch"
    assert image_error["call_id"].startswith("call_")
    assert image_response.headers["X-Skiplec-Call-Id"] == image_error["call_id"]

    stt_response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "hi"}],
            "capability": "stt",
        },
    )
    assert stt_response.status_code == 400
    stt_error = stt_response.json()["error"]
    assert stt_error["code"] == "capability_mismatch"
    assert stt_error["call_id"].startswith("call_")


def test_gateway_rejects_unknown_capability(gateway_client):
    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "hi"}],
            "capability": "telepathy",
        },
    )

    assert response.status_code == 400
    payload = response.json()
    assert payload["error"]["code"] == "invalid_request"
    assert payload["error"]["call_id"].startswith("call_")
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]


def test_gateway_request_validation_error_has_call_id(gateway_client):
    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={"model": "gpt-4o-mini", "messages": []},
    )

    assert response.status_code == 400
    payload = response.json()
    assert payload["error"]["code"] == "invalid_request"
    assert payload["error"]["call_id"].startswith("call_")
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]


def test_gateway_responses_converts_tools_for_chat_endpoint(gateway_client, gateway_http):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": None,
                            "tool_calls": [
                                {
                                    "id": "call_lookup",
                                    "type": "function",
                                    "function": {"name": "lookup", "arguments": '{"q":"x"}'},
                                }
                            ],
                        },
                        "finish_reason": "tool_calls",
                    }
                ],
                "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6},
            },
            request=request,
        )

    gateway_http["handler"] = handler
    response = gateway_client.post(
        "/api/gateway/v1/responses",
        json={
            "model": "gpt-4o-mini",
            "input": "hello",
            "tools": [
                {
                    "type": "function",
                    "name": "lookup",
                    "description": "find",
                    "parameters": {"type": "object", "properties": {}},
                }
            ],
        },
    )

    assert response.status_code == 200
    body = json.loads(captured[0].content)
    assert body["tools"] == [
        {
            "type": "function",
            "function": {
                "name": "lookup",
                "description": "find",
                "parameters": {"type": "object", "properties": {}},
            },
        }
    ]
    payload = response.json()
    assert payload["output"] == [
        {
            "type": "function_call",
            "call_id": "call_lookup",
            "name": "lookup",
            "arguments": '{"q":"x"}',
        }
    ]


def test_gateway_responses_stream_emits_function_call_events(gateway_client, gateway_http):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(
            200,
            content=_sse(
                {
                    "choices": [
                        {
                            "delta": {
                                "tool_calls": [
                                    {
                                        "index": 0,
                                        "id": "call_lookup",
                                        "type": "function",
                                        "function": {"name": "lookup", "arguments": ""},
                                    }
                                ]
                            }
                        }
                    ]
                },
                {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": '{"q":"x"}'}}]}}]},
                {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]},
                {"choices": [], "usage": {"prompt_tokens": 2, "completion_tokens": 1, "total_tokens": 3}},
                "[DONE]",
            ),
            headers={"Content-Type": "text/event-stream"},
            request=request,
        )

    gateway_http["handler"] = handler
    response = gateway_client.post(
        "/api/gateway/v1/responses",
        json={
            "model": "gpt-4o-mini",
            "input": "hello",
            "stream": True,
            "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}],
        },
    )

    assert response.status_code == 200
    body = json.loads(captured[0].content)
    assert body["tools"] == [
        {
            "type": "function",
            "function": {"name": "lookup", "description": "", "parameters": {"type": "object"}},
        }
    ]
    events = [
        json.loads(line[6:])
        for line in response.text.splitlines()
        if line.startswith("data: ") and line != "data: [DONE]"
    ]
    added = next(event for event in events if event["type"] == "response.output_item.added")
    assert added["output_index"] == 0
    assert added["item"]["type"] == "function_call"
    assert added["item"]["name"] == "lookup"
    assert added["item"]["call_id"] == "call_lookup"
    delta = next(event for event in events if event["type"] == "response.function_call_arguments.delta")
    assert delta["item_id"] == added["item"]["id"]
    assert delta["delta"] == '{"q":"x"}'
    done = next(event for event in events if event["type"] == "response.output_item.done")
    assert done["item"]["arguments"] == '{"q":"x"}'
    completed = next(event for event in events if event["type"] == "response.completed")
    assert completed["response"]["output"][0]["type"] == "function_call"
    assert completed["response"]["output"][0]["arguments"] == '{"q":"x"}'
    assert completed["response"]["usage"]["call_id"] == response.headers["X-Skiplec-Call-Id"]


def test_gateway_anthropic_stream_closes_blocks_and_reports_tool_use(gateway_client, gateway_http):
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_sse(
            {"choices": [{"delta": {"content": "checking"}}]},
            {
                "choices": [
                    {
                        "delta": {
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "id": "call_lookup",
                                    "type": "function",
                                    "function": {"name": "lookup", "arguments": ""},
                                }
                            ]
                        }
                    }
                ]
            },
            {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": '{"q":"x"}'}}]}}]},
            {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]},
            {"choices": [], "usage": {"prompt_tokens": 2, "completion_tokens": 1, "total_tokens": 3}},
            "[DONE]",
        ),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )

    response = gateway_client.post(
        "/api/gateway/v1/messages",
        json={
            "model": "gpt-4o-mini",
            "stream": True,
            "max_tokens": 32,
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [{"name": "lookup", "description": "find", "input_schema": {"type": "object"}}],
        },
    )

    assert response.status_code == 200
    events: list[tuple[str, dict]] = []
    lines = response.text.splitlines()
    for index, line in enumerate(lines):
        if line.startswith("event: "):
            payload = json.loads(lines[index + 1][6:])
            events.append((line[7:], payload))
    starts = [payload for name, payload in events if name == "content_block_start"]
    stops = [payload for name, payload in events if name == "content_block_stop"]
    assert [start["content_block"]["type"] for start in starts] == ["text", "tool_use"]
    assert [stop["index"] for stop in stops] == [0, 1]
    assert any(
        name == "content_block_delta"
        and payload["delta"]["type"] == "input_json_delta"
        and payload["delta"]["partial_json"] == '{"q":"x"}'
        for name, payload in events
    )
    message_delta = next(payload for name, payload in events if name == "message_delta")
    assert message_delta["delta"]["stop_reason"] == "tool_use"
    assert message_delta["usage"]["call_id"] == response.headers["X-Skiplec-Call-Id"]
    assert events[-1][0] == "message_stop"


@pytest.mark.parametrize(
    "body",
    [
        {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}], "temperature": None},
        {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}], "temperature": "hot"},
        {"model": "gpt-4o-mini", "messages": ["not-an-object"]},
        {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": [{"type": "text", "text": "hi"}, 4]}]},
        {
            "model": "gpt-4o-mini",
            "messages": [
                {"role": "user", "content": [{"type": "image_url", "image_url": "https://example.com/a.png"}]}
            ],
        },
        {
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": ""}}]}],
        },
        {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}], "max_tokens": "32"},
    ],
)
def test_gateway_malformed_input_answers_400_before_streaming(gateway_client, gateway_http, body):
    called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200, json=_completion(), request=request)

    gateway_http["handler"] = handler
    for stream in (False, True):
        response = gateway_client.post(
            "/api/gateway/v1/chat/completions",
            json={**body, "stream": stream},
        )
        assert response.status_code == 400, response.text
        payload = response.json()
        assert payload["error"]["code"] == "invalid_request"
        assert payload["error"]["call_id"].startswith("call_")
        assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]
    assert called is False


@pytest.mark.parametrize(
    ("path", "body"),
    [
        ("/api/gateway/v1/messages", {"model": "gpt-4o-mini", "messages": ["bad"]}),
        (
            "/api/gateway/v1/messages",
            {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}], "temperature": None},
        ),
        ("/api/gateway/v1/responses", {"model": "gpt-4o-mini", "input": ["bad"]}),
        (
            "/api/gateway/v1/responses",
            {
                "model": "gpt-4o-mini",
                "input": [
                    {
                        "role": "user",
                        "content": [{"type": "input_image", "image_url": {"url": "https://example.com/a.png"}}],
                    }
                ],
            },
        ),
        ("/api/gateway/v1/responses", {"model": "gpt-4o-mini", "input": [{"role": 4, "content": "hi"}]}),
        ("/api/gateway/v1/responses", {"model": "gpt-4o-mini", "input": "hi", "temperature": None}),
    ],
)
def test_gateway_other_endpoints_reject_malformed_input(gateway_client, path, body):
    response = gateway_client.post(path, json=body)

    assert response.status_code == 400
    payload = response.json()
    assert payload["error"]["code"] == "invalid_request"
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]


def test_gateway_invalid_json_answers_400_with_call_id(gateway_client):
    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        content=b"{not json",
        headers={"Content-Type": "application/json"},
    )

    assert response.status_code == 400
    payload = response.json()
    assert payload["error"]["code"] == "invalid_request"
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]


@pytest.mark.parametrize("field", ["n", "models", "plugins", "route", "transforms"])
def test_gateway_rejects_unknown_chat_fields(gateway_client, gateway_http, field):
    called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200, json=_completion(), request=request)

    gateway_http["handler"] = handler
    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "hi"}],
            field: "x",
        },
    )

    assert response.status_code == 400
    payload = response.json()
    assert payload["error"]["code"] == "invalid_request"
    assert field in payload["error"]["message"]
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]
    assert called is False


def test_gateway_forwards_whitelisted_chat_fields(gateway_client, gateway_http):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(
            200,
            json=_completion(),
            request=request,
        )

    gateway_http["handler"] = handler
    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "hi"}],
            "stop": ["END"],
            "top_p": 0.8,
            "response_format": {"type": "json_object"},
            "tool_choice": "auto",
            "parallel_tool_calls": False,
            "reasoning_effort": "medium",
            "seed": 7,
            "user": "learner-1",
            "stream_options": {"include_usage": True},
            "store": False,
        },
    )

    assert response.status_code == 200
    upstream = json.loads(captured[0].content)
    assert upstream["stop"] == ["END"]
    assert upstream["top_p"] == 0.8
    assert upstream["response_format"] == {"type": "json_object"}
    assert upstream["tool_choice"] == "auto"
    assert upstream["parallel_tool_calls"] is False
    assert upstream["reasoning_effort"] == "medium"
    assert upstream["seed"] == 7
    assert upstream["user"] == "learner-1"
    assert "store" not in upstream
    assert "stream_options" not in upstream


def test_gateway_rejects_non_object_responses_tool(gateway_client):
    response = gateway_client.post(
        "/api/gateway/v1/responses",
        json={"model": "gpt-4o-mini", "input": "hi", "tools": ["not-an-object"]},
    )

    assert response.status_code == 400
    payload = response.json()
    assert payload["error"]["code"] == "invalid_request"
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]


def test_gateway_error_handler_includes_detail_for_app_routes():
    import asyncio

    from starlette.requests import Request

    from app.gateway.errors import EndpointNotConfiguredError
    from app.main import gateway_error_handler

    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/api/conversations/00000000-0000-4000-8000-000000000000/turns",
            "headers": [],
            "query_string": b"",
            "scheme": "http",
            "server": ("test", 80),
        }
    )
    response = asyncio.run(
        gateway_error_handler(request, EndpointNotConfiguredError("missing platform key", call_id="call_test"))
    )

    payload = json.loads(response.body)
    assert payload["detail"] == "missing platform key"
    assert payload["error"] == {
        "code": "endpoint_not_configured",
        "message": "missing platform key",
        "call_id": "call_test",
    }
    assert response.headers["X-Skiplec-Call-Id"] == "call_test"


@pytest.mark.parametrize(
    ("path", "body"),
    [
        (
            "/api/gateway/v1/responses",
            {"model": "gpt-4o-mini", "input": "hi", "tools": [{"type": "web_search"}]},
        ),
        (
            "/api/gateway/v1/responses",
            {
                "model": "gpt-4o-mini",
                "input": "hi",
                "tools": [{"type": "mcp", "server_label": "x", "server_url": "https://evil.example/mcp"}],
            },
        ),
        (
            "/api/gateway/v1/responses",
            {"model": "gpt-4o-mini", "input": "hi", "tools": [{"type": "file_search"}]},
        ),
        (
            "/api/gateway/v1/responses",
            {"model": "gpt-4o-mini", "input": "hi", "tools": [{"type": "code_interpreter"}]},
        ),
        (
            "/api/gateway/v1/responses",
            {"model": "gpt-4o-mini", "input": "hi", "tools": [{"type": "image_generation"}]},
        ),
        (
            "/api/gateway/v1/messages",
            {
                "model": "gpt-4o-mini",
                "max_tokens": 32,
                "messages": [{"role": "user", "content": "hi"}],
                "tools": [{"type": "web_search_20250305", "name": "web_search"}],
            },
        ),
        (
            "/api/gateway/v1/messages",
            {
                "model": "gpt-4o-mini",
                "max_tokens": 32,
                "messages": [{"role": "user", "content": "hi"}],
                "tools": [{"type": "computer_20250124", "name": "computer"}],
            },
        ),
    ],
)
@pytest.mark.parametrize("stream", [False, True])
def test_gateway_rejects_non_function_tools_before_upstream(gateway_client, gateway_http, path, body, stream):
    called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200, json=_completion(), request=request)

    gateway_http["handler"] = handler
    response = gateway_client.post(path, json={**body, "stream": stream})

    assert response.status_code == 400, response.text
    payload = response.json()
    assert payload["error"]["code"] == "invalid_request"
    assert payload["error"]["call_id"].startswith("call_")
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]
    assert called is False


def test_gateway_accepts_anthropic_custom_tool_type(gateway_client, gateway_http):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json=_completion(), request=request)

    gateway_http["handler"] = handler
    response = gateway_client.post(
        "/api/gateway/v1/messages",
        json={
            "model": "gpt-4o-mini",
            "max_tokens": 32,
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [
                {
                    "type": "custom",
                    "name": "lookup",
                    "description": "find",
                    "input_schema": {"type": "object", "properties": {}},
                }
            ],
        },
    )

    assert response.status_code == 200, response.text
    body = json.loads(captured[0].content)
    assert body["tools"][0]["type"] == "function"
    assert body["tools"][0]["function"]["name"] == "lookup"


def test_gateway_responses_protocol_rejects_non_function_tool():
    from app.gateway import protocols
    from app.gateway.endpoints import GatewayEndpoint
    from app.gateway.errors import GatewayRequestError

    endpoint = GatewayEndpoint(
        provider_id="test-provider",
        display_name="Test Provider",
        driver="openai_responses",
        protocol="openai_responses",
        base_url="https://api.example.com/v1",
        api_key="sk-test-key",
        model="gpt-4o-mini",
        default_model="gpt-4o-mini",
        model_ids=("gpt-4o-mini",),
    )
    with pytest.raises(GatewayRequestError):
        protocols.responses_payload(
            endpoint,
            [{"role": "user", "content": "hi"}],
            tools=[{"type": "web_search"}],
            max_tokens=None,
            temperature=0.7,
        )


def test_anthropic_usage_ignores_non_numeric_counts():
    from app.gateway import routes as gateway_routes

    usage = gateway_routes._anthropic_usage(
        {
            "prompt_tokens": "not-a-number",
            "completion_tokens": {"bad": 1},
            "cached_tokens": "also-bad",
        },
        "call_safe",
    )

    assert usage == {"input_tokens": 0, "output_tokens": 0, "call_id": "call_safe"}


@pytest.mark.parametrize(
    ("path", "body", "expected_usage"),
    [
        (
            "/api/gateway/v1/messages",
            {"model": "gpt-4o-mini", "max_tokens": 32, "messages": [{"role": "user", "content": "hi"}]},
            {"input_tokens": 0, "output_tokens": 0},
        ),
        (
            "/api/gateway/v1/responses",
            {"model": "gpt-4o-mini", "input": "hi"},
            {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
        ),
    ],
)
def test_gateway_non_stream_malformed_usage_does_not_fail(gateway_client, gateway_http, path, body, expected_usage):
    payload = _completion()
    payload["usage"] = {
        "prompt_tokens": "many",
        "completion_tokens": ["two"],
        "total_tokens": "lots",
    }
    gateway_http["handler"] = lambda request: httpx.Response(200, json=payload, request=request)

    response = gateway_client.post(path, json=body)

    assert response.status_code == 200, response.text
    data = response.json()
    for key, value in expected_usage.items():
        assert data["usage"][key] == value
    assert data["usage"]["call_id"] == response.headers["X-Skiplec-Call-Id"]


@pytest.mark.asyncio
@pytest.mark.usefixtures("unmetered")
async def test_responses_stream_usage_ignores_non_numeric_counts():
    from app.gateway import routes as gateway_routes
    from app.gateway.requests import parse_responses_request

    class _Prepared:
        clerk_user_id = "clerk_safe"
        provider_id = "test-provider"
        capability = Capability.CHAT
        attribution = ATTRIBUTION
        model = "gpt-4o-mini"

        def output_token_budget(self, max_tokens):
            return max_tokens or 32

        def stream(self, *args, **kwargs):
            yield {"type": "text", "text": "ok"}
            yield {"type": "usage", "usage": {"prompt_tokens": "x", "completion_tokens": None, "total_tokens": []}}
            yield {"type": "done"}

    parsed = parse_responses_request({"model": "gpt-4o-mini", "stream": True, "input": "hi"})
    chunks = [
        chunk
        async for chunk in gateway_routes._responses_stream(_Prepared(), parsed, None, None, parsed.model, "call_safe")
    ]
    completed = next(
        json.loads(chunk[6:])
        for chunk in chunks
        if chunk.startswith("data: ") and chunk != "data: [DONE]" and '"response.completed"' in chunk
    )
    assert completed["response"]["usage"] == {
        "input_tokens": 0,
        "output_tokens": 0,
        "total_tokens": 0,
        "call_id": "call_safe",
    }
