"""Compatibility endpoint billing: balance gate, holds, usage settlement, caps and local mode."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from functools import partial
from types import SimpleNamespace

import httpx
import pytest
from sqlalchemy import text
from sqlmodel import Session, select

from app.billing import token_service as token_service_module
from app.billing.token_service import TokenService
from app.billing.usage_record import Reservation
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, PlatformProviderConfig, TokenTransaction, UsageEvent
from app.gateway import billing, protocols
from app.gateway import endpoints as gateway_endpoints
from app.gateway import routes as gateway_routes
from app.gateway.billing import CallAttribution, TokenUsage
from app.gateway.capabilities import Capability
from app.gateway.core import PreparedChat
from app.gateway.errors import GatewayBillingError
from app.persistence import token_ledger
from tests.gateway.conftest import make_endpoint
from tests.persistence.test_token_ledger_postgres import (
    CREATE_TRANSACTIONS_SQL,
    CREATE_USERS_SQL,
    USAGE_EVENTS_SQL,
    _ConnTransaction,
    _insert_aurora_account,
    _state,
)

MODEL = "gpt-4o-mini"
COMPAT_ENDPOINTS = [
    (
        "/api/gateway/v1/chat/completions",
        {"model": MODEL, "messages": [{"role": "user", "content": "hi"}]},
    ),
    (
        "/api/gateway/v1/messages",
        {"model": MODEL, "max_tokens": 32, "messages": [{"role": "user", "content": "hi"}]},
    ),
    (
        "/api/gateway/v1/responses",
        {"model": MODEL, "input": "hi"},
    ),
]


def _sse(*chunks: dict | str) -> bytes:
    return "".join(
        f"data: {chunk}\n\n" if isinstance(chunk, str) else f"data: {json.dumps(chunk)}\n\n" for chunk in chunks
    ).encode()


def _completion(*, prompt: int = 4, completion: int = 2, total: int = 999, text: str = "hello") -> dict:
    return {
        "id": "chatcmpl-billing",
        "choices": [
            {
                "message": {"role": "assistant", "content": text},
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": total},
    }


def _usage_sse(*, prompt: int = 5, completion: int = 3, total: int = 999) -> bytes:
    return _sse(
        {"choices": [{"delta": {"content": "ok"}}]},
        {"choices": [{"delta": {}, "finish_reason": "stop"}]},
        {"choices": [], "usage": {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": total}},
        "[DONE]",
    )


@pytest.fixture(autouse=True)
def _clean_shared_gateway_ledger(request):
    """Remove the shared account's rows before and after each test that has one."""
    if "created_test_user" not in request.fixturenames:
        yield
        return
    clerk_id = _clerk_id(request.getfixturevalue("created_test_user"))
    _clear_ledger(clerk_id)
    yield
    _clear_ledger(clerk_id)


@pytest.fixture
def gateway_client(authenticated_client, configured_platform_provider, monkeypatch):
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url: base_url)
    return authenticated_client


def _clerk_id(username: str) -> str:
    return f"clerk_{username}"


def _set_balance(clerk_id: str, balance: float) -> None:
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_id)).first()
        assert user is not None
        user.token_balance = balance
        session.add(user)
        session.commit()


def _balance(clerk_id: str) -> float:
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_id)).first()
        assert user is not None
        return float(user.token_balance)


def _ledger(clerk_id: str) -> list[TokenTransaction]:
    with Session(engine) as session:
        return list(session.exec(select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_id)).all())


def _events(clerk_id: str) -> list[UsageEvent]:
    with Session(engine) as session:
        return list(session.exec(select(UsageEvent).where(UsageEvent.clerk_user_id == clerk_id)).all())


def _clear_ledger(clerk_id: str) -> None:
    with Session(engine) as session:
        for model in (TokenTransaction, UsageEvent):
            for row in session.exec(select(model).where(model.clerk_user_id == clerk_id)).all():
                session.delete(row)
        session.commit()


def _cost(prompt: int, completion: int = 0) -> float:
    return float(billing.charge_for(MODEL, TokenUsage(input_tokens=prompt, output_tokens=completion)))


def _prepared(clerk_id: str) -> PreparedChat:
    return PreparedChat(
        endpoint=make_endpoint(),
        capability=Capability.CHAT,
        clerk_user_id=clerk_id,
        attribution=CallAttribution("gateway_compat"),
    )


def _script_upstream(monkeypatch, events: list[dict], state: dict | None = None) -> None:
    """Replace the upstream stream so the real gateway metering runs over scripted events."""

    def stream(*args, **kwargs):
        if state is not None:
            state["deadline"] = kwargs.get("deadline")
        try:
            yield from [dict(event) for event in events]
        finally:
            if state is not None:
                state["closed"] = True

    monkeypatch.setattr(protocols, "stream_openai_chat", stream)


def _assert_settled(clerk_id: str, call_id: str, prompt: int, completion: int, start: float) -> UsageEvent:
    """One event and one ledger row for the call, and the balance moved by exactly its price."""
    expected = _cost(prompt, completion)
    events = _events(clerk_id)
    assert [event.call_id for event in events] == [call_id]
    assert (events[0].input_tokens, events[0].output_tokens) == (prompt, completion)
    assert float(events[0].amount) == pytest.approx(expected)
    rows = _ledger(clerk_id)
    assert len(rows) == 1
    assert rows[0].transaction_type == "gateway_compat"
    assert rows[0].idempotency_key == f"gateway_compat:{call_id}"
    assert (rows[0].prompt_tokens, rows[0].completion_tokens) == (prompt, completion)
    assert float(rows[0].amount) == pytest.approx(-expected)
    assert _balance(clerk_id) == pytest.approx(start - expected)
    return events[0]


@pytest.mark.parametrize(("path", "body"), COMPAT_ENDPOINTS)
def test_compat_success_settles_actual_usage_once(gateway_client, gateway_http, created_test_user, path, body):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    gateway_http["handler"] = lambda request: httpx.Response(200, json=_completion(), request=request)

    response = gateway_client.post(path, json=body)

    assert response.status_code == 200, response.text
    event = _assert_settled(clerk_id, response.headers["X-Skiplec-Call-Id"], 4, 2, 1000.0)
    assert (event.purpose, event.provider, event.endpoint, event.capability, event.status) == (
        "gateway_compat",
        "",
        "builtin",
        "chat",
        "success",
    )


@pytest.mark.parametrize(("path", "body"), COMPAT_ENDPOINTS)
def test_compat_stream_success_settles_actual_usage_once(gateway_client, gateway_http, created_test_user, path, body):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    gateway_http["handler"] = lambda request: httpx.Response(
        200,
        content=_usage_sse(prompt=5, completion=3, total=999),
        headers={"Content-Type": "text/event-stream"},
        request=request,
    )

    response = gateway_client.post(path, json={**body, "stream": True})

    assert response.status_code == 200, response.text
    _assert_settled(clerk_id, response.headers["X-Skiplec-Call-Id"], 5, 3, 1000.0)


@pytest.mark.parametrize(("path", "body"), COMPAT_ENDPOINTS)
@pytest.mark.parametrize("stream", [False, True])
def test_compat_rejects_balance_below_reserved_output_budget(
    gateway_client, gateway_http, created_test_user, path, body, stream
):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 0.0001)
    called = False
    limit_field = "max_output_tokens" if path.endswith("/responses") else "max_tokens"

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200, json=_completion(), request=request)

    gateway_http["handler"] = handler
    response = gateway_client.post(path, json={**body, limit_field: 5000, "stream": stream})

    assert response.status_code == 402, response.text
    payload = response.json()
    assert payload["error"]["code"] == "insufficient_balance"
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]
    assert called is False
    assert _ledger(clerk_id) == []
    assert _balance(clerk_id) == 0.0001


@pytest.mark.parametrize(("path", "body"), COMPAT_ENDPOINTS[:1])
def test_compat_concurrent_calls_reserve_output_budget(gateway_client, gateway_http, created_test_user, path, body):
    clerk_id = _clerk_id(created_test_user)
    # 5000 output tokens hold about 0.3 credits: enough for one call, not for two.
    _set_balance(clerk_id, 0.45)
    limit_field = "max_output_tokens" if path.endswith("/responses") else "max_tokens"
    start = threading.Barrier(2)
    rejected = threading.Event()
    lock = threading.Lock()
    upstream_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal upstream_calls
        with lock:
            upstream_calls += 1
        # Hold the admitted call open until the other one has been refused.
        rejected.wait(timeout=1.0)
        return httpx.Response(200, json=_completion(), request=request)

    gateway_http["handler"] = handler
    request_body = {**body, limit_field: 5000}

    def send():
        start.wait()
        response = gateway_client.post(path, json=request_body)
        if response.status_code == 402:
            rejected.set()
        return response

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = [future.result() for future in [pool.submit(send) for _ in range(2)]]

    statuses = sorted(response.status_code for response in responses)
    assert statuses == [200, 402], [response.text for response in responses]
    assert upstream_calls == 1
    rows = _ledger(clerk_id)
    assert [row.transaction_type for row in rows] == ["gateway_compat"]
    assert _balance(clerk_id) == pytest.approx(0.45 - _cost(4, 2))


@pytest.mark.parametrize("stream", [False, True])
def test_compat_billing_failure_keeps_the_hold_and_reports_the_call(
    gateway_client, gateway_http, created_test_user, monkeypatch, stream
):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    gateway_http["handler"] = lambda request: (
        httpx.Response(200, content=_usage_sse(), headers={"Content-Type": "text/event-stream"}, request=request)
        if stream
        else httpx.Response(200, json=_completion(), request=request)
    )

    def fail(*args, **kwargs):
        raise RuntimeError("ledger unavailable")

    monkeypatch.setattr(TokenService, "record_usage", fail)
    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={"model": MODEL, "stream": stream, "messages": [{"role": "user", "content": "hi"}]},
    )

    call_id = response.headers["X-Skiplec-Call-Id"]
    if stream:
        payloads = [
            json.loads(line[6:])
            for line in response.text.splitlines()
            if line.startswith("data: ") and line != "data: [DONE]"
        ]
        errors = [payload["error"] for payload in payloads if "error" in payload]
    else:
        assert response.status_code == 502
        errors = [response.json()["error"]]
    assert [(error["code"], error["call_id"]) for error in errors] == [("billing_error", call_id)]
    assert "ledger unavailable" not in response.text
    rows = _ledger(clerk_id)
    assert [row.transaction_type for row in rows] == ["gateway_compat_reserve"]
    assert _balance(clerk_id) == pytest.approx(1000.0 + float(rows[0].amount))
    assert _events(clerk_id) == []


def test_compat_reserve_backend_failure_answers_503_before_upstream(
    gateway_client, gateway_http, created_test_user, monkeypatch
):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200, json=_completion(), request=request)

    gateway_http["handler"] = handler
    monkeypatch.setattr(
        TokenService,
        "reserve",
        lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("ledger unavailable")),
    )

    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={"model": MODEL, "messages": [{"role": "user", "content": "hi"}]},
    )

    assert response.status_code == 503
    payload = response.json()
    assert payload["error"]["code"] == "gateway_error"
    assert response.headers["X-Skiplec-Call-Id"] == payload["error"]["call_id"]
    assert called is False
    assert _ledger(clerk_id) == []
    assert _balance(clerk_id) == 1000.0


def test_self_hosted_compat_call_records_usage_without_charging(
    gateway_client, gateway_http, created_test_user, monkeypatch
):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, -2.0)
    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setattr(gateway_routes, "prepare_chat", lambda *args, **kwargs: _prepared(clerk_id))
    gateway_http["handler"] = lambda request: httpx.Response(200, json=_completion(), request=request)

    response = gateway_client.post(
        "/api/gateway/v1/chat/completions",
        json={"model": MODEL, "messages": [{"role": "user", "content": "hi"}]},
    )

    assert response.status_code == 200
    assert _ledger(clerk_id) == []
    assert _balance(clerk_id) == -2.0
    assert [(event.input_tokens, event.output_tokens, float(event.amount)) for event in _events(clerk_id)] == [
        (4, 2, 0.0)
    ]


@pytest.mark.parametrize(("path", "body"), COMPAT_ENDPOINTS[:1])
def test_platform_max_output_tokens_caps_compat_calls(
    gateway_client, gateway_http, configured_platform_provider, path, body
):
    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        assert row is not None
        row.max_output_tokens = 12
        session.add(row)
        session.commit()
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json=_completion(), request=request)

    gateway_http["handler"] = handler

    limit_field = "max_output_tokens" if path.endswith("/responses") else "max_tokens"
    larger = gateway_client.post(path, json={**body, limit_field: 999})
    assert larger.status_code == 200, larger.text
    assert json.loads(captured[0].content)["max_tokens"] == 12

    omitted_body = {key: value for key, value in body.items() if key not in {"max_tokens", "max_output_tokens"}}
    omitted = gateway_client.post(path, json=omitted_body)
    assert omitted.status_code == 200, omitted.text
    assert json.loads(captured[1].content)["max_tokens"] == 12

    smaller = gateway_client.post(path, json={**body, limit_field: 5})
    assert smaller.status_code == 200, smaller.text
    assert json.loads(captured[2].content)["max_tokens"] == 5


# ---------------------------------------------------------------------------
# Stream close, missing usage and upstream failures.
# ---------------------------------------------------------------------------

_PARTIAL = [{"type": "text", "text": "partial"}, {"type": "text", "text": "second"}, {"type": "done"}]


def _route_stream(protocol: str, prepared: PreparedChat, call_id: str, *, max_tokens: int = 32, messages=None):
    """One route generator together with its hold, as the route handler builds them."""
    messages = messages or [{"role": "user", "content": "hi"}]
    if protocol == "openai":
        parsed = gateway_routes.parse_chat_request(
            {"model": MODEL, "stream": True, "max_tokens": max_tokens, "messages": messages}
        )
        build = partial(gateway_routes._openai_stream, prepared, parsed, max_tokens, call_id)
    elif protocol == "anthropic":
        parsed = gateway_routes.parse_anthropic_request(
            {"model": MODEL, "stream": True, "max_tokens": max_tokens, "messages": messages}
        )
        build = partial(gateway_routes._anthropic_stream, prepared, parsed, max_tokens, call_id)
    else:
        parsed = gateway_routes.parse_responses_request({"model": MODEL, "stream": True, "input": "hi"})
        build = partial(
            gateway_routes._responses_stream, prepared, parsed, parsed.tools, max_tokens, parsed.model, call_id
        )
    state = billing.begin_compat_billing(prepared, parsed.messages, parsed.tools, call_id, max_tokens=max_tokens)
    return build(state), parsed


async def _read_until(generator, marker: str) -> None:
    async for chunk in generator:
        if marker in chunk:
            break
    await generator.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("protocol", ["openai", "anthropic", "responses"])
async def test_client_disconnect_settles_emitted_output(created_test_user, monkeypatch, protocol):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 100.0)
    _script_upstream(monkeypatch, _PARTIAL)
    call_id = f"call_close_{protocol}"
    generator, parsed = _route_stream(protocol, _prepared(clerk_id), call_id)

    await _read_until(generator, "partial")

    prompt = billing.estimate_prompt_tokens(parsed.messages, parsed.tools)
    event = _assert_settled(clerk_id, call_id, prompt, 2, 100.0)
    assert (event.status, event.estimated) == ("cancelled", True)


@pytest.mark.asyncio
@pytest.mark.parametrize("protocol", ["anthropic", "responses"])
async def test_disconnect_before_the_upstream_request_releases_the_hold(created_test_user, monkeypatch, protocol):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 100.0)
    _script_upstream(monkeypatch, _PARTIAL)
    generator, _parsed = _route_stream(protocol, _prepared(clerk_id), f"call_early_{protocol}")

    assert await anext(generator)
    await generator.aclose()

    assert _ledger(clerk_id) == []
    assert _events(clerk_id) == []
    assert _balance(clerk_id) == 100.0


def _sse_without_usage() -> bytes:
    return _sse(
        {"choices": [{"delta": {"content": "ok"}}]},
        {"choices": [{"delta": {}, "finish_reason": "stop"}]},
        "[DONE]",
    )


@pytest.mark.parametrize(("path", "body"), COMPAT_ENDPOINTS)
def test_compat_stream_missing_usage_settles_estimate(gateway_client, gateway_http, created_test_user, path, body):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 100.0)
    gateway_http["handler"] = lambda request: httpx.Response(
        200, content=_sse_without_usage(), headers={"Content-Type": "text/event-stream"}, request=request
    )

    response = gateway_client.post(path, json={**body, "stream": True})

    assert response.status_code == 200, response.text
    [event] = _events(clerk_id)
    assert event.estimated is True
    assert event.input_tokens > 0
    _assert_settled(clerk_id, response.headers["X-Skiplec-Call-Id"], event.input_tokens, 1, 100.0)


@pytest.mark.parametrize(("path", "body"), COMPAT_ENDPOINTS)
@pytest.mark.parametrize("failure", ["cut", "timeout"])
def test_compat_stream_broken_midway_settles_emitted_output(
    gateway_client, gateway_http, created_test_user, path, body, failure
):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 100.0)

    def handler(request: httpx.Request) -> httpx.Response:
        class _BrokenStream(httpx.SyncByteStream):
            def __iter__(self):
                yield _sse({"choices": [{"delta": {"content": "partial"}}]})
                if failure == "timeout":
                    raise httpx.ReadTimeout("read timed out", request=request)

        return httpx.Response(
            200, stream=_BrokenStream(), headers={"Content-Type": "text/event-stream"}, request=request
        )

    gateway_http["handler"] = handler
    response = gateway_client.post(path, json={**body, "stream": True})

    assert response.status_code == 200, response.text
    assert "partial" in response.text
    [event] = _events(clerk_id)
    assert event.status == "interrupted"
    _assert_settled(
        clerk_id,
        response.headers["X-Skiplec-Call-Id"],
        event.input_tokens,
        billing.estimate_output_tokens(len("partial")),
        100.0,
    )


@pytest.mark.parametrize(("path", "body"), COMPAT_ENDPOINTS)
def test_compat_non_stream_missing_usage_settles_estimate(
    gateway_client, gateway_http, created_test_user, path, body
):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 100.0)
    payload = _completion()
    del payload["usage"]
    gateway_http["handler"] = lambda request: httpx.Response(200, json=payload, request=request)

    response = gateway_client.post(path, json=body)

    assert response.status_code == 200, response.text
    [event] = _events(clerk_id)
    assert event.estimated is True
    # An HTTP client is its own agent harness: only the Endpoint is known.
    assert (event.provider, event.endpoint) == ("", "builtin")
    _assert_settled(clerk_id, response.headers["X-Skiplec-Call-Id"], event.input_tokens, 2, 100.0)


@pytest.mark.parametrize(("path", "body"), COMPAT_ENDPOINTS)
@pytest.mark.parametrize("stream", [False, True])
def test_compat_upstream_error_is_recorded_as_failed_and_free(
    gateway_client, gateway_http, created_test_user, path, body, stream
):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 100.0)
    gateway_http["handler"] = lambda request: httpx.Response(
        503, json={"error": {"message": "overloaded"}}, request=request
    )

    response = gateway_client.post(path, json={**body, "stream": stream})

    assert response.status_code == (200 if stream else 502), response.text
    assert [(event.status, event.input_tokens, float(event.amount)) for event in _events(clerk_id)] == [
        ("failed", 0, 0.0)
    ]
    assert _ledger(clerk_id) == []
    assert _balance(clerk_id) == 100.0


# ---------------------------------------------------------------------------
# Hold lifecycle: retry, expired reclaim, partial usage and sizing.
# ---------------------------------------------------------------------------


def _age(ledger_keys: list[str], now: datetime) -> None:
    aged = (now - timedelta(seconds=billing.GATEWAY_COMPAT_RESERVATION_TTL_SECONDS + 60)).replace(tzinfo=None)
    with Session(engine) as session:
        for key in ledger_keys:
            row = session.exec(select(TokenTransaction).where(TokenTransaction.idempotency_key == key)).one()
            row.created_at = aged
            session.add(row)
        session.commit()


def test_compat_settle_reports_two_ledger_failures_in_a_row_and_can_run_again(created_test_user, monkeypatch):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    messages = [{"role": "user", "content": "hi"}]
    state = billing.begin_compat_billing(_prepared(clerk_id), messages, None, "call_retry", max_tokens=5000)
    state.started = True

    [hold] = _ledger(clerk_id)
    assert hold.transaction_type == "gateway_compat_reserve"
    assert hold.extra_metadata["prompt_tokens"] == billing.prompt_reservation_tokens(messages)
    held = -float(hold.amount)
    assert held == pytest.approx(
        float(billing.reservation_amount(MODEL, billing.prompt_reservation_tokens(messages), 5000))
    )
    assert _balance(clerk_id) == pytest.approx(1000.0 - held)

    real_record = TokenService.record_usage
    attempts = {"count": 0}

    def flaky(self, *args, **kwargs):
        attempts["count"] += 1
        if attempts["count"] <= 2:
            raise RuntimeError("ledger unavailable")
        return real_record(self, *args, **kwargs)

    monkeypatch.setattr(TokenService, "record_usage", flaky)
    usage = {"prompt_tokens": 4, "completion_tokens": 2}

    with pytest.raises(GatewayBillingError):
        state.settle(usage, 0)
    assert state.recorded is False
    assert [row.transaction_type for row in _ledger(clerk_id)] == ["gateway_compat_reserve"]

    state.settle(usage, 0)
    state.settle(usage, 0)

    assert state.recorded is True
    assert attempts["count"] == 3
    _assert_settled(clerk_id, "call_retry", 4, 2, 1000.0)


class _FlakyLedger:
    """Faults to inject into either ledger backend.

    ``fault`` fails one commit, before it lands or after it did but before the caller hears.
    ``race`` runs once, just before the next writer locks an account row.
    """

    def __init__(self, fault: str = "") -> None:
        self.fault = fault
        self.armed = False
        self.hits = 0
        self.race: Callable[[], object] | None = None

    def before_lock(self) -> None:
        race, self.race = self.race, None
        if race is not None:
            race()

    def commit(self, commit) -> None:
        fire = self.armed and not self.hits
        if fire:
            self.hits += 1
        if not (fire and self.fault == "before_commit"):
            commit()
        if fire:
            raise RuntimeError("database connection lost")


def _sqlalchemy_ledger(monkeypatch, clerk_id: str, ledger: _FlakyLedger):
    class FlakySession(Session):
        def commit(self) -> None:
            ledger.commit(super().commit)

        def exec(self, statement, *args, **kwargs):
            if getattr(statement, "_for_update_arg", None) is not None:
                ledger.before_lock()
            return super().exec(statement, *args, **kwargs)

    monkeypatch.setattr(token_service_module, "Session", FlakySession)
    _set_balance(clerk_id, 1000.0)

    def books():
        rows = [(row.transaction_type, float(row.amount)) for row in _ledger(clerk_id)]
        return _balance(clerk_id), rows, [float(event.amount) for event in _events(clerk_id)]

    yield books


def _data_api_ledger(monkeypatch, clerk_id: str, ledger: _FlakyLedger):
    with engine.begin() as conn:
        for statement in (CREATE_USERS_SQL, CREATE_TRANSACTIONS_SQL, USAGE_EVENTS_SQL):
            conn.execute(text(statement))
        _insert_aurora_account(conn, clerk_id, [])
        conn.execute(text("UPDATE users SET balance = 1000"))

        class Transaction(_ConnTransaction):
            def query(self, sql, parameters=None):
                if sql == token_ledger._SELECT_BALANCE_SQL:
                    ledger.before_lock()
                return super().query(sql, parameters)

        class Database:
            @contextmanager
            def transaction(self):
                savepoint = conn.begin_nested()
                try:
                    yield Transaction(conn)
                    ledger.commit(savepoint.commit)
                finally:
                    if savepoint.is_active:
                        savepoint.rollback()

        monkeypatch.setattr(token_ledger, "_database", Database)
        monkeypatch.setattr(TokenService, "_is_data_api_runtime", staticmethod(lambda: True))
        monkeypatch.setattr(
            TokenService,
            "_data_api_balance",
            lambda self, _clerk_id: float(conn.execute(text("SELECT balance FROM users")).scalar_one()),
        )

        def books():
            balance, rows, events = _state(conn)
            return float(balance), [(row[1], float(row[2])) for row in rows], [float(event[2]) for event in events]

        yield books


@pytest.mark.parametrize("competitor", ["release", "reclaim"])
@pytest.mark.parametrize("backend", [_sqlalchemy_ledger, _data_api_ledger])
def test_a_release_that_loses_a_race_moves_no_money(created_test_user, monkeypatch, backend, competitor):
    clerk_id = _clerk_id(created_test_user)
    ledger = _FlakyLedger()
    later = datetime.now(timezone.utc) + timedelta(seconds=billing.GATEWAY_COMPAT_RESERVATION_TTL_SECONDS + 60)

    with contextmanager(backend)(monkeypatch, clerk_id, ledger) as books:
        messages = [{"role": "user", "content": "hi"}]
        state = billing.begin_compat_billing(_prepared(clerk_id), messages, None, f"call_{competitor}_race")
        ledger.race = {
            "release": lambda: TokenService().release(state.ledger_key),
            "reclaim": lambda: billing.reclaim_expired_compat_reservations(later),
        }[competitor]
        TokenService().release(state.ledger_key)
        assert ledger.race is None
        balance, rows, events = books()

    if competitor == "release":
        assert (balance, rows, events) == (pytest.approx(1000.0), [], [])
    else:
        [(kind, amount)] = rows
        assert (kind, events) == ("gateway_compat", [pytest.approx(-amount)])
        assert balance == pytest.approx(1000.0 + amount)


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("fault", ["before_commit", "lost_acknowledgement"])
@pytest.mark.parametrize("backend", [_sqlalchemy_ledger, _data_api_ledger])
def test_one_ledger_blip_charges_once_and_returns_the_reply(
    gateway_client, gateway_http, created_test_user, monkeypatch, backend, fault, stream
):
    clerk_id = _clerk_id(created_test_user)
    ledger = _FlakyLedger(fault)

    def upstream(request: httpx.Request) -> httpx.Response:
        ledger.armed = True  # the reservation is already written
        if stream:
            headers = {"Content-Type": "text/event-stream"}
            return httpx.Response(200, content=_usage_sse(), headers=headers, request=request)
        return httpx.Response(200, json=_completion(), request=request)

    gateway_http["handler"] = upstream

    with contextmanager(backend)(monkeypatch, clerk_id, ledger) as books:
        response = gateway_client.post(
            "/api/gateway/v1/chat/completions",
            json={"model": MODEL, "stream": stream, "messages": [{"role": "user", "content": "hi"}]},
        )
        balance, rows, events = books()

    assert ledger.hits == 1
    assert response.status_code == 200, response.text
    assert "billing_error" not in response.text
    assert "choices" in response.text
    cost = _cost(5, 3) if stream else _cost(4, 2)
    assert rows == [("gateway_compat", pytest.approx(-cost))]
    assert events == [pytest.approx(cost)]
    assert balance == pytest.approx(1000.0 - cost)


def test_reclaim_expired_reservations_settles_old_and_keeps_fresh(created_test_user):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    old_messages = [{"role": "user", "content": "old"}]
    fresh_messages = [{"role": "user", "content": "fresh"}]
    billing.begin_compat_billing(_prepared(clerk_id), old_messages, None, "call_old", max_tokens=5000)
    billing.begin_compat_billing(_prepared(clerk_id), fresh_messages, None, "call_fresh", max_tokens=5000)
    now = datetime.now(timezone.utc)
    _age(["gateway_compat:call_old"], now)

    assert billing.reclaim_expired_compat_reservations(now=now) >= 1

    rows = {row.idempotency_key: row for row in _ledger(clerk_id)}
    estimated = billing.estimate_prompt_tokens(old_messages)
    assert rows["gateway_compat:call_old"].transaction_type == "gateway_compat"
    assert float(rows["gateway_compat:call_old"].amount) == pytest.approx(-_cost(estimated))
    assert rows["gateway_compat:call_fresh"].transaction_type == "gateway_compat_reserve"
    held = -float(rows["gateway_compat:call_fresh"].amount)
    assert _balance(clerk_id) == pytest.approx(1000.0 - held - _cost(estimated))
    assert [(event.call_id, event.status, event.input_tokens) for event in _events(clerk_id)] == [
        ("call_old", "reclaimed", estimated)
    ]
    assert [(event.provider, event.endpoint) for event in _events(clerk_id)] == [("pi", "test-provider")]


@pytest.mark.asyncio
async def test_unstarted_stream_reservation_is_released_on_close(created_test_user, monkeypatch):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    generator, _parsed = _route_stream("openai", _prepared(clerk_id), "call_unstarted", max_tokens=5000)
    assert [row.transaction_type for row in _ledger(clerk_id)] == ["gateway_compat_reserve"]

    # A generator that never ran has no finally block; its hold waits for the reclaim.
    await generator.aclose()
    now = datetime.now(timezone.utc)
    _age(["gateway_compat:call_unstarted"], now)
    assert billing.reclaim_expired_compat_reservations(now=now) >= 1

    assert [event.status for event in _events(clerk_id)] == ["reclaimed"]
    assert _balance(clerk_id) == pytest.approx(1000.0 - float(_events(clerk_id)[0].amount))


def test_late_actual_settlement_after_reclaim_tops_up_the_difference(created_test_user):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    messages = [{"role": "user", "content": "slow stream"}]
    call_id = "call_late_actual"
    state = billing.begin_compat_billing(_prepared(clerk_id), messages, None, call_id, max_tokens=5000)
    state.started = True
    now = datetime.now(timezone.utc)
    _age([f"gateway_compat:{call_id}"], now)
    assert billing.reclaim_expired_compat_reservations(now=now) >= 1

    state.settle({"prompt_tokens": 10_000, "completion_tokens": 10_000}, 0)

    event = _assert_settled(clerk_id, call_id, 10_000, 10_000, 1000.0)
    assert event.status == "success"


def _data_api_runtime(monkeypatch) -> None:
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")


def _reservation(call_id: str, subject: str) -> Reservation:
    return Reservation(
        clerk_user_id=subject,
        ledger_key=f"gateway_compat:{call_id}",
        model=MODEL,
        metadata={"estimated_prompt_tokens": 12, "purpose": "gateway_compat", "provider": "builtin"},
    )


def test_reclaim_expired_reservations_uses_data_api_ledger(monkeypatch):
    from app.persistence import token_ledger

    _data_api_runtime(monkeypatch)
    captured: dict[str, dict] = {}
    now = datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc)

    def fake_list(**kwargs):
        captured["list"] = kwargs
        return [_reservation("call_old", "clerk_old")]

    def fake_record(**kwargs):
        captured["record"] = kwargs
        return kwargs["record"].amount

    monkeypatch.setattr(token_ledger, "list_expired_reservations", fake_list)
    monkeypatch.setattr(token_ledger, "record_usage", fake_record)

    assert billing.reclaim_expired_compat_reservations(now=now, limit=7) == 1

    assert captured["list"] == {
        "issuer": settings.CLERK_ISSUER,
        "cutoff": (now - timedelta(seconds=billing.GATEWAY_COMPAT_RESERVATION_TTL_SECONDS)).replace(tzinfo=None),
        "reserve_transaction_type": "gateway_compat_reserve",
        "limit": 7,
    }
    written = captured["record"]
    assert written["ledger_key"] == "gateway_compat:call_old"
    assert written["transaction_type"] == "gateway_compat"
    record = written["record"]
    assert (record.call_id, record.clerk_user_id, record.status) == ("call_old", "clerk_old", "reclaimed")
    assert (record.input_tokens, record.output_tokens, record.provider) == (12, 0, "builtin")
    assert record.amount == Decimal("0.000180")


def test_reclaim_keeps_settled_rows_and_raises_when_one_row_fails(created_test_user, monkeypatch):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    for call_id in ("call_reclaim_good", "call_reclaim_bad"):
        billing.begin_compat_billing(
            _prepared(clerk_id), [{"role": "user", "content": call_id}], None, call_id, max_tokens=5000
        )
    now = datetime.now(timezone.utc)
    _age(["gateway_compat:call_reclaim_good", "gateway_compat:call_reclaim_bad"], now)
    original = TokenService.record_usage

    def flaky(self, record, **kwargs):
        if record.call_id == "call_reclaim_bad":
            raise RuntimeError("ledger write failed")
        return original(self, record, **kwargs)

    monkeypatch.setattr(TokenService, "record_usage", flaky)

    with pytest.raises(RuntimeError, match="Failed to reclaim 1 expired reservation"):
        billing.reclaim_expired_compat_reservations(now=now)

    rows = {row.idempotency_key: row.transaction_type for row in _ledger(clerk_id)}
    assert rows == {
        "gateway_compat:call_reclaim_good": "gateway_compat",
        "gateway_compat:call_reclaim_bad": "gateway_compat_reserve",
    }


@pytest.mark.parametrize("first_row_fails", [False, True])
def test_reclaim_stops_between_rows_at_its_deadline(created_test_user, monkeypatch, first_row_fails):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    prepared = _prepared(clerk_id)
    now = datetime.now(timezone.utc)
    keys = ["gateway_compat:call_first", "gateway_compat:call_second"]
    for age_days, key in zip((2, 1), keys, strict=True):
        billing.begin_compat_billing(
            prepared, [{"role": "user", "content": "hi"}], None, key.split(":", 1)[1], max_tokens=5000
        )
        with Session(engine) as session:
            row = session.exec(select(TokenTransaction).where(TokenTransaction.idempotency_key == key)).one()
            row.created_at = (now - timedelta(days=age_days)).replace(tzinfo=None)
            session.add(row)
            session.commit()
    clock = SimpleNamespace(now=0.0)
    monkeypatch.setattr(billing, "time", SimpleNamespace(monotonic=lambda: clock.now))
    original = TokenService.record_usage

    def record_until_the_deadline(self, *args, **kwargs):
        clock.now = 10.0
        if first_row_fails:
            raise RuntimeError("ledger write failed")
        return original(self, *args, **kwargs)

    with monkeypatch.context() as patched:
        patched.setattr(TokenService, "record_usage", record_until_the_deadline)
        if first_row_fails:
            with pytest.raises(RuntimeError, match="Failed to reclaim 1 expired reservation"):
                billing.reclaim_expired_compat_reservations(now=now, deadline=10.0)
        else:
            assert billing.reclaim_expired_compat_reservations(now=now, deadline=10.0) == 1

    types = {row.idempotency_key: row.transaction_type for row in _ledger(clerk_id)}
    first = "gateway_compat_reserve" if first_row_fails else "gateway_compat"
    assert types == {keys[0]: first, keys[1]: "gateway_compat_reserve"}

    # Without a deadline, as the Celery task calls it, the run settles everything left.
    billing.reclaim_expired_compat_reservations(now=now)
    assert {row.transaction_type for row in _ledger(clerk_id)} == {"gateway_compat"}


def test_data_api_reclaim_keeps_settled_rows_and_raises_when_one_row_fails(monkeypatch):
    from app.persistence import token_ledger

    _data_api_runtime(monkeypatch)
    settled: list[str] = []

    def fake_record(**kwargs):
        if kwargs["ledger_key"] == "gateway_compat:call_reclaim_bad":
            raise token_ledger.TokenLedgerError("ledger write failed")
        settled.append(kwargs["ledger_key"])
        return kwargs["record"].amount

    monkeypatch.setattr(
        token_ledger,
        "list_expired_reservations",
        lambda **kwargs: [
            _reservation("call_reclaim_good", "clerk_good"),
            _reservation("call_reclaim_bad", "clerk_bad"),
        ],
    )
    monkeypatch.setattr(token_ledger, "record_usage", fake_record)

    with pytest.raises(RuntimeError, match="Failed to reclaim 1 expired reservation"):
        billing.reclaim_expired_compat_reservations(now=datetime(2026, 1, 2, tzinfo=timezone.utc), limit=7)

    assert settled == ["gateway_compat:call_reclaim_good"]


@pytest.mark.asyncio
@pytest.mark.parametrize("completion_tokens", [0, None])
@pytest.mark.parametrize("protocol", ["openai", "anthropic", "responses"])
async def test_stream_partial_usage_charges_emitted_output(
    created_test_user, monkeypatch, protocol, completion_tokens
):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 100.0)
    usage: dict = {"prompt_tokens": 9}
    if completion_tokens is not None:
        usage["completion_tokens"] = completion_tokens
    _script_upstream(monkeypatch, [{"type": "usage", "usage": usage}, *_PARTIAL])
    call_id = f"call_emit_{protocol}_{completion_tokens}"
    generator, _parsed = _route_stream(protocol, _prepared(clerk_id), call_id)

    await _read_until(generator, "partial")

    _assert_settled(clerk_id, call_id, 9, 2, 100.0)


@pytest.mark.parametrize(
    "part",
    [
        {"type": "image_url", "image_url": {"url": "data:image/png;base64," + "A" * 1_000_000}},
        {"type": "input_audio", "input_audio": {"data": "A" * 1_000_000, "format": "wav"}},
        {"type": "file", "file": {"file_data": "A" * 1_000_000}},
        {"type": "document", "source": {"type": "base64", "data": "A" * 1_000_000}},
    ],
)
def test_large_binary_part_reservation_uses_fixed_budget(part):
    messages = [{"role": "user", "content": [{"type": "text", "text": "describe"}, part]}]

    reserved = billing.prompt_reservation_tokens(messages)

    assert reserved < 10_000
    assert billing.estimate_prompt_tokens(messages) <= reserved


def test_chinese_prompt_reservation_covers_utf8_bytes():
    text = "汉" * 4000

    assert billing.prompt_reservation_tokens([{"role": "user", "content": text}]) >= len(text.encode("utf-8"))


@pytest.mark.asyncio
async def test_interrupted_stream_caps_completion_estimate_at_output_budget(created_test_user, monkeypatch):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 100.0)
    _script_upstream(monkeypatch, [{"type": "text", "text": "x" * 400}, {"type": "done"}])
    call_id = "call_cap_completion"
    generator, parsed = _route_stream("openai", _prepared(clerk_id), call_id, max_tokens=8)
    assert billing.estimate_output_tokens(400) > 8

    await anext(generator)
    await generator.aclose()

    _assert_settled(clerk_id, call_id, billing.estimate_prompt_tokens(parsed.messages, parsed.tools), 8, 100.0)


@pytest.mark.asyncio
@pytest.mark.parametrize("protocol", ["openai", "anthropic", "responses"])
async def test_stream_total_duration_limit_ends_stream_and_settles_emitted_output(
    created_test_user, monkeypatch, protocol
):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    upstream: dict = {}
    _script_upstream(
        monkeypatch,
        [{"type": "text", "text": "alpha"}, {"type": "text", "text": "beta"}, {"type": "done"}],
        upstream,
    )
    call_id = f"call_duration_limit_{protocol}"
    ticks = iter([0.0, 0.0, 0.0, billing.GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS + 1.0])
    monkeypatch.setattr(gateway_routes, "_monotonic", lambda: next(ticks, 10**9))
    generator, parsed = _route_stream(protocol, _prepared(clerk_id), call_id)

    chunks = [chunk async for chunk in generator]

    assert any("alpha" in chunk for chunk in chunks)
    assert not any("beta" in chunk for chunk in chunks)
    assert any("upstream_timeout" in chunk for chunk in chunks)
    if protocol in {"openai", "responses"}:
        assert chunks[-1].strip() == "data: [DONE]"
    assert upstream == {"deadline": billing.GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS, "closed": True}
    _assert_settled(
        clerk_id,
        call_id,
        billing.estimate_prompt_tokens(parsed.messages, parsed.tools),
        billing.estimate_output_tokens(len("alpha")),
        1000.0,
    )


@pytest.mark.asyncio
async def test_completed_stream_keeps_reported_completion_below_char_estimate(created_test_user, monkeypatch):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 1000.0)
    _script_upstream(
        monkeypatch,
        [
            {"type": "usage", "usage": {"prompt_tokens": 10, "completion_tokens": 1}},
            {"type": "text", "text": "abcdefghijklmnopqrstuvwxyz"},
            {"type": "done"},
        ],
    )
    generator, _parsed = _route_stream("openai", _prepared(clerk_id), "call_actual_low")

    chunks = [chunk async for chunk in generator]

    assert any("abcdefghijklmnopqrstuvwxyz" in chunk for chunk in chunks)
    _assert_settled(clerk_id, "call_actual_low", 10, 1, 1000.0)


def test_reservation_ttl_outlives_the_stream_duration_limit():
    assert billing.GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS == 840.0
    assert billing.GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS == (
        settings.GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS
    )
    assert billing.GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS < 900.0
    assert billing.GATEWAY_COMPAT_RESERVATION_TTL_SECONDS == 1800.0
    assert billing.GATEWAY_COMPAT_RESERVATION_TTL_SECONDS > (
        billing.GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS + 900.0
    )


def test_compat_messages_reports_each_input_token_once(gateway_client, gateway_http, created_test_user):
    _set_balance(_clerk_id(created_test_user), 1000.0)
    usage = {
        "prompt_tokens": 1100,
        "completion_tokens": 100,
        "cache_read_input_tokens": 200,
        "cache_creation_input_tokens": 100,
    }
    body = {"model": MODEL, "max_tokens": 512, "messages": [{"role": "user", "content": "hi"}]}
    gateway_http["handler"] = lambda request: httpx.Response(
        200, json={**_completion(), "usage": usage}, request=request
    )
    whole = gateway_client.post("/api/gateway/v1/messages", json=body)
    stream = _sse(
        {"choices": [{"delta": {"content": "hello"}}]},
        {"choices": [{"delta": {}, "finish_reason": "stop"}]},
        {"choices": [], "usage": usage},
        "[DONE]",
    )
    gateway_http["handler"] = lambda request: httpx.Response(
        200, content=stream, headers={"Content-Type": "text/event-stream"}, request=request
    )
    streamed = gateway_client.post("/api/gateway/v1/messages", json={**body, "stream": True})

    assert whole.status_code == 200, whole.text
    events = [json.loads(line[5:]) for line in streamed.text.splitlines() if line.startswith("data:")]
    reported = [whole.json()["usage"], next(e["usage"] for e in events if e["type"] == "message_delta")]
    keys = ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens")
    assert [tuple(u.get(key, 0) for key in keys) for u in reported] == [(800, 200, 100, 100)] * 2
