import httpx
import pytest

from app.gateway import protocols
from app.gateway.endpoints import GatewayEndpoint
from app.gateway.errors import (
    AgentProviderError,
    GatewayError,
    GatewayRequestError,
    GatewayStreamInterruptedError,
    UpstreamError,
    UpstreamStreamError,
    UpstreamTimeoutError,
)


def _unreached(error: GatewayError) -> GatewayError:
    error.reached_upstream = False
    return error


@pytest.mark.parametrize(
    ("error", "expected"),
    [
        pytest.param(GatewayError("local failure"), False, id="base error reached upstream"),
        pytest.param(_unreached(GatewayError("connection failed")), True, id="base error unreached"),
        pytest.param(GatewayRequestError("invalid request"), False, id="local request error"),
        pytest.param(UpstreamTimeoutError("timed out"), False, id="timeout default"),
        pytest.param(_unreached(UpstreamTimeoutError("timed out")), True, id="timeout unreached"),
        pytest.param(UpstreamStreamError("stream failed"), False, id="stream error default"),
        pytest.param(_unreached(UpstreamStreamError("stream failed")), True, id="stream error unreached"),
        pytest.param(GatewayStreamInterruptedError("interrupted"), False, id="stream interrupted default"),
        pytest.param(
            _unreached(GatewayStreamInterruptedError("interrupted")),
            True,
            id="stream interrupted unreached",
        ),
        pytest.param(UpstreamError("bad request", upstream_status=400), True, id="upstream rejected 400"),
        pytest.param(UpstreamError("upstream failed", upstream_status=500), True, id="upstream failed 500"),
        pytest.param(UpstreamError("upstream failed", upstream_status=503), True, id="upstream failed 503"),
        pytest.param(UpstreamError("gateway timeout", upstream_status=504), False, id="upstream 504"),
        pytest.param(UpstreamError("gateway timeout", upstream_status=524), False, id="upstream 524"),
        pytest.param(UpstreamError("no status"), False, id="upstream error without status"),
        pytest.param(
            _unreached(UpstreamError("connection failed", upstream_status=504)),
            True,
            id="upstream unreached despite 504",
        ),
        pytest.param(UpstreamError("invalid JSON"), False, id="upstream reply after delivery"),
    ],
)
def test_resend_is_safe_errors(error, expected):
    assert error.resend_is_safe is expected


@pytest.mark.parametrize(
    ("code", "expected"),
    [
        pytest.param("rate_limited", True, id="refused rate limit"),
        pytest.param("provider_rate_limited", True, id="refused provider rate limit"),
        pytest.param("concurrency_limit", True, id="refused concurrency limit"),
        pytest.param("provider_error", False, id="provider error after delivery"),
        pytest.param("timeout", False, id="timeout after delivery"),
        pytest.param("provider_unavailable", False, id="connection lost after delivery"),
    ],
)
def test_resend_is_safe_agent_provider_errors(code, expected):
    error = AgentProviderError(code, "failed", retryable=True)
    if code == "provider_unavailable":
        error.reached_upstream = True
    assert error.resend_is_safe is expected


def test_upstream_error_stores_usage():
    assert UpstreamError("failed").usage is None
    usage = {"prompt_tokens": 10, "completion_tokens": 2}
    error = UpstreamError("failed", upstream_status=500, usage=usage)
    assert error.usage == usage


def _endpoint() -> GatewayEndpoint:
    return GatewayEndpoint(
        provider_id="test-provider",
        display_name="Test Provider",
        driver="openai_chat",
        protocol="openai_chat",
        base_url="https://api.example.com/v1",
        api_key="sk-test-key",
        model="gpt-4o-mini",
        default_model="gpt-4o-mini",
        model_ids=("gpt-4o-mini",),
    )


def _call_with_handler(monkeypatch, handler):
    requests: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return handler(request)

    monkeypatch.setattr(
        protocols,
        "new_client",
        lambda timeout=protocols.REQUEST_TIMEOUT_SECONDS: httpx.Client(
            transport=httpx.MockTransport(record)
        ),
    )
    return requests


@pytest.mark.parametrize(
    ("handler", "error_type", "expected_safe"),
    [
        pytest.param(
            lambda request: httpx.Response(502, json={"error": {"message": "bad gateway"}}),
            UpstreamError,
            True,
            id="upstream rejected with 502",
        ),
        pytest.param(
            lambda request: httpx.Response(504, json={"error": {"message": "gateway timeout"}}),
            UpstreamError,
            False,
            id="upstream 504 may have generated",
        ),
        pytest.param(
            lambda request: raise_connect_error(),
            UpstreamError,
            True,
            id="connection failed before upstream",
        ),
        pytest.param(
            lambda request: raise_read_timeout(),
            UpstreamTimeoutError,
            False,
            id="read timeout after delivery",
        ),
    ],
)
def test_resend_is_safe_of_a_real_gateway_call(monkeypatch, handler, error_type, expected_safe):
    requests = _call_with_handler(monkeypatch, handler)
    with pytest.raises(error_type) as exc_info:
        protocols.openai_chat_complete(
            _endpoint(),
            [{"role": "user", "content": "hi"}],
            call_id="call-1",
        )
    assert len(requests) == 1
    assert exc_info.value.resend_is_safe is expected_safe


def raise_connect_error():
    raise httpx.ConnectError("connection refused")


def raise_read_timeout():
    raise httpx.ReadTimeout("read timed out")
