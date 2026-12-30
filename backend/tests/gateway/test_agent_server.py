"""Loopback HTTP server that binds Node agents to one authorized gateway Endpoint."""

from __future__ import annotations

import json
import socket
from contextlib import contextmanager
from decimal import Decimal
from unittest.mock import Mock
from urllib.parse import urlparse

import httpx
import pytest

from app.billing.token_service import TokenService
from app.gateway import agent_server, billing
from app.gateway.capabilities import Capability
from app.gateway.errors import (
    EndpointNotConfiguredError,
    GatewayAuthError,
    GatewayStreamInterruptedError,
    InsufficientBalanceError,
    UpstreamError,
)
from tests.gateway.conftest import ATTRIBUTION, make_endpoint, make_prepared

pytestmark = pytest.mark.usefixtures("unmetered")

_CHAT = {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}]}


@contextmanager
def _agent(observer):
    env = agent_server.agent_env("clerk_agent", "test-provider", attribution=ATTRIBUTION, observer=observer)
    token = env["GATEWAY_API_KEY"]
    try:
        with httpx.Client(
            base_url=env["GATEWAY_BASE_URL"], headers={"Authorization": f"Bearer {token}"}, trust_env=False
        ) as client:
            yield client
    finally:
        agent_server.release_agent(token)


def _sse(*chunks: dict | str) -> bytes:
    return "".join(
        f"data: {chunk}\n\n" if isinstance(chunk, str) else f"data: {json.dumps(chunk)}\n\n" for chunk in chunks
    ).encode()


def test_agent_env_requires_an_identity():
    with pytest.raises(GatewayAuthError) as exc_info:
        agent_server.agent_env("  ", attribution=ATTRIBUTION)

    assert exc_info.value.status_code == 401


def test_agent_authorizes_each_valid_request_before_preparing(monkeypatch, gateway_http):
    observer = Mock()
    observer.authorize.side_effect = [GatewayAuthError("Agent stopped") for _ in range(2)]
    prepare = Mock(return_value=make_prepared())
    monkeypatch.setattr(agent_server, "prepare_chat", prepare)
    gateway_http["handler"] = Mock()

    with _agent(observer) as client:
        assert client.post("/chat/completions", json={}).status_code == 400
        observer.authorize.assert_not_called()
        for stream in (False, True):
            response = client.post("/chat/completions", json={**_CHAT, "stream": stream})
            assert response.status_code == 401
            assert response.json()["error"] == {
                "code": "unauthorized",
                "message": "Agent stopped",
                "call_id": response.headers["X-Skiplec-Call-Id"],
            }
    assert observer.authorize.call_count == 2
    observer.opened.assert_not_called()
    observer.finished.assert_not_called()
    prepare.assert_not_called()
    gateway_http["handler"].assert_not_called()


def test_unexpected_authorization_failure_refuses_the_call(monkeypatch):
    prepare = Mock()
    monkeypatch.setattr(agent_server, "prepare_chat", prepare)
    observer = Mock()
    observer.authorize.side_effect = RuntimeError("lookup")
    with _agent(observer) as client:
        response = client.post("/chat/completions", json=_CHAT)
    assert response.status_code == 500
    assert "lookup" not in response.text
    prepare.assert_not_called()


@pytest.mark.parametrize("protocol", ["openai_chat", "openai_responses"])
def test_abort_on_open_skips_upstream_and_metering(protocol, monkeypatch, gateway_http):
    observer = Mock()
    observer.opened.side_effect = lambda abort: abort.abort()
    prepared = make_prepared(make_endpoint(driver=protocol, protocol=protocol))
    monkeypatch.setattr(agent_server, "prepare_chat", Mock(return_value=prepared))
    record = Mock()
    monkeypatch.setattr(TokenService, "record_usage", record)
    gateway_http["handler"] = Mock()

    with _agent(observer) as client:
        response = client.post("/chat/completions", json={**_CHAT, "stream": True})

    assert response.status_code == 200
    assert response.content == b""
    observer.opened.assert_called_once()
    assert observer.opened.call_args.args[0].call_id == response.headers["X-Skiplec-Call-Id"]
    observer.finished.assert_called_once_with(None, None, None)
    gateway_http["handler"].assert_not_called()
    record.assert_not_called()


def test_agent_reports_prepare_failure_before_stream_headers(monkeypatch):
    error = EndpointNotConfiguredError("Configure the endpoint")
    monkeypatch.setattr(agent_server, "prepare_chat", Mock(side_effect=error))
    observer = Mock()
    with _agent(observer) as client:
        response = client.post("/chat/completions", json={**_CHAT, "stream": True})

    assert response.status_code == 503
    assert response.json() == error.to_payload()
    assert error.call_id == response.headers["X-Skiplec-Call-Id"]
    observer.opened.assert_not_called()
    observer.finished.assert_called_once_with(None, None, error)


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("blocked", [False, True], ids=["upstream_failure", "negative_balance"])
def test_agent_reports_gateway_failure_once(stream, blocked, monkeypatch, gateway_http):
    monkeypatch.setattr(agent_server, "prepare_chat", Mock(return_value=make_prepared()))
    if blocked:
        monkeypatch.setattr(billing, "negative_balance", lambda user: -1)
    partial = _sse({"choices": [{"delta": {"content": "partial"}}]})
    gateway_http["handler"] = Mock(return_value=httpx.Response(200, content=partial) if stream else httpx.Response(503))
    observer = Mock()
    with _agent(observer) as client:
        response = client.post("/chat/completions", json={**_CHAT, "stream": stream})

    observer.finished.assert_called_once()
    usage, amount, error = observer.finished.call_args.args
    assert usage is amount is None
    assert error.call_id == response.headers["X-Skiplec-Call-Id"]
    if blocked:
        assert isinstance(error, InsufficientBalanceError)
        gateway_http["handler"].assert_not_called()
    elif stream:
        assert isinstance(error, GatewayStreamInterruptedError)
        assert "partial" in response.text
    else:
        assert isinstance(error, UpstreamError)
        assert error.upstream_status == 503
    if stream:
        assert response.status_code == 200
        assert "[DONE]" not in response.text
        assert json.loads(response.text.strip().splitlines()[-1].removeprefix("data: ")) == error.to_payload()
    else:
        assert response.status_code == error.status_code
        assert response.json() == error.to_payload()


@pytest.mark.parametrize("stream", [False, True])
def test_agent_reports_settled_charge_and_isolates_bindings(stream, monkeypatch, gateway_http):
    monkeypatch.setattr(agent_server, "prepare_chat", Mock(return_value=make_prepared()))
    record = Mock(return_value=Decimal("0.125"))
    monkeypatch.setattr(TokenService, "record_usage", record)
    usage = {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6}
    reply = {"choices": [], "usage": usage}
    gateway_http["handler"] = Mock(
        return_value=httpx.Response(200, content=_sse(reply, "[DONE]")) if stream else httpx.Response(200, json=reply)
    )
    released, active = Mock(), Mock()
    with _agent(released) as first, _agent(active) as second:
        agent_server.release_agent(first.headers["Authorization"].removeprefix("Bearer "))
        for _ in range(2):
            rejected = first.post("/chat/completions", json=_CHAT)
            assert rejected.status_code == 401
            assert rejected.json()["error"]["code"] == "unauthorized"
        response = second.post("/chat/completions", json={**_CHAT, "stream": stream})

    assert response.status_code == 200
    assert released.mock_calls == []
    active.authorize.assert_called_once_with()
    assert active.opened.call_count == int(stream)
    assert ("[DONE]" in response.text) == stream
    active.finished.assert_called_once_with({**usage, "call_id": response.headers["X-Skiplec-Call-Id"]}, 0.125, None)
    record.assert_called_once()


def test_observer_exceptions_are_logged_and_stream_completes(monkeypatch, gateway_http):
    logger = Mock()
    monkeypatch.setattr(agent_server, "logger", logger)
    monkeypatch.setattr(agent_server, "prepare_chat", Mock(return_value=make_prepared()))
    gateway_http["handler"] = Mock(return_value=httpx.Response(200, content=_sse({"choices": []}, "[DONE]")))
    observer = Mock()
    observer.opened.side_effect = RuntimeError("opened")
    observer.finished.side_effect = RuntimeError("finished")
    with _agent(observer) as client:
        response = client.post("/chat/completions", json={**_CHAT, "stream": True})

    assert response.text == "data: [DONE]\n\n"
    observer.finished.assert_called_once()
    assert [call.kwargs["extra"]["fields"]["phase"] for call in logger.warning.call_args_list] == ["opened", "finished"]


def test_agent_loopback_routes_chat_through_the_gateway(gateway_http, monkeypatch):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"role": "assistant", "content": "agent ok"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3},
            },
            request=request,
        )

    gateway_http["handler"] = handler
    prepared = make_prepared(make_endpoint(), Capability.CHAT)
    prepare = lambda *args, **kwargs: prepared  # noqa: E731
    monkeypatch.setattr(agent_server, "prepare_chat", prepare)
    env = agent_server.agent_env("clerk_agent", "test-provider", attribution=ATTRIBUTION)

    with httpx.Client(base_url=env["GATEWAY_BASE_URL"], headers={"Authorization": f"Bearer {env['GATEWAY_API_KEY']}"}, trust_env=False) as client:
        response = client.post(
            "/chat/completions",
            json={"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}]},
        )

    assert response.status_code == 200
    payload = response.json()
    assert payload["choices"][0]["message"]["content"] == "agent ok"
    assert payload["call_id"].startswith("call_")
    assert response.headers["X-Skiplec-Call-Id"] == payload["call_id"]
    assert payload["usage"]["call_id"] == payload["call_id"]
    assert captured[0].headers["authorization"] == "Bearer sk-test-key"


def test_agent_loopback_rejects_unknown_token():
    env = agent_server.agent_env("clerk_agent", None, attribution=ATTRIBUTION)

    with httpx.Client(base_url=env["GATEWAY_BASE_URL"], trust_env=False) as client:
        response = client.post(
            "/chat/completions",
            headers={"Authorization": "Bearer gw_unknown"},
            json={"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}]},
        )

    assert response.status_code == 401
    payload = response.json()
    assert payload["error"]["code"] == "unauthorized"
    assert payload["error"]["call_id"].startswith("call_")
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]


def test_agent_loopback_streams_normalized_events(gateway_http, monkeypatch):
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_sse(
            {"choices": [{"delta": {"content": "streamed"}}]},
            {"choices": [{"delta": {}, "finish_reason": "stop"}]},
            {"choices": [], "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}},
            "[DONE]",
        ),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )
    prepared = make_prepared(make_endpoint(), Capability.CHAT)
    monkeypatch.setattr(agent_server, "prepare_chat", lambda *args, **kwargs: prepared)
    env = agent_server.agent_env("clerk_agent", "test-provider", attribution=ATTRIBUTION)

    with httpx.Client(base_url=env["GATEWAY_BASE_URL"], headers={"Authorization": f"Bearer {env['GATEWAY_API_KEY']}"}, trust_env=False) as client:
        response = client.post(
            "/chat/completions",
            json={"model": "gpt-4o-mini", "stream": True, "messages": [{"role": "user", "content": "hi"}]},
        )

    assert response.status_code == 200
    call_id = response.headers["X-Skiplec-Call-Id"]
    assert call_id.startswith("call_")
    assert "streamed" in response.text
    assert call_id in response.text
    assert "data: [DONE]" in response.text


@pytest.mark.parametrize(
    "body",
    [
        {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}], "temperature": None},
        {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}], "temperature": "hot"},
        {"model": "gpt-4o-mini", "messages": ["bad"]},
    ],
)
def test_agent_loopback_rejects_malformed_input_with_call_id(monkeypatch, body):
    prepared = make_prepared(make_endpoint(), Capability.CHAT)
    prepare = lambda *args, **kwargs: prepared  # noqa: E731
    monkeypatch.setattr(agent_server, "prepare_chat", prepare)
    env = agent_server.agent_env("clerk_agent", "test-provider", attribution=ATTRIBUTION)

    with httpx.Client(
        base_url=env["GATEWAY_BASE_URL"],
        headers={"Authorization": f"Bearer {env['GATEWAY_API_KEY']}"},
        trust_env=False,
    ) as client:
        response = client.post("/chat/completions", json=body)

    assert response.status_code == 400
    payload = response.json()
    assert payload["error"]["code"] == "invalid_request"
    assert payload["error"]["call_id"].startswith("call_")
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]


@pytest.mark.parametrize(
    ("content_length", "body"),
    [("abc", b"{}"), ("-1", b"{}"), (str(64 * 1024 * 1024), b"{}"), ("10", b"{}")],
)
def test_agent_loopback_rejects_invalid_content_length(monkeypatch, content_length, body):
    env = agent_server.agent_env("clerk_agent", None, attribution=ATTRIBUTION)
    parsed = urlparse(env["GATEWAY_BASE_URL"])
    request = (
        "POST /v1/chat/completions HTTP/1.1\r\n"
        f"Host: {parsed.hostname}:{parsed.port}\r\n"
        f"Authorization: Bearer {env['GATEWAY_API_KEY']}\r\n"
        "Content-Type: application/json\r\n"
        f"Content-Length: {content_length}\r\n"
        "Connection: close\r\n\r\n"
    ).encode() + body
    with socket.create_connection((parsed.hostname, parsed.port), timeout=5) as sock:
        sock.sendall(request)
        sock.shutdown(socket.SHUT_WR)
        chunks: list[bytes] = []
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            chunks.append(chunk)
    raw = b"".join(chunks)
    head, _, payload = raw.partition(b"\r\n\r\n")
    assert head.startswith(b"HTTP/1.1 400"), raw
    parsed_payload = json.loads(payload)
    assert parsed_payload["error"]["code"] == "invalid_request"
    assert parsed_payload["error"]["call_id"].startswith("call_")
    assert b"X-Skiplec-Call-Id: call_" in head


def test_expired_agent_token_is_rejected(monkeypatch):
    monkeypatch.setattr(agent_server, "BINDING_TTL_SECONDS", -1.0)
    env = agent_server.agent_env("clerk_agent", None, attribution=ATTRIBUTION)

    with httpx.Client(base_url=env["GATEWAY_BASE_URL"], trust_env=False) as client:
        response = client.post(
            "/chat/completions",
            headers={"Authorization": f"Bearer {env['GATEWAY_API_KEY']}"},
            json={"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}]},
        )

    assert response.status_code == 401
    assert response.json()["error"]["code"] == "unauthorized"
