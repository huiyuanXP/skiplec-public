"""Host daemon client: explicit failures, protocol, run payloads and cancellation."""

import json
import socket
import threading

import httpx
import pytest


def _handshake(provider: str = "codex") -> dict:
    return {
        "protocol_version": PROTOCOL_VERSION,
        "daemon": {"name": "skiplec-daemon", "title": "Skiplec Daemon", "version": "0.1.0", "pid": 1, "started_at": ""},
        "limits": {"max_concurrent_runs": 2, "default_timeout_sec": 600},
    }


from app.llm.daemon_client import PROTOCOL_VERSION, AgentProviderError, DaemonClient


def _credential(tmp_path, value: str = "test-credential") -> str:
    path = tmp_path / "daemon-credential"
    path.write_text(value + "\n", encoding="utf-8")
    return str(path)


def _client(tmp_path, handler, *, credential: str | None = "test-credential") -> DaemonClient:
    path = _credential(tmp_path, credential) if credential is not None else str(tmp_path / "missing-credential")
    return DaemonClient(
        base_url="http://daemon.test",
        credential_path=path,
        transport=httpx.MockTransport(handler),
    )


def _run_payload() -> dict:
    return {
        "run_id": "backend-run-1",
        "provider": "codex",
        "model": "gpt-5.6-luna",
        "text": "ok",
        "structured_output": {"answer": "ok", "count": 1},
        "usage": {"input_tokens": 10, "output_tokens": 2, "cache_read_tokens": 0, "cache_write_tokens": 0},
        "duration_ms": 123,
        "provider_meta": {"sandbox": "readOnly"},
    }


def _ndjson(*lines: dict) -> bytes:
    return "".join(json.dumps(line) + "\n" for line in lines).encode("utf-8")


@pytest.mark.parametrize(
    "error_factory",
    [
        pytest.param(lambda request: httpx.ConnectError("Connection refused", request=request), id="connect error"),
        pytest.param(lambda request: httpx.ConnectTimeout("Connection timed out", request=request), id="connect timeout"),
    ],
)
def test_daemon_not_running_is_an_explicit_unavailable_error(tmp_path, error_factory):
    def handler(request: httpx.Request) -> httpx.Response:
        raise error_factory(request)

    client = _client(tmp_path, handler, credential=None)
    with pytest.raises(AgentProviderError) as exc:
        client.run(provider="codex", model="gpt-5.6-luna", prompt="hello")
    assert exc.value.code == "provider_unavailable"
    assert exc.value.retryable is True
    assert exc.value.resend_is_safe is True
    assert exc.value.run_id is None
    assert "not running" in str(exc.value)
    assert "npm run -s skiplec -- daemon start" in str(exc.value)
    assert "http://daemon.test" in str(exc.value)


def test_dns_resolution_failure_points_to_host_gateway_instead_of_daemon_start(tmp_path):
    def dns_handler(request: httpx.Request) -> httpx.Response:
        try:
            raise socket.gaierror(-2, "Name or service not known")
        except socket.gaierror as cause:
            raise httpx.ConnectError("getaddrinfo failed", request=request) from cause

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, dns_handler).run(provider="codex", model="gpt-5.6-luna", prompt="hello")
    message = str(exc.value)
    assert exc.value.code == "provider_unavailable"
    assert exc.value.retryable is True
    assert "SKIPLEC_HOST_GATEWAY" in message
    assert "daemon.test" in message
    assert "daemon start" not in message

    def refused_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("Connection refused", request=request)

    with pytest.raises(AgentProviderError) as refused:
        _client(tmp_path, refused_handler).run(provider="codex", model="gpt-5.6-luna", prompt="hello")
    assert "daemon start" in str(refused.value)


@pytest.mark.parametrize("error", [httpx.RemoteProtocolError("peer closed"), httpx.ReadError("reset")])
def test_connection_lost_mid_run_reports_run_id_and_is_not_resent(tmp_path, error):
    posted_run_ids: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        posted_run_ids.append(json.loads(request.read().decode("utf-8"))["run_id"])
        raise error

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, handler).run(provider="codex", model="gpt-5.6-luna", prompt="hi")
    assert exc.value.code == "provider_unavailable"
    assert exc.value.retryable is True
    assert exc.value.resend_is_safe is False
    assert exc.value.run_id == posted_run_ids[0]
    assert "mid-run" in str(exc.value)
    assert "retry" in str(exc.value).lower()


def test_handshake_protocol_mismatch_from_error_and_from_version_field(tmp_path):
    def error_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400,
            json={
                "error": {
                    "code": "protocol_version_mismatch",
                    "message": "Unsupported protocol",
                    "details": {"expected": 2, "received": 1},
                }
            },
        )

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, error_handler).handshake(provider="codex")
    assert exc.value.code == "protocol_version_mismatch"
    assert "protocol 2" in str(exc.value) and "received" in str(exc.value)

    def version_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"protocol_version": 1})

    with pytest.raises(AgentProviderError) as exc2:
        _client(tmp_path, version_handler).handshake(provider="codex")
    assert exc2.value.code == "protocol_version_mismatch"
    assert "daemon reported 1" in str(exc2.value)


def test_run_reports_protocol_version_mismatch_from_runs_endpoint(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400,
            json={
                "error": {
                    "code": "protocol_version_mismatch",
                    "message": "Unsupported protocol",
                    "details": {"expected": 1, "received": 2},
                }
            },
        )

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, handler).run(provider="codex", model="gpt-5.6-luna", prompt="hi")
    assert exc.value.code == "protocol_version_mismatch"
    assert "protocol 2" in str(exc.value)


def test_credential_missing_and_rejected_are_explicit(tmp_path):
    def unauthorized(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": {"code": "unauthorized", "message": "bad credential"}})

    missing = _client(tmp_path, unauthorized, credential=None)
    with pytest.raises(AgentProviderError) as exc:
        missing.handshake(provider="codex")
    assert exc.value.code == "unauthorized"
    assert "daemon is not configured" in str(exc.value)
    assert "missing or empty" in str(exc.value)
    assert str(tmp_path) in str(exc.value)

    seen: list[str | None] = []

    def rejecting(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers.get("authorization"))
        return unauthorized(request)

    rejected = _client(tmp_path, rejecting, credential="test-credential")
    with pytest.raises(AgentProviderError) as exc2:
        rejected.handshake(provider="codex")
    assert exc2.value.code == "unauthorized"
    assert "rejected the credential" in str(exc2.value)
    assert seen == ["Bearer test-credential"]


def test_429_is_a_provider_rate_limit_failure(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            429,
            json={"error": {"code": "provider_rate_limited", "message": "usage limit reached", "retryable": True}},
        )

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, handler).run(provider="codex", model="gpt-5.6-luna", prompt="hi")
    assert exc.value.code == "provider_rate_limited"
    assert "HTTP 429" in str(exc.value) and "usage limit reached" in str(exc.value)


def test_rate_limit_is_an_explicit_error(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            429,
            json={
                "error": {
                    "code": "rate_limited",
                    "message": "Too many unauthenticated requests; retry after 60s",
                    "retryable": True,
                    "details": {"retry_after_sec": 60},
                }
            },
        )

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, handler).handshake(provider="codex")
    assert exc.value.code == "rate_limited"
    assert "rate limited" in str(exc.value) and "retry after 60s" in str(exc.value)
    assert exc.value.http_status == 429


def test_timeout_is_an_explicit_error(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(504, json={"error": {"code": "timeout", "message": "run timed out after 1s"}})

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, handler).run(provider="codex", model="gpt-5.6-luna", prompt="hi", timeout_sec=1)
    assert exc.value.code == "timeout"
    assert "timed out" in str(exc.value)
    assert "SKIPLEC_DAEMON_RUN_TIMEOUT_SEC" in str(exc.value)

    def slow(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("read timed out", request=request)

    with pytest.raises(AgentProviderError) as exc2:
        _client(tmp_path, slow).run(provider="codex", model="gpt-5.6-luna", prompt="hi", timeout_sec=1)
    assert exc2.value.code == "timeout"
    assert "timed out waiting for the Skiplec daemon" in str(exc2.value)
    assert "SKIPLEC_DAEMON_RUN_TIMEOUT_SEC" in str(exc2.value)


@pytest.mark.parametrize(
    ("code", "raw", "expected"),
    [
        ("provider_quota_exhausted", "subscription limit reached", "exhausted its quota"),
        ("provider_permission_denied", "denied: shell, edit", "denied: shell, edit"),
        ("capability_unsupported", "images are not supported", "does not support this request"),
    ],
)
def test_new_error_codes_have_readable_messages(tmp_path, code, raw, expected):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(400, json={"error": {"code": code, "message": raw, "retryable": False}})

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, handler).run(provider="codex", model="gpt-5.6-luna", prompt="hi")
    assert exc.value.code == code
    assert expected in str(exc.value)


def test_provider_error_code_has_a_readable_message(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400,
            json={"error": {"code": "provider_quota_exhausted", "message": "limit reached", "retryable": False}},
        )

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, handler).run(provider="codex", model="gpt-5.6-luna", prompt="hi")
    assert exc.value.code == "provider_quota_exhausted"
    assert "exhausted its quota" in str(exc.value)


def test_cancel_sends_delete_and_run_reports_cancelled(tmp_path):
    posted = threading.Event()
    deleted = threading.Event()
    deleted_paths: list[str] = []
    run_ids: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/v1/runs":
            run_ids.append(request.read().decode("utf-8"))
            posted.set()
            assert deleted.wait(2.0), "DELETE /v1/runs/:id was not sent"
            return httpx.Response(499, json={"error": {"code": "cancelled", "message": "Run cancelled"}})
        if request.method == "DELETE":
            deleted_paths.append(request.url.path)
            deleted.set()
            return httpx.Response(200, json={"run_id": "backend-run", "cancelled": True, "status": "cancelled"})
        raise AssertionError(f"unexpected request {request.method} {request.url.path}")

    cancel_event = threading.Event()

    def trigger() -> None:
        if posted.wait(2.0):
            cancel_event.set()

    threading.Thread(target=trigger, daemon=True).start()
    client = _client(tmp_path, handler)
    with pytest.raises(AgentProviderError) as exc:
        client.run(provider="codex", model="gpt-5.6-luna", prompt="hi", cancel_event=cancel_event)
    assert exc.value.code == "cancelled"
    assert "cancelled" in str(exc.value).lower()
    assert deleted_paths and deleted_paths[0].startswith("/v1/runs/")
    assert deleted_paths[0].removeprefix("/v1/runs/") in run_ids[0]


def test_cancel_before_start_does_not_post(tmp_path):
    cancel_event = threading.Event()
    cancel_event.set()

    def handler(request: httpx.Request) -> httpx.Response:
        raise AssertionError(f"unexpected request {request.method} {request.url.path}")

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, handler).run(
            provider="codex", model="gpt-5.6-luna", prompt="hi", cancel_event=cancel_event
        )
    assert exc.value.code == "cancelled"


def test_stream_cancel_sends_delete(tmp_path):
    posted = threading.Event()
    deleted = threading.Event()

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/v1/runs":
            posted.set()
            assert deleted.wait(2.0), "DELETE /v1/runs/:id was not sent"
            return httpx.Response(
                200,
                headers={"content-type": "application/x-ndjson"},
                content=_ndjson({"type": "error", "error": {"code": "cancelled", "message": "Run cancelled"}}),
            )
        if request.method == "DELETE":
            deleted.set()
            return httpx.Response(200, json={"run_id": "backend-run", "cancelled": True, "status": "cancelled"})
        raise AssertionError(f"unexpected request {request.method} {request.url.path}")

    cancel_event = threading.Event()

    def trigger() -> None:
        if posted.wait(2.0):
            cancel_event.set()

    threading.Thread(target=trigger, daemon=True).start()
    events = _client(tmp_path, handler).stream(
        provider="codex", model="gpt-5.6-luna", prompt="hi", cancel_event=cancel_event
    )
    with pytest.raises(AgentProviderError) as exc:
        list(events)
    assert exc.value.code == "cancelled"


def test_provider_catalog_reads_handshake_with_two_second_timeout(tmp_path, monkeypatch):
    catalog = [
        {
            "id": "claude",
            "label": "Claude Code",
            "extends": "claude",
            "models": [],
            "modes": [],
            "thinking_options": [],
            "status": {"available": True, "code": "", "reason": ""},
            "capabilities": {"images": True, "structured_output": "native", "streaming": True},
        }
    ]
    seen: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST" and request.url.path == "/v1/handshake"
        seen["body"] = request.read().decode("utf-8")
        return httpx.Response(
            200,
            json={"protocol_version": PROTOCOL_VERSION, "provider_catalog": catalog},
        )

    client = _client(tmp_path, handler)
    original_request = client._request

    def spy(method, path, *, json_body=None, provider=None, timeout=None):
        seen["timeout"] = timeout
        return original_request(method, path, json_body=json_body, provider=provider, timeout=timeout)

    monkeypatch.setattr(client, "_request", spy)
    result = client.provider_catalog()

    assert result == catalog
    assert seen["timeout"] == 2.0
    assert '"protocol_version": 2' in seen["body"]


def test_provider_catalog_missing_asks_to_update_the_daemon(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_handshake())

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, handler).provider_catalog()
    assert exc.value.code == "provider_catalog_missing"
    assert "provider catalog" in str(exc.value)
    assert "Update the daemon" in str(exc.value)


@pytest.mark.parametrize(
    ("error", "message"),
    [
        (httpx.ConnectError("refused"), "The Skiplec daemon is not running at"),
        (httpx.ReadTimeout("slow"), "Timed out waiting for the Skiplec daemon at"),
    ],
)
def test_provider_catalog_connection_errors_describe_the_daemon(tmp_path, error, message):
    def handler(_request: httpx.Request) -> httpx.Response:
        raise error

    with pytest.raises(AgentProviderError) as exc:
        _client(tmp_path, handler).provider_catalog()
    assert str(exc.value).startswith(message)


def test_run_sends_protocol_identity_schema_images_and_returns_result(tmp_path):
    requests: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = request.read().decode("utf-8")
        requests.append({"path": request.url.path, "json": body, "method": request.method})
        return httpx.Response(200, json=_run_payload())

    client = _client(tmp_path, handler)
    result = client.run(
        provider="codex",
        model="gpt-5.6-luna",
        system_prompt="system rules",
        prompt="user data",
        output_schema={"type": "object", "properties": {"answer": {"type": "string"}}},
        effort="low",
        timeout_sec=30,
    )
    assert result["text"] == "ok"
    assert result["structured_output"] == {"answer": "ok", "count": 1}
    assert result["usage"]["input_tokens"] == 10
    assert result["duration_ms"] == 123
    assert result["provider_meta"] == {"sandbox": "readOnly"}

    assert [item["path"] for item in requests] == ["/v1/runs"]
    run_body = json.loads(requests[0]["json"])
    assert run_body["protocol_version"] == 2
    assert run_body["provider"] == "codex"
    assert run_body["model"] == "gpt-5.6-luna"
    assert run_body["system_prompt"] == "system rules"
    assert run_body["prompt"] == "user data"
    assert run_body["effort"] == "low"
    assert run_body["timeout_sec"] == 30
    assert run_body["output_schema"]["type"] == "object"
    assert run_body["client"]["name"] == "skiplec-backend"
    assert run_body["run_id"].startswith("backend-")

    images = [{"media_type": "image/png", "data": "iVBORw0KGgo="}]
    _client(tmp_path, handler).run(
        provider="codex", model="gpt-5.6-luna", prompt="hi", images=images
    )
    assert json.loads(requests[1]["json"])["images"] == images


def test_stream_reads_ndjson_text_result_and_ignores_ping(tmp_path):
    seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.read().decode("utf-8")))
        return httpx.Response(
            200,
            headers={"content-type": "application/x-ndjson"},
            content=_ndjson(
                {"type": "ping"},
                {"type": "text", "text": "Hel"},
                {"type": "ping"},
                {"type": "text", "text": "lo"},
                {"type": "result", **{k: v for k, v in _run_payload().items() if k != "text"}, "text": "Hello"},
            ),
        )

    events = list(
        _client(tmp_path, handler).stream(provider="codex", model="gpt-5.6-luna", prompt="hi")
    )

    assert [event["type"] for event in events] == ["text", "text", "result"]
    assert "".join(event.get("text", "") for event in events if event["type"] == "text") == "Hello"
    assert events[-1]["usage"]["input_tokens"] == 10
    assert seen[0]["protocol_version"] == 2
    assert seen[0]["stream"] is True
    assert "images" not in seen[0]


def test_stream_error_line_raises_mapped_error(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            headers={"content-type": "application/x-ndjson"},
            content=_ndjson(
                {"type": "ping"},
                {
                    "type": "error",
                    "error": {"code": "provider_permission_denied", "message": "denied: shell", "retryable": False},
                },
            ),
        )

    events = _client(tmp_path, handler).stream(provider="codex", model="gpt-5.6-luna", prompt="hi")
    with pytest.raises(AgentProviderError) as exc:
        next(events)
    assert exc.value.code == "provider_permission_denied"
    assert "denied: shell" in str(exc.value)


def test_stream_closes_without_result_reports_run_id_and_is_not_resent(tmp_path):
    posted_run_ids: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        posted_run_ids.append(json.loads(request.read().decode("utf-8"))["run_id"])
        return httpx.Response(
            200,
            headers={"content-type": "application/x-ndjson"},
            content=_ndjson({"type": "text", "text": "partial"}),
        )

    events = _client(tmp_path, handler).stream(provider="codex", model="gpt-5.6-luna", prompt="hi")
    assert next(events) == {"type": "text", "text": "partial"}
    with pytest.raises(AgentProviderError) as exc:
        next(events)
    assert exc.value.code == "provider_unavailable"
    assert exc.value.retryable is True
    assert exc.value.resend_is_safe is False
    assert exc.value.run_id == posted_run_ids[0]


def test_stream_http_error_is_mapped(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            429,
            json={"error": {"code": "provider_quota_exhausted", "message": "quota used", "retryable": False}},
        )

    events = _client(tmp_path, handler).stream(provider="codex", model="gpt-5.6-luna", prompt="hi")
    with pytest.raises(AgentProviderError) as exc:
        next(events)
    assert exc.value.code == "provider_quota_exhausted"
    assert "exhausted its quota" in str(exc.value)


def test_stream_connection_error_mid_stream_reports_run_id_and_is_not_resent(tmp_path):
    posted_run_ids: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        posted_run_ids.append(json.loads(request.read().decode("utf-8"))["run_id"])
        raise httpx.RemoteProtocolError("peer closed")

    events = _client(tmp_path, handler).stream(provider="codex", model="gpt-5.6-luna", prompt="hi")
    with pytest.raises(AgentProviderError) as exc:
        next(events)
    assert exc.value.code == "provider_unavailable"
    assert exc.value.retryable is True
    assert exc.value.resend_is_safe is False
    assert exc.value.run_id == posted_run_ids[0]
    assert "mid-run" in str(exc.value)


def test_stream_sends_mode_tools_session_and_yields_tool_call(tmp_path):
    seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.read().decode("utf-8")))
        return httpx.Response(
            200,
            headers={"content-type": "application/x-ndjson"},
            content=_ndjson(
                {"type": "tool_call", "call_id": "call_1", "name": "search", "arguments": {"q": "docs"}},
                {"type": "result", "text": "done", "usage": {"input_tokens": 1}},
            ),
        )

    tools = [{"name": "search", "description": "Find notes", "input_schema": {"type": "object"}}]
    events = list(
        _client(tmp_path, handler).stream(
            provider="codex",
            model="gpt-5.6-luna",
            prompt="hi",
            mode="plan",
            tools=tools,
            session={"id": "conv-1", "resume": "conv-0"},
        )
    )

    assert events[0] == {
        "type": "tool_call",
        "run_id": seen[0]["run_id"],
        "call_id": "call_1",
        "name": "search",
        "arguments": {"q": "docs"},
    }
    assert events[1]["type"] == "result"
    assert seen[0]["stream"] is True
    assert seen[0]["mode"] == "plan"
    assert seen[0]["tools"] == tools
    assert seen[0]["session"] == {"id": "conv-1", "resume": "conv-0"}


def test_stream_omits_empty_mode_tools_and_session(tmp_path):
    seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.read().decode("utf-8")))
        return httpx.Response(
            200,
            headers={"content-type": "application/x-ndjson"},
            content=_ndjson({"type": "result", "text": "ok", "usage": {}}),
        )

    list(
        _client(tmp_path, handler).stream(
            provider="codex", model="gpt-5.6-luna", prompt="hi", mode="", tools=[], session=None
        )
    )

    assert "mode" not in seen[0]
    assert "tools" not in seen[0]
    assert "session" not in seen[0]


def test_tool_result_posts_payload_and_reports_a_finished_run(tmp_path):
    seen: list[dict] = []
    responses = iter(
        [
            httpx.Response(200, json={"ok": True}),
            httpx.Response(404, json={"error": {"code": "run_not_found", "message": "no pending call"}}),
            httpx.Response(503, json={"error": {"code": "provider_unavailable", "message": "daemon down"}}),
        ]
    )

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(
            {
                "method": request.method,
                "path": request.url.path,
                "body": json.loads(request.read().decode("utf-8")),
            }
        )
        return next(responses)

    content = [{"type": "text", "text": "42"}]
    client = _client(tmp_path, handler)

    assert client.tool_result("run-1", "call-1", content, is_error=False, provider="codex") is True
    assert seen[0] == {
        "method": "POST",
        "path": "/v1/runs/run-1/tool-results",
        "body": {"call_id": "call-1", "content": content, "is_error": False},
    }
    assert client.tool_result("run-1", "call-1", content, is_error=True, provider="codex") is False
    assert seen[1]["body"]["is_error"] is True
    with pytest.raises(AgentProviderError) as exc:
        client.tool_result("run-1", "call-1", content, is_error=False, provider="codex")
    assert exc.value.code == "provider_unavailable"


@pytest.mark.parametrize("mode", ["http", "stream"])
def test_session_not_found_keeps_its_code(tmp_path, mode):
    def handler(request: httpx.Request) -> httpx.Response:
        if mode == "http":
            return httpx.Response(
                404, json={"error": {"code": "session_not_found", "message": "The saved session expired"}}
            )
        return httpx.Response(
            200,
            headers={"content-type": "application/x-ndjson"},
            content=_ndjson(
                {"type": "error", "error": {"code": "session_not_found", "message": "The saved session expired"}}
            ),
        )

    events = _client(tmp_path, handler).stream(
        provider="codex",
        model="gpt-5.6-luna",
        prompt="hi",
        session={"id": "conv-1", "resume": "conv-0"},
    )
    with pytest.raises(AgentProviderError) as exc:
        next(events)
    assert exc.value.code == "session_not_found"
    assert "session" in str(exc.value).lower()


def test_stream_cancel_while_waiting_for_a_tool_result_sends_delete(tmp_path):
    deleted = threading.Event()

    class Body(httpx.SyncByteStream):
        def __iter__(self):
            yield _ndjson(
                {"type": "tool_call", "call_id": "call_1", "name": "search", "arguments": {"q": "docs"}}
            )
            assert deleted.wait(2.0), "DELETE /v1/runs/:id was not sent"
            yield _ndjson({"type": "error", "error": {"code": "cancelled", "message": "Run cancelled"}})

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/v1/runs":
            return httpx.Response(
                200, headers={"content-type": "application/x-ndjson"}, stream=Body()
            )
        if request.method == "DELETE" and request.url.path.startswith("/v1/runs/"):
            deleted.set()
            return httpx.Response(200, json={"run_id": "backend-run", "cancelled": True, "status": "cancelled"})
        raise AssertionError(f"unexpected request {request.method} {request.url.path}")

    cancel_event = threading.Event()
    events = _client(tmp_path, handler).stream(
        provider="codex", model="gpt-5.6-luna", prompt="hi", cancel_event=cancel_event
    )
    first = next(events)
    assert first["type"] == "tool_call"
    cancel_event.set()
    with pytest.raises(AgentProviderError) as exc:
        next(events)
    assert exc.value.code == "cancelled"
    assert deleted.is_set()
