"""Gateway core: authorization, capabilities, call_id, protocol dispatch and upstream failures."""

from __future__ import annotations

import io
import json
import zipfile
from datetime import UTC, datetime
from types import SimpleNamespace

import httpx
import pytest

from app.core.config import settings
from app.gateway import core, endpoints, protocols
from app.gateway.capabilities import Capability
from app.gateway.endpoints import endpoint_from_config, resolve_chat_endpoint
from app.gateway.errors import (
    CapabilityMismatchError,
    EndpointNotConfiguredError,
    GatewayAuthError,
    GatewayError,
    GatewayRequestError,
    GatewayStreamInterruptedError,
    SttNotReadyError,
    UpstreamError,
    UpstreamTimeoutError,
)
from app.gateway.mineru_batch import MinerURequestError
from app.llm.endpoint_config_service import EndpointNotFoundError, EndpointRuntimeConfig
from tests.gateway.conftest import ATTRIBUTION, make_endpoint, make_prepared

pytestmark = pytest.mark.usefixtures("unmetered")


class _CaptureLogger:
    def __init__(self) -> None:
        self.records: list[dict] = []

    def info(self, message: str, *args, **kwargs) -> None:
        self.records.append({"level": "info", "extra": kwargs.get("extra") or {}})

    def error(self, message: str, *args, **kwargs) -> None:
        self.records.append({"level": "error", "extra": kwargs.get("extra") or {}})

    def warning(self, message: str, *args, **kwargs) -> None:
        self.records.append({"level": "warning", "extra": kwargs.get("extra") or {}})


def _config(**overrides) -> EndpointRuntimeConfig:
    values = {
        "endpoint_id": "test-provider",
        "display_name": "Test Provider",
        "driver": "openai_chat",
        "base_url": "https://api.example.com/v1",
        "models_url": "",
        "api_key": "sk-test-key",
        "default_model": "gpt-4o-mini",
        "model_ids": ["gpt-4o-mini"],
        "is_active": True,
    }
    values.update(overrides)
    return EndpointRuntimeConfig(**values)


def _sse(*chunks: dict | str) -> bytes:
    return "".join(
        f"data: {chunk}\n\n" if isinstance(chunk, str) else f"data: {json.dumps(chunk)}\n\n" for chunk in chunks
    ).encode()


@pytest.fixture(autouse=True)
def allow_test_base_urls(monkeypatch):
    monkeypatch.setattr(endpoints, "validate_provider_base_url", lambda base_url: base_url)


def test_resolve_chat_endpoint_requires_an_identity():
    with pytest.raises(GatewayAuthError) as exc_info:
        resolve_chat_endpoint("  ", "test-provider", "gpt-4o-mini")

    assert exc_info.value.status_code == 401


def test_resolve_chat_endpoint_rejects_a_missing_api_key(monkeypatch):
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _config(api_key=""))

    with pytest.raises(EndpointNotConfiguredError) as exc_info:
        resolve_chat_endpoint("clerk_test", "test-provider", "gpt-4o-mini")

    assert exc_info.value.status_code == 503
    assert exc_info.value.message == "Test Provider is not configured. Add its API key in Settings → Models."


def test_resolve_chat_endpoint_rejects_an_unmatched_capability(monkeypatch):
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _config())

    with pytest.raises(CapabilityMismatchError) as exc_info:
        resolve_chat_endpoint("clerk_test", "test-provider", "gpt-4o-mini", Capability.STT)

    assert exc_info.value.status_code == 400
    assert "stt" in exc_info.value.message


def test_resolve_chat_endpoint_rejects_an_unknown_driver(monkeypatch):
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _config(driver="mystery"))

    with pytest.raises(GatewayRequestError, match="Unsupported endpoint driver: mystery"):
        resolve_chat_endpoint("clerk_test", "test-provider", "gpt-4o-mini")


def test_endpoint_from_config_requires_a_model():
    with pytest.raises(GatewayRequestError, match="Model is required"):
        endpoint_from_config("clerk_test", _config(default_model=""), None)


@pytest.mark.parametrize(
    ("host", "attributed"),
    [
        ("openrouter.ai", True),
        ("API.OpenRouter.ai:443", True),
        ("other.example", False),
        ("notopenrouter.ai", False),
        ("openrouter.ai.example", False),
    ],
)
@pytest.mark.parametrize("explicit", [False, True])
def test_chat_headers_and_effort_follow_destination(gateway_http, monkeypatch, host, attributed, explicit):
    monkeypatch.setattr(settings, "OPENROUTER_APP_URL", "https://app.example")
    monkeypatch.setattr(settings, "OPENROUTER_APP_TITLE", "Study")
    monkeypatch.setattr(settings, "CLAUDE_REASONING_EFFORT", "medium")
    config = _config(endpoint_id="custom" if attributed else "openrouter", base_url=f"https://{host}/v1")
    prepared = make_prepared(endpoint_from_config("clerk_test", config, "claude-opus-5-5"))
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

    gateway_http["handler"] = handler
    prepared.complete([{"role": "user", "content": "hi"}], extra={"reasoning_effort": "high"} if explicit else None)
    (request,) = requests
    assert request.headers["Authorization"] == "Bearer sk-test-key"
    payload = json.loads(request.content)
    if attributed:
        assert request.headers["HTTP-Referer"] == "https://app.example"
        assert request.headers["X-Title"] == "Study"
    else:
        assert "HTTP-Referer" not in request.headers
        assert "X-Title" not in request.headers
    default_effort = None if attributed else "medium"
    assert payload.get("reasoning_effort") == ("high" if explicit else default_effort)


def test_self_hosted_stt_requires_saved_settings(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setattr(endpoints, "read_settings", lambda _uid: None)
    with pytest.raises(SttNotReadyError) as exc_info:
        endpoints.resolve_stt_endpoint("clerk_test")
    assert exc_info.value.reason == "not_configured"
    assert exc_info.value.message == endpoints.STT_NOT_READY_MESSAGE


def test_self_hosted_stt_public_address_needs_a_key(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "local")
    config = _config(endpoint_id="whisper", display_name="My Whisper", api_key="", default_model="whisper")
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: config)
    with pytest.raises(SttNotReadyError) as exc_info:
        endpoints.resolve_stt_endpoint("clerk_test", endpoint_id="whisper")
    assert exc_info.value.reason == "key_missing"
    assert exc_info.value.message == "My Whisper is not configured. Add its API key in Settings → Models."


def test_self_hosted_stt_private_address_works_without_a_key(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "local")
    config = _config(
        endpoint_id="whisper",
        display_name="Local Whisper",
        base_url="http://127.0.0.1:8000/v1",
        api_key="",
        default_model="whisper",
    )
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: config)
    endpoint = endpoints.resolve_stt_endpoint("clerk_test", endpoint_id="whisper")
    assert (endpoint.provider_id, endpoint.driver, endpoint.protocol) == ("whisper", "openai_audio", "openai_audio")
    assert endpoint.extra == {}
    assert endpoint.api_key == ""


def test_self_hosted_stt_maps_missing_and_disabled_endpoint_reasons(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "local")
    for code in ("endpoint_missing", "endpoint_disabled"):
        def fail(*args, code=code):
            raise EndpointNotFoundError("Endpoint 'gone' is unavailable. Choose another endpoint.", code=code)

        monkeypatch.setattr(endpoints, "get_endpoint_config", fail)
        with pytest.raises(SttNotReadyError) as exc_info:
            endpoints.resolve_stt_endpoint("clerk_test", endpoint_id="gone")
        assert exc_info.value.reason == code
        assert str(exc_info.value) == "Endpoint 'gone' is unavailable. Choose another endpoint."


def test_image_message_requires_vision_capability():
    prepared = make_prepared(make_endpoint(), Capability.CHAT)
    messages = [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}]}]

    with pytest.raises(CapabilityMismatchError, match="requires capability 'vision'"):
        prepared.complete(messages)


def test_text_only_model_rejects_vision_endpoint():
    with pytest.raises(CapabilityMismatchError):
        endpoints.endpoint_from_config(
            "clerk_test",
            _config(model_ids=["gpt-3.5-turbo"]),
            "gpt-3.5-turbo",
            Capability.VISION,
        )


def test_unknown_model_uses_default_vision_capability(monkeypatch):
    monkeypatch.setattr(
        endpoints,
        "get_endpoint_config",
        lambda *args: _config(default_model="mystery-model", model_ids=["mystery-model"]),
    )

    endpoint = endpoints.resolve_chat_endpoint("clerk_test", "test-provider", "mystery-model", Capability.VISION)

    assert endpoint.model == "mystery-model"


def test_openai_chat_complete_passes_tools_and_propagates_call_id(gateway_http, monkeypatch):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"role": "assistant", "content": "hi"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6},
            },
            request=request,
        )

    gateway_http["handler"] = handler
    recorder = _CaptureLogger()
    monkeypatch.setattr(core, "logger", recorder)
    prepared = make_prepared(endpoint_from_config("clerk_test", _config(driver="openai_chat"), None))
    tools = [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object"}}}]

    payload = prepared.complete(
        [{"role": "user", "content": "hello"}],
        tools=tools,
        max_tokens=12,
        extra={"response_format": {"type": "json_object"}},
    )

    call_id = payload["call_id"]
    assert call_id.startswith("call_")
    assert payload["usage"]["call_id"] == call_id
    request = captured[0]
    assert str(request.url) == "https://api.example.com/v1/chat/completions"
    assert request.headers["authorization"] == "Bearer sk-test-key"
    body = json.loads(request.content)
    assert body["tools"] == tools
    assert body["max_tokens"] == 12
    assert body["response_format"] == {"type": "json_object"}
    log_ids = {record["extra"].get("fields", {}).get("call_id") for record in recorder.records}
    assert call_id in log_ids
    assert any(record["extra"].get("event_outcome") == "success" for record in recorder.records)


def test_openai_responses_protocol_maps_request_and_response(gateway_http):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(
            200,
            json={
                "id": "resp_upstream",
                "output": [
                    {"type": "message", "content": [{"type": "output_text", "text": "hello"}]},
                    {
                        "type": "function_call",
                        "call_id": "tool_call_1",
                        "name": "lookup",
                        "arguments": '{"q":"x"}',
                    },
                ],
                "usage": {"input_tokens": 5, "output_tokens": 7, "total_tokens": 12},
            },
            request=request,
        )

    gateway_http["handler"] = handler
    prepared = make_prepared(endpoint_from_config("clerk_test", _config(driver="openai_responses"), None))
    tools = [{"type": "function", "function": {"name": "lookup", "description": "find", "parameters": {}}}]

    payload = prepared.complete(
        [
            {"role": "system", "content": "be concise"},
            {"role": "user", "content": "hello"},
        ],
        tools=tools,
        max_tokens=20,
    )

    request = captured[0]
    assert str(request.url) == "https://api.example.com/v1/responses"
    body = json.loads(request.content)
    assert body["instructions"] == "be concise"
    assert body["input"] == [{"role": "user", "content": [{"type": "input_text", "text": "hello"}]}]
    assert body["tools"] == [{"type": "function", "name": "lookup", "description": "find", "parameters": {}}]
    assert payload["choices"][0]["message"]["content"] == "hello"
    assert payload["choices"][0]["message"]["tool_calls"][0]["function"]["name"] == "lookup"
    assert payload["usage"] == {"prompt_tokens": 5, "completion_tokens": 7, "total_tokens": 12, "call_id": payload["call_id"]}


def test_openai_responses_protocol_maps_reasoning_effort(gateway_http):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json={"output_text": "hi"}, request=request)

    gateway_http["handler"] = handler
    prepared = make_prepared(make_endpoint(driver="openai_responses", protocol="openai_responses"))

    prepared.complete([{"role": "user", "content": "hello"}], extra={"reasoning_effort": "high"})

    body = json.loads(captured[0].content)
    assert body["reasoning"] == {"effort": "high"}
    assert "reasoning_effort" not in body


def test_upstream_timeout_maps_to_504_with_call_id(gateway_http, monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow upstream", request=request)

    gateway_http["handler"] = handler
    recorder = _CaptureLogger()
    monkeypatch.setattr(core, "logger", recorder)
    prepared = make_prepared(make_endpoint(), Capability.CHAT)

    with pytest.raises(UpstreamTimeoutError) as exc_info:
        prepared.complete([{"role": "user", "content": "hello"}])

    assert exc_info.value.status_code == 504
    assert exc_info.value.call_id and exc_info.value.call_id.startswith("call_")
    failure = next(record for record in recorder.records if record["extra"].get("event_outcome") == "failure")
    assert failure["extra"]["fields"]["call_id"] == exc_info.value.call_id


def test_upstream_5xx_maps_to_upstream_error_with_retry_after(gateway_http, monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            503,
            json={"error": {"message": "provider overloaded sk-secret-key-123456"}},
            headers={"Retry-After": "3"},
            request=request,
        )

    gateway_http["handler"] = handler
    recorder = _CaptureLogger()
    monkeypatch.setattr(protocols, "logger", recorder)
    prepared = make_prepared(make_endpoint(), Capability.CHAT)

    with pytest.raises(UpstreamError) as exc_info:
        prepared.complete([{"role": "user", "content": "hello"}])

    assert exc_info.value.status_code == 502
    assert exc_info.value.upstream_status == 503
    assert exc_info.value.retry_after == 3.0
    assert exc_info.value.message == "Upstream returned HTTP 503"
    assert "sk-secret-key" not in exc_info.value.message
    assert exc_info.value.call_id
    detail = next(
        record["extra"]["fields"]["detail"]
        for record in recorder.records
        if record["extra"].get("fields", {}).get("detail")
    )
    assert "provider overloaded sk-secret-key-123456" in detail
    assert any(
        record["extra"]["fields"].get("call_id") == exc_info.value.call_id
        for record in recorder.records
    )


def test_responses_stream_error_event_hides_upstream_detail(gateway_http, monkeypatch):
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_sse(
            {"type": "response.failed", "response": {"error": {"message": "upstream detail sk-secret-key-123456"}}},
            "[DONE]",
        ),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )
    recorder = _CaptureLogger()
    monkeypatch.setattr(protocols, "logger", recorder)
    prepared = make_prepared(make_endpoint(driver="openai_responses", protocol="openai_responses"), Capability.CHAT)

    with pytest.raises(UpstreamError) as exc_info:
        list(prepared.stream([{"role": "user", "content": "hi"}]))

    assert exc_info.value.message == "Upstream stream error"
    assert "sk-secret-key" not in exc_info.value.message
    assert any(
        record["extra"].get("fields", {}).get("detail") == "upstream detail sk-secret-key-123456"
        for record in recorder.records
    )


def test_image_rejection_error_keeps_upstream_detail_in_logs(gateway_http, monkeypatch):
    gateway_http["handler"] = lambda request: httpx.Response(
        400,
        json={"error": {"message": "This model does not support image input. sk-secret-key-123456"}},
        request=request,
    )
    recorder = _CaptureLogger()
    monkeypatch.setattr(protocols, "logger", recorder)
    prepared = make_prepared(make_endpoint(), Capability.CHAT)

    with pytest.raises(UpstreamError) as exc_info:
        prepared.complete([{"role": "user", "content": "hello"}])

    assert exc_info.value.message == "Upstream returned HTTP 400"
    assert exc_info.value.upstream_error_kind == "image_not_supported"
    assert "sk-secret-key" not in json.dumps(exc_info.value.to_payload())
    assert any(
        "sk-secret-key-123456" in record["extra"]["fields"].get("detail", "")
        for record in recorder.records
    )


def test_openai_chat_stream_success_emits_normalized_events_with_call_id(gateway_http):
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_sse(
            {"choices": [{"delta": {"content": "Hel"}}]},
            {"choices": [{"delta": {"content": "lo"}, "finish_reason": "stop"}]},
            {"choices": [], "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5}},
            "[DONE]",
        ),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )
    prepared = make_prepared(make_endpoint(), Capability.CHAT)

    events = list(prepared.stream([{"role": "user", "content": "hi"}]))

    assert [event["text"] for event in events if event["type"] == "text"] == ["Hel", "lo"]
    assert any(event["type"] == "finish" for event in events)
    usage = next(event for event in events if event["type"] == "usage")
    call_id = usage["usage"]["call_id"]
    assert call_id.startswith("call_")
    assert next(event for event in events if event["type"] == "done")["call_id"] == call_id


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(("requested", "expected"), [(1000, 512), (128, 128), (None, 512)])
def test_endpoint_output_limit_caps_chat_calls(gateway_http, stream, requested, expected):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        if stream:
            return httpx.Response(
                200,
                content=_sse(
                    {"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]},
                    {"choices": [], "usage": {"prompt_tokens": 1, "completion_tokens": 1}},
                    "[DONE]",
                ),
                headers={"Content-Type": "text/event-stream"},
                request=request,
            )
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            },
            request=request,
        )

    gateway_http["handler"] = handler
    prepared = make_prepared(endpoint_from_config("clerk_test", _config(max_output_tokens=512), None))
    messages = [{"role": "user", "content": "hi"}]

    if stream:
        list(prepared.stream(messages, max_tokens=requested))
    else:
        prepared.complete(messages, max_tokens=requested)

    assert json.loads(captured[0].content)["max_tokens"] == expected


def test_responses_stream_success_emits_normalized_events(gateway_http):
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_sse(
            {"type": "response.output_text.delta", "delta": "Hi"},
            {
                "type": "response.completed",
                "response": {"usage": {"input_tokens": 1, "output_tokens": 2, "total_tokens": 3}},
            },
            "[DONE]",
        ),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )
    prepared = make_prepared(make_endpoint(driver="openai_responses", protocol="openai_responses"), Capability.CHAT)

    events = list(prepared.stream([{"role": "user", "content": "hi"}]))

    assert [event["text"] for event in events if event["type"] == "text"] == ["Hi"]
    assert any(event["type"] == "finish" for event in events)
    usage = next(event for event in events if event["type"] == "usage")
    assert usage["usage"]["total_tokens"] == 3
    assert usage["usage"]["call_id"].startswith("call_")
    assert events[-1] == {"type": "done", "call_id": usage["usage"]["call_id"], "amount": events[-1]["amount"]}
    assert events[-1]["amount"] > 0


@pytest.mark.parametrize(
    "endpoint",
    [
        make_endpoint(),
        make_endpoint(driver="openai_responses", protocol="openai_responses"),
    ],
    ids=["openai_chat", "openai_responses"],
)
def test_stream_deadline_ends_keepalive_only_upstream(monkeypatch, endpoint):
    clock = {"now": 0.0}

    class _KeepAliveResponse:
        status_code = 200

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def iter_lines(self):
            for _ in range(10):
                clock["now"] += 1.0
                yield ""
                clock["now"] += 1.0
                yield ": keep-alive"

    class _KeepAliveClient:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def stream(self, *_args, **_kwargs):
            return _KeepAliveResponse()

    monkeypatch.setattr(protocols, "_monotonic", lambda: clock["now"])
    monkeypatch.setattr(
        protocols,
        "new_client",
        lambda timeout=protocols.REQUEST_TIMEOUT_SECONDS: _KeepAliveClient(),
    )
    prepared = make_prepared(endpoint, Capability.CHAT)
    events: list[dict] = []

    with pytest.raises(UpstreamTimeoutError, match="duration limit") as exc_info:
        for event in prepared.stream([{"role": "user", "content": "hi"}], deadline=2.5):
            events.append(event)

    assert events == []
    assert exc_info.value.call_id and exc_info.value.call_id.startswith("call_")


@pytest.mark.parametrize(
    "endpoint",
    [
        make_endpoint(),
        make_endpoint(driver="openai_responses", protocol="openai_responses"),
    ],
    ids=["openai_chat", "openai_responses"],
)
def test_stream_client_timeout_is_capped_by_remaining_deadline(monkeypatch, endpoint):
    captured: list[float] = []
    if endpoint.protocol == "openai_chat":
        lines = [
            f"data: {json.dumps({'choices': [{'delta': {'content': 'ok'}, 'finish_reason': 'stop'}]})}",
            "data: [DONE]",
        ]
    else:
        lines = [
            f"data: {json.dumps({'type': 'response.output_text.delta', 'delta': 'ok'})}",
            f"data: {json.dumps({'type': 'response.completed', 'response': {'usage': {'input_tokens': 1, 'output_tokens': 1}}})}",
        ]

    class _Response:
        status_code = 200

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def iter_lines(self):
            yield from lines

    class _Client:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def stream(self, *_args, **_kwargs):
            return _Response()

    def fake_new_client(timeout=protocols.REQUEST_TIMEOUT_SECONDS):
        captured.append(timeout)
        return _Client()

    monkeypatch.setattr(protocols, "new_client", fake_new_client)
    monkeypatch.setattr(protocols, "_monotonic", lambda: 100.0)
    if endpoint.protocol == "openai_chat":
        events = list(
            protocols.stream_openai_chat(
                endpoint,
                [{"role": "user", "content": "hi"}],
                call_id="call_deadline_timeout",
                deadline=105.0,
            )
        )
    else:
        events = list(
            protocols.stream_openai_responses(
                endpoint,
                [{"role": "user", "content": "hi"}],
                call_id="call_deadline_timeout",
                deadline=105.0,
            )
        )

    assert captured == [5.0]
    assert any(event["type"] == "done" for event in events)


def test_stream_network_read_timeout_is_capped_by_remaining_deadline(monkeypatch):
    clock = {"now": 830.0}
    captured: list[float | None] = []

    class _NetworkStream:
        def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
            captured.append(timeout)
            return b""

    response = httpx.Response(200, extensions={"network_stream": _NetworkStream()})
    monkeypatch.setattr(protocols, "_monotonic", lambda: clock["now"])
    protocols._bound_stream_reads(response, 840.0, "call_network_read_timeout")

    response.extensions["network_stream"].read(1024, timeout=300.0)
    assert captured == [10.0]

    clock["now"] = 840.0
    with pytest.raises(httpx.ReadTimeout, match="duration limit"):
        response.extensions["network_stream"].read(1024, timeout=300.0)


def test_bound_stream_reads_warns_when_network_stream_is_missing(monkeypatch):
    recorder = _CaptureLogger()
    monkeypatch.setattr(protocols, "logger", recorder)

    protocols._bound_stream_reads(httpx.Response(200), 840.0, "call_missing_network_stream")
    protocols._bound_stream_reads(httpx.Response(200), None, "call_without_deadline")

    warnings = [record for record in recorder.records if record["level"] == "warning"]
    assert len(warnings) == 1
    assert warnings[0]["extra"] == {
        "event_domain": "llm",
        "event_action": "upstream_stream_deadline",
        "event_outcome": "degraded",
        "fields": {"call_id": "call_missing_network_stream"},
    }


@pytest.mark.parametrize(
    ("protocol_name", "lines"),
    [
        (
            "stream_openai_chat",
            [
                f"data: {json.dumps({'choices': [{'delta': {'content': 'ok'}}]})}",
                "data: [DONE]",
            ],
        ),
        (
            "stream_openai_responses",
            [
                f"data: {json.dumps({'type': 'response.output_text.delta', 'delta': 'ok'})}",
                f"data: {json.dumps({'type': 'response.completed', 'response': {'usage': {'input_tokens': 1, 'output_tokens': 1}}})}",
            ],
        ),
    ],
    ids=["openai_chat", "openai_responses"],
)
def test_stream_protocol_unbinds_abort_after_response_closes(monkeypatch, protocol_name, lines):
    shutdowns: list[int] = []

    class _Socket:
        def shutdown(self, how: int) -> None:
            shutdowns.append(how)

    class _NetworkStream:
        def get_extra_info(self, name: str):
            return _Socket() if name == "socket" else None

    class _Response:
        status_code = 200
        extensions = {"network_stream": _NetworkStream()}

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def iter_lines(self):
            yield from lines

    class _Client:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def stream(self, *_args, **_kwargs):
            return _Response()

    monkeypatch.setattr(protocols, "new_client", lambda timeout=protocols.REQUEST_TIMEOUT_SECONDS: _Client())
    protocol = protocol_name.removeprefix("stream_")
    endpoint = make_endpoint(protocol=protocol, driver=protocol)
    abort = protocols.StreamAbort("call_unbind_after_stream")
    events = getattr(protocols, protocol_name)(
        endpoint,
        [{"role": "user", "content": "hi"}],
        call_id="call_unbind_after_stream",
        abort=abort,
    )

    collected = list(events)
    assert any(event["type"] == "done" for event in collected)

    abort.abort()
    assert shutdowns == []


def test_stream_without_terminal_event_raises_interrupted(gateway_http):
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_sse({"choices": [{"delta": {"content": "partial"}}]}),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )
    prepared = make_prepared(make_endpoint(), Capability.CHAT)

    with pytest.raises(GatewayStreamInterruptedError) as exc_info:
        list(prepared.stream([{"role": "user", "content": "hi"}]))

    assert exc_info.value.status_code == 502
    assert exc_info.value.call_id and exc_info.value.call_id.startswith("call_")


def test_responses_inconsistent_tool_arguments_raise_stream_error(gateway_http):
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_sse(
            {
                "type": "response.output_item.added",
                "item": {"type": "function_call", "id": "fc_1", "call_id": "call_tool", "name": "lookup"},
            },
            {"type": "response.function_call_arguments.delta", "item_id": "fc_1", "delta": '{"q":'},
            {
                "type": "response.output_item.done",
                "item": {"type": "function_call", "id": "fc_1", "call_id": "call_tool", "arguments": '{"other":1}'},
            },
            {"type": "response.completed", "response": {}},
            "[DONE]",
        ),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )
    prepared = make_prepared(make_endpoint(driver="openai_responses", protocol="openai_responses"), Capability.CHAT)

    with pytest.raises(protocols.UpstreamStreamError, match="inconsistent tool arguments"):
        list(prepared.stream([{"role": "user", "content": "hi"}]))


def test_transcribe_audio_goes_through_the_gateway(gateway_http, monkeypatch, tmp_path):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json={"text": "hello audio"}, request=request)

    gateway_http["handler"] = handler
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _config())
    monkeypatch.setattr(endpoints.settings, "MISTRAL_API_KEY", "mistral-key")
    monkeypatch.setattr(endpoints.settings, "MISTRAL_BASE_URL", "https://audio.example.com/v1")
    audio = tmp_path / "sample.wav"
    audio.write_bytes(b"RIFFfake")

    result = core.transcribe_audio("clerk_test", str(audio), language="en", attribution=ATTRIBUTION)

    assert result["text"] == "hello audio"
    assert result["call_id"].startswith("call_")
    assert result["usage"]["call_id"] == result["call_id"]
    request = captured[0]
    assert str(request.url) == "https://audio.example.com/v1/audio/transcriptions"
    assert request.headers["x-api-key"] == "mistral-key"
    assert b"sample.wav" in request.content


def test_audio_transcribe_sends_only_given_fields_and_omits_empty_auth(gateway_http, tmp_path):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json={"text": "hi"}, request=request)

    gateway_http["handler"] = handler
    audio = tmp_path / "sample.wav"
    audio.write_bytes(b"RIFFfake")
    endpoint = make_endpoint(
        provider_id="local",
        driver="openai_audio",
        protocol="openai_audio",
        base_url="http://127.0.0.1:8000/v1",
        api_key="",
        model="whisper",
    )

    protocols.audio_transcribe(endpoint, str(audio), call_id="call_plain")
    request = captured[0]
    assert "authorization" not in request.headers
    assert b'name="response_format"' not in request.content
    assert b'name="language"' not in request.content
    assert b'name="timestamp_granularities"' not in request.content

    protocols.audio_transcribe(
        endpoint,
        str(audio),
        call_id="call_full",
        response_format="json",
        language="en",
        timestamp_granularities="segment",
    )
    request = captured[1]
    assert b'name="response_format"' in request.content and b"json" in request.content
    assert b'name="language"' in request.content
    assert b'name="timestamp_granularities"' in request.content and b"segment" in request.content


def test_stt_missing_key_and_identity_are_explicit(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _config())
    monkeypatch.setattr(endpoints.settings, "MISTRAL_API_KEY", "")

    with pytest.raises(EndpointNotConfiguredError, match="MISTRAL_API_KEY"):
        endpoints.resolve_stt_endpoint("clerk_test")

    monkeypatch.setattr(endpoints.settings, "MISTRAL_API_KEY", "mistral-key")
    with pytest.raises(GatewayAuthError):
        endpoints.resolve_stt_endpoint("  ")


def test_unauthorized_account_is_rejected_for_stt(monkeypatch):
    def deny(*args):
        raise EndpointNotFoundError("no provider for account")

    monkeypatch.setattr(endpoints, "get_endpoint_config", deny)

    with pytest.raises(GatewayAuthError):
        endpoints.resolve_stt_endpoint("clerk_test")


def test_stt_authorization_failure_is_not_reported_as_unauthorized(monkeypatch):
    def fail(*args):
        raise RuntimeError("configuration store unavailable")

    monkeypatch.setattr(endpoints, "get_endpoint_config", fail)

    with pytest.raises(GatewayError) as exc_info:
        endpoints.resolve_stt_endpoint("clerk_test")

    assert exc_info.value.status_code == 502


def test_preparation_rejection_carries_call_id(monkeypatch):
    with pytest.raises(GatewayAuthError) as exc_info:
        core.prepare_chat("  ", "test-provider", "gpt-4o-mini", attribution=ATTRIBUTION)

    assert exc_info.value.call_id and exc_info.value.call_id.startswith("call_")


@pytest.mark.parametrize("backend", ["sqlalchemy", "data_api"])
def test_resolve_chat_endpoint_reads_provider_config_from_each_backend(backend, monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", backend)
    if backend == "data_api":
        record = SimpleNamespace(
            driver="openai_chat",
            base_url="https://platform.example/v1",
            models_url="",
            api_key="data-api-key",
            default_model="gpt-4o-mini",
            model_ids=["gpt-4o-mini"],
        )
        monkeypatch.setattr("app.persistence.platform_provider_config.read_platform_config", lambda: record)
        monkeypatch.setattr(
            "app.llm.endpoint_config_service._is_admin",
            lambda clerk_user_id: True,
        )
        endpoint = resolve_chat_endpoint("clerk_test", None, "gpt-4o-mini", Capability.CHAT)
    else:
        from sqlmodel import Session

        from app.core.db import engine
        from app.core.db_models import PlatformProviderConfig

        with Session(engine) as session:
            row = PlatformProviderConfig(
                id=1,
                driver="openai_chat",
                base_url="https://platform.example/v1",
                models_url="",
                api_key="sql-key",
                default_model="gpt-4o-mini",
                model_ids=["gpt-4o-mini"],
                updated_at=datetime.now(UTC).replace(tzinfo=None),
            )
            session.add(row)
            session.commit()
        try:
            endpoint = resolve_chat_endpoint("clerk_test", None, "gpt-4o-mini", Capability.VISION)
        finally:
            with Session(engine) as session:
                row = session.get(PlatformProviderConfig, 1)
                if row is not None:
                    session.delete(row)
                    session.commit()

    assert endpoint.provider_id == "builtin"
    assert endpoint.protocol == "openai_chat"
    assert endpoint.model == "gpt-4o-mini"
    assert endpoint.base_url == "https://platform.example/v1"
    assert endpoint.api_key == ("data-api-key" if backend == "data_api" else "sql-key")


def test_model_override_rechecks_capability_and_carries_call_id(monkeypatch):
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _config())
    prepared = make_prepared(make_endpoint(), Capability.VISION)

    with pytest.raises(CapabilityMismatchError) as exc_info:
        prepared.complete([{"role": "user", "content": "hi"}], model="gpt-3.5-turbo")

    assert exc_info.value.call_id and exc_info.value.call_id.startswith("call_")


def test_model_override_revalidates_through_provider_config(monkeypatch):
    from fastapi import HTTPException

    calls: list[tuple[str | None, str | None]] = []

    def fake_config(uid: str, provider_id: str | None, model: str | None):
        calls.append((provider_id, model))
        if model == "forbidden-model":
            raise HTTPException(status_code=403, detail="model not allowed")
        return _config()

    monkeypatch.setattr(endpoints, "get_endpoint_config", fake_config)
    prepared = core.prepare_chat(
        "clerk_test", "test-provider", "gpt-4o-mini", Capability.CHAT, attribution=ATTRIBUTION
    )

    with pytest.raises(GatewayError) as exc_info:
        list(prepared.stream([{"role": "user", "content": "hi"}], model="forbidden-model"))

    assert exc_info.value.status_code == 403
    assert exc_info.value.call_id and exc_info.value.call_id.startswith("call_")
    assert calls[-1] == ("test-provider", "forbidden-model")


def test_redirect_responses_are_upstream_errors(gateway_http, monkeypatch, tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"Location": "https://redirect.example"}, request=request)

    gateway_http["handler"] = handler
    prepared = make_prepared(make_endpoint(), Capability.CHAT)

    with pytest.raises(UpstreamError) as complete_exc:
        prepared.complete([{"role": "user", "content": "hi"}])
    assert complete_exc.value.upstream_status == 302
    assert complete_exc.value.call_id

    with pytest.raises(UpstreamError) as stream_exc:
        list(prepared.stream([{"role": "user", "content": "hi"}]))
    assert stream_exc.value.upstream_status == 302
    assert stream_exc.value.call_id

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _config())
    monkeypatch.setattr(endpoints.settings, "MISTRAL_API_KEY", "mistral-key")
    monkeypatch.setattr(endpoints.settings, "MISTRAL_BASE_URL", "https://audio.example.com/v1")
    audio = tmp_path / "sample.wav"
    audio.write_bytes(b"RIFFfake")
    with pytest.raises(UpstreamError) as audio_exc:
        core.transcribe_audio("clerk_test", str(audio), language="en", attribution=ATTRIBUTION)
    assert audio_exc.value.upstream_status == 302


def _mineru_result_zip(*, pages: int = 2) -> bytes:
    layout = {
        "pdf_info": [
            {"page_idx": index, "page_size": [612, 792], "para_blocks": []}
            for index in range(pages)
        ]
    }
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("layout.json", json.dumps(layout))
        archive.writestr("full.md", "# Paper\n\nBody")
    return buffer.getvalue()


def test_mineru_batch_parse_goes_through_gateway(gateway_http, monkeypatch):
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.method == "POST" and request.url.path.endswith("/file-urls/batch"):
            return httpx.Response(
                200,
                json={
                    "code": 0,
                    "msg": "ok",
                    "data": {"batch_id": "batch-1", "file_urls": ["https://upload.example/put"]},
                },
                request=request,
            )
        if request.method == "PUT":
            assert request.url == "https://upload.example/put"
            assert "content-type" not in request.headers
            return httpx.Response(200, request=request)
        if request.url.path.endswith("/extract-results/batch/batch-1"):
            return httpx.Response(
                200,
                json={
                    "code": 0,
                    "msg": "ok",
                    "data": {
                        "batch_id": "batch-1",
                        "extract_result": [
                            {
                                "file_name": "paper.pdf",
                                "state": "done",
                                "data_id": "doc-1",
                                "full_zip_url": "https://download.example/result.zip",
                            }
                        ],
                    },
                },
                request=request,
            )
        assert request.url == "https://download.example/result.zip"
        return httpx.Response(200, content=_mineru_result_zip(), request=request)

    gateway_http["handler"] = handler
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _config())
    monkeypatch.setattr(endpoints.settings, "MINERU_API_TOKEN", "mineru-token")
    monkeypatch.setattr(endpoints.settings, "MINERU_API_BASE_URL", "https://mineru.example.com/api/v4")
    recorder = _CaptureLogger()
    monkeypatch.setattr(core, "logger", recorder)

    result = core.mineru_batch_parse_pdf(
        "clerk_test", b"%PDF-1.4", "paper.pdf", data_id="doc-1", attribution=ATTRIBUTION
    )

    assert result.pages == 2
    assert result.markdown == "# Paper\n\nBody"
    assert [(request.method, str(request.url)) for request in requests] == [
        ("POST", "https://mineru.example.com/api/v4/file-urls/batch"),
        ("PUT", "https://upload.example/put"),
        ("GET", "https://mineru.example.com/api/v4/extract-results/batch/batch-1"),
        ("GET", "https://download.example/result.zip"),
    ]
    assert requests[0].headers["authorization"] == "Bearer mineru-token"
    assert json.loads(requests[0].content)["files"] == [{"name": "paper.pdf", "data_id": "doc-1"}]
    assert requests[2].headers["authorization"] == "Bearer mineru-token"
    records = [record for record in recorder.records if record["extra"].get("event_action") == "gateway_document_parse"]
    assert [record["extra"].get("event_outcome") for record in records] == ["started", "success"]
    assert records[0]["extra"]["fields"]["call_id"].startswith("call_")
    assert records[0]["extra"]["fields"]["capability"] == "document_parse"


def test_mineru_batch_parse_failure_logs_call_id(gateway_http, monkeypatch):
    gateway_http["handler"] = lambda request: httpx.Response(
        502, json={"code": -1, "msg": "bad gateway"}, request=request
    )
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _config())
    monkeypatch.setattr(endpoints.settings, "MINERU_API_TOKEN", "mineru-token")
    monkeypatch.setattr(endpoints.settings, "MINERU_API_BASE_URL", "https://mineru.example.com/api/v4")
    recorder = _CaptureLogger()
    monkeypatch.setattr(core, "logger", recorder)

    with pytest.raises(MinerURequestError, match="bad gateway"):
        core.mineru_batch_parse_pdf("clerk_test", b"%PDF-1.4", "paper.pdf", attribution=ATTRIBUTION)

    records = [record for record in recorder.records if record["extra"].get("event_action") == "gateway_document_parse"]
    assert [record["extra"].get("event_outcome") for record in records] == ["started", "failure"]
    assert records[0]["extra"]["fields"]["call_id"] == records[1]["extra"]["fields"]["call_id"]


def test_mineru_batch_upload_link_non_json_is_request_error(gateway_http, monkeypatch):
    gateway_http["handler"] = lambda request: httpx.Response(200, content=b"not-json", request=request)
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _config())
    monkeypatch.setattr(endpoints.settings, "MINERU_API_TOKEN", "mineru-token")
    monkeypatch.setattr(endpoints.settings, "MINERU_API_BASE_URL", "https://mineru.example.com/api/v4")

    with pytest.raises(MinerURequestError, match="upload link request returned invalid JSON"):
        core.mineru_batch_parse_pdf("clerk_test", b"%PDF-1.4", "paper.pdf", attribution=ATTRIBUTION)


def test_mineru_batch_endpoint_requires_token_and_uses_local_user_token(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: _config())
    monkeypatch.setattr(endpoints.settings, "MINERU_API_TOKEN", "")
    with pytest.raises(EndpointNotConfiguredError, match="MINERU_API_TOKEN"):
        endpoints.resolve_mineru_batch_endpoint("clerk_test")

    monkeypatch.setattr(endpoints.settings, "MINERU_API_TOKEN", "mineru-token")
    monkeypatch.setattr(endpoints.settings, "MINERU_API_BASE_URL", "https://mineru.example.com/api/v4")
    with pytest.raises(CapabilityMismatchError):
        endpoints.resolve_mineru_batch_endpoint("clerk_test", capability=Capability.CHAT)

    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setattr("app.paper_reader.mineru_settings.read_local_mineru_token", lambda username: "local-token")
    endpoint = endpoints.resolve_mineru_batch_endpoint("clerk_test", username="alice")
    assert endpoint.api_key == "local-token"
    assert endpoint.base_url == "https://mineru.example.com/api/v4"


def test_fetch_models_url_rejects_redirects(monkeypatch):
    class RedirectingClient:
        def __init__(self, *args, **kwargs) -> None:
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args) -> bool:
            return False

        def build_request(self, method, url, headers, extensions):
            return httpx.Request(method, url, headers=headers)

        def send(self, request: httpx.Request) -> httpx.Response:
            return httpx.Response(302, headers={"Location": "https://redirect.example/models"}, request=request)

    monkeypatch.setattr(protocols.httpx, "Client", RedirectingClient)

    with pytest.raises(UpstreamError) as exc_info:
        protocols.fetch_models_url(
            "https://catalog.example.com/models",
            api_key="secret-token",
            resolved_address="93.184.216.34",
        )

    assert exc_info.value.upstream_status == 302
