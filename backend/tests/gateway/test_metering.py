"""Gateway metering: pricing, one record per call, and what every outcome writes."""

from __future__ import annotations

import io
import json
import threading
import zipfile
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest
from sqlalchemy.exc import OperationalError
from sqlmodel import Session, select

from app.billing.token_service import TokenService
from app.billing.usage_record import Reservation
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, LLMProviderConfig, TokenTransaction, UsageEvent
from app.gateway import billing, core, endpoints, protocols, routes
from app.gateway.billing import CallAttribution, CallMeter, TokenUsage, token_usage
from app.gateway.capabilities import Capability
from app.gateway.core import PreparedChat
from app.gateway.errors import (
    GatewayAuthError,
    GatewayBillingError,
    GatewayNotFoundError,
    InsufficientBalanceError,
    ModelNotPricedError,
    UpstreamError,
    UpstreamStreamError,
    UpstreamTimeoutError,
)
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from tests.gateway.conftest import make_endpoint

MESSAGES = [{"role": "user", "content": "hi"}]
ATTRIBUTION = CallAttribution("note_generation", task_id="task-meter")


def _events(clerk_id: str) -> list[UsageEvent]:
    with Session(engine) as session:
        return list(
            session.exec(
                select(UsageEvent).where(UsageEvent.clerk_user_id == clerk_id).order_by(UsageEvent.created_at)
            ).all()
        )


def _ledger(clerk_id: str) -> list[TokenTransaction]:
    with Session(engine) as session:
        return list(session.exec(select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_id)).all())


def _balance(clerk_id: str) -> float:
    with Session(engine) as session:
        return float(session.get(AuthUser, clerk_id).token_balance)


def _set_balance(clerk_id: str, balance: float) -> None:
    with Session(engine) as session:
        user = session.get(AuthUser, clerk_id)
        user.token_balance = balance
        session.add(user)
        session.commit()


@pytest.fixture
def account(created_test_user):
    clerk_id = f"clerk_{created_test_user}"

    def clear() -> None:
        with Session(engine) as session:
            for model in (TokenTransaction, UsageEvent):
                for row in session.exec(select(model).where(model.clerk_user_id == clerk_id)).all():
                    session.delete(row)
            session.commit()

    clear()
    _set_balance(clerk_id, 100.0)
    yield clerk_id
    clear()


def _prepared(clerk_id: str, **endpoint) -> PreparedChat:
    return PreparedChat(
        endpoint=make_endpoint(**endpoint),
        capability=Capability.CHAT,
        clerk_user_id=clerk_id,
        attribution=ATTRIBUTION,
    )


def _completion(request: httpx.Request) -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "id": "chatcmpl-meter",
            "choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 1000, "completion_tokens": 100, "prompt_tokens_details": {"cached_tokens": 200}},
        },
        request=request,
    )


def _sse_response(*chunks, fail: Exception | None = None):
    def handler(request: httpx.Request) -> httpx.Response:
        class _Stream(httpx.SyncByteStream):
            def __iter__(self):
                for chunk in chunks:
                    data = chunk if isinstance(chunk, str) else json.dumps(chunk)
                    yield f"data: {data}\n\n".encode()
                if fail is not None:
                    raise fail

        return httpx.Response(200, stream=_Stream(), headers={"Content-Type": "text/event-stream"}, request=request)

    return handler


_TEXT = {"choices": [{"delta": {"content": "partial"}}]}
_FINISH = {"choices": [{"delta": {}, "finish_reason": "stop"}]}
_USAGE = {"choices": [], "usage": {"prompt_tokens": 1000, "completion_tokens": 100}}


@pytest.mark.parametrize(
    "usage",
    [
        {"prompt_tokens": 1000, "completion_tokens": 100, "cached_tokens": 200},
        {"input_tokens": 1000, "output_tokens": 100, "input_tokens_details": {"cached_tokens": 200}},
        {"input_tokens": 800, "output_tokens": 100, "cache_read_input_tokens": 200},
    ],
    ids=["chat", "responses", "anthropic"],
)
def test_cached_tokens_are_priced_at_the_cache_rate(monkeypatch, usage):
    monkeypatch.setattr(settings, "GATEWAY_PRICE_MARKUP", 1.0)

    assert billing.charge_for("claude-opus-5-5", token_usage(usage)) == Decimal("0.524000")


# ── Pricing ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "usage",
    [
        {
            "prompt_tokens": 1100,
            "completion_tokens": 100,
            "cache_read_input_tokens": 200,
            "cache_creation_input_tokens": 100,
        },
        {
            "input_tokens": 800,
            "output_tokens": 100,
            "cache_read_input_tokens": 200,
            "cache_creation_input_tokens": 100,
        },
        {
            "prompt_tokens": 1100,
            "completion_tokens": 100,
            "prompt_tokens_details": {"cached_tokens": 200, "cache_write_tokens": 100},
        },
        {
            "input_tokens": 1100,
            "output_tokens": 100,
            "input_tokens_details": {"cached_tokens": 200, "cache_write_tokens": 100},
        },
    ],
    ids=["cache-beside-prompt", "anthropic", "chat-details", "responses-details"],
)
def test_streamed_and_whole_completions_price_the_same_usage_alike(account, gateway_http, monkeypatch, usage):
    monkeypatch.setattr(settings, "GATEWAY_PRICE_MARKUP", 1.0)

    def whole(request: httpx.Request) -> httpx.Response:
        payload = {**_completion(request).json(), "usage": usage}
        return httpx.Response(200, json=payload, request=request)

    gateway_http["handler"] = whole
    _prepared(account, model="claude-opus-5-5").complete(MESSAGES)
    gateway_http["handler"] = _sse_response(_TEXT, _FINISH, {"choices": [], "usage": usage}, "[DONE]")
    list(_prepared(account, model="claude-opus-5-5").stream(MESSAGES))

    assert [
        (e.input_tokens, e.cache_read_tokens, e.cache_write_tokens, e.output_tokens, Decimal(str(e.amount)))
        for e in _events(account)
    ] == [(800, 200, 100, 100, Decimal("0.574"))] * 2


@pytest.mark.parametrize(
    ("content", "capability"),
    [
        ("plain text", "chat"),
        ([{"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}], "vision"),
    ],
    ids=["text", "image"],
)
def test_capability_records_what_the_messages_carry(account, gateway_http, content, capability):
    gateway_http["handler"] = _completion
    prepared = PreparedChat(
        endpoint=make_endpoint(),
        capability=Capability.VISION,
        clerk_user_id=account,
        attribution=ATTRIBUTION,
    )

    prepared.complete([{"role": "user", "content": content}])

    assert [event.capability for event in _events(account)] == [capability]


def test_markup_and_long_context_tier_apply(monkeypatch):
    monkeypatch.setattr(settings, "GATEWAY_PRICE_MARKUP", 2.0)
    assert billing.charge_for("claude-opus-5-5", TokenUsage(800, 100, 200)) == Decimal("1.048000")

    monkeypatch.setattr(settings, "GATEWAY_PRICE_MARKUP", 1.0)
    assert billing.charge_for("gemini-2.5-pro", TokenUsage(200_000, 0)) == Decimal("25.000000")
    assert billing.charge_for("gemini-2.5-pro", TokenUsage(200_001, 0)) == Decimal("50.000250")


def test_platform_endpoint_refuses_an_unpriced_model_before_upstream(
    account, configured_platform_provider, gateway_http, monkeypatch
):
    monkeypatch.setattr(endpoints, "validate_provider_base_url", lambda base_url, **kwargs: base_url)
    gateway_http["handler"] = lambda request: pytest.fail("upstream must not be called")
    unpriced = EndpointRuntimeConfig(
        endpoint_id="builtin",
        display_name="内置",
        driver="openai_chat",
        base_url="https://platform.example/v1",
        models_url="",
        api_key="k",
        default_model="made-up-model",
        model_ids=("made-up-model",),
        is_active=True,
    )

    with pytest.raises(ModelNotPricedError) as caught:
        core.prepare_chat_from_config(account, unpriced, "made-up-model", attribution=ATTRIBUTION)

    assert (caught.value.status_code, caught.value.code) == (400, "model_not_priced")
    assert _events(account) == []


def test_own_endpoint_runs_an_unpriced_model_for_free(account, gateway_http):
    gateway_http["handler"] = _completion

    _prepared(account, model="made-up-model").complete(MESSAGES)

    assert [(event.model, float(event.amount), event.output_tokens) for event in _events(account)] == [
        ("made-up-model", 0.0, 100)
    ]
    assert _ledger(account) == []


# ── One record per call ──────────────────────────────────────────────────


def _meter(clerk_id: str, call_id: str) -> CallMeter:
    return CallMeter(
        clerk_user_id=clerk_id,
        call_id=call_id,
        attribution=ATTRIBUTION,
        endpoint="builtin",
        capability="chat",
        model="claude-opus-5-5",
        messages=MESSAGES,
    )


def test_a_call_id_is_charged_once_across_repeated_and_concurrent_writes(account):
    usage = {"prompt_tokens": 1000, "completion_tokens": 100}
    meters = [_meter(account, "call_same") for _ in range(4)]
    start = threading.Barrier(len(meters))

    def record(meter: CallMeter) -> Decimal:
        start.wait()
        return meter.finish("success", usage)

    with ThreadPoolExecutor(max_workers=len(meters)) as pool:
        amounts = list(pool.map(record, meters))
    amounts.append(_meter(account, "call_same").finish("success", usage))

    assert amounts == [Decimal("0.600000")] * 5
    assert len(_events(account)) == 1
    assert [row.idempotency_key for row in _ledger(account)] == ["gateway:call_same"]
    assert _balance(account) == pytest.approx(99.4)


@pytest.fixture(params=["clerk", "local"])
def local_mode(request, monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", request.param)
    return request.param == "local"


@pytest.fixture
def waits(monkeypatch):
    delays = []
    monkeypatch.setattr(billing, "time", SimpleNamespace(monotonic=lambda: sum(delays), sleep=delays.append))
    return delays


@pytest.mark.parametrize("lost_ack", [False, True], ids=["before-commit", "lost-ack"])
def test_usage_recovers_after_outage(account, gateway_http, monkeypatch, local_mode, waits, lost_ack):
    gateway_http["handler"] = _completion
    record_usage = TokenService.record_usage
    attempts = []

    def flaky(self, record, **kwargs):
        attempts.append(sum(waits))
        if len(attempts) <= 6:
            if lost_ack:
                record_usage(self, record, **kwargs)
            raise OperationalError("COMMIT", {}, RuntimeError("connection lost"))
        return record_usage(self, record, **kwargs)

    monkeypatch.setattr(TokenService, "record_usage", flaky)
    payload = _prepared(account, model="claude-opus-5-5").complete(MESSAGES)

    assert payload["choices"][0]["message"]["content"] == "ok"
    assert [event.call_id for event in _events(account)] == [payload["call_id"]]
    assert len(_ledger(account)) == (0 if local_mode else 1)
    assert _balance(account) == pytest.approx(100 if local_mode else 99.476)
    assert attempts == [0, 0, 0.25, 0.75, 1.75, 3.75, 5.75]


@pytest.fixture
def outage(monkeypatch):
    def unavailable(*args, **kwargs):
        raise OperationalError("COMMIT", {}, RuntimeError("connection lost"))

    write = Mock(side_effect=unavailable)
    monkeypatch.setattr(TokenService, "record_usage", write)
    monkeypatch.setattr(billing, "logger", Mock())
    return write


@pytest.mark.parametrize("stream", [False, True])
def test_usage_outage_exhausts_one_budget_per_call(
    account, gateway_http, monkeypatch, local_mode, waits, outage, stream
):
    monkeypatch.setattr(billing, "USAGE_WRITE_WAIT_SECONDS", 4.0)
    prepared = _prepared(account, model="claude-opus-5-5")
    meter = billing.tracker_for_call(prepared, MESSAGES, None, "call_timeout")
    usage = {"prompt_tokens": 1100, "completion_tokens": 100, "cached_tokens": 200, "cache_write_tokens": 100}
    gateway_http["handler"] = (
        _sse_response(_TEXT, _FINISH, {"choices": [], "usage": usage}, "[DONE]")
        if stream
        else lambda request: httpx.Response(200, json={**_completion(request).json(), "usage": usage})
    )

    def call():
        if stream:
            return list(prepared.stream(MESSAGES, meter=meter, call_id=meter.call_id))[-1]["type"]
        return prepared.complete(MESSAGES, meter=meter, call_id=meter.call_id)["choices"][0]["message"]["content"]

    if local_mode:
        assert call() == ("done" if stream else "ok")
        assert meter.amount == 0
    else:
        with pytest.raises(GatewayBillingError) as caught:
            call()
        if not stream:
            assert isinstance(caught.value.__cause__, OperationalError)
    assert meter.recorded is local_mode
    routes._settle_stream_on_close(meter, usage, 0, stream_done=False)
    assert waits == [0.25, 0.5, 1, 2, 0.25]
    assert outage.call_count == 7, "cleanup wrote again after the last attempt"
    assert _events(account) == _ledger(account) == []
    for log, outcome in [(billing.logger.warning, "retry"), (billing.logger.error, "failure")]:
        log.assert_called_once()
        extra = log.call_args.kwargs["extra"]
        assert extra["event_action"] == "gateway_usage_record"
        assert extra["event_outcome"] == outcome
        assert extra["fields"] == {
            "call_id": meter.call_id,
            "clerk_user_id": account,
            "model": "claude-opus-5-5",
            "purpose": "note_generation",
            "plugin": "",
            "task_id": "task-meter",
            "provider": "pi",
            "endpoint": "test-provider",
            "capability": "chat",
            "status": "success",
            "unit": "tokens",
            "quantity": 1200,
            "input_tokens": 800,
            "output_tokens": 100,
            "cache_read_tokens": 200,
            "cache_write_tokens": 100,
            "estimated": False,
            "amount": 0 if local_mode else 0.574,
        }


@pytest.mark.parametrize("interrupt", [KeyboardInterrupt, SystemExit, RuntimeError])
def test_usage_wait_interruption_logs_and_propagates(local_mode, waits, outage, interrupt):
    error = interrupt()
    billing.time.sleep = Mock(side_effect=error)
    meter = _meter("user", "call_interrupted")
    with pytest.raises(interrupt) as caught:
        meter.finish("success", _USAGE["usage"])
    assert caught.value is error
    meter.fail("cancelled")
    assert not meter.recorded
    assert outage.call_count == 2
    billing.logger.error.assert_called_once()
    assert billing.logger.error.call_args.kwargs["extra"]["fields"]["call_id"] == meter.call_id


def test_cancel_during_stream_settlement_preserves_success(account, gateway_http, monkeypatch, local_mode, waits):
    gateway_http["handler"] = _sse_response(_TEXT, _FINISH, _USAGE, "[DONE]")
    prepared = _prepared(account, model="claude-opus-5-5")
    meter = billing.tracker_for_call(prepared, MESSAGES, None, "call_abandoned")
    record_usage = TokenService.record_usage
    waiting = threading.Event()
    resume = threading.Event()

    def flaky(self, record, **kwargs):
        if not waiting.is_set():
            raise OperationalError("COMMIT", {}, RuntimeError("connection lost"))
        return record_usage(self, record, **kwargs)

    def pause(delay):
        waiting.set()
        assert resume.wait(timeout=5)

    monkeypatch.setattr(TokenService, "record_usage", flaky)
    billing.time.sleep = pause
    with ThreadPoolExecutor(max_workers=1) as pool:
        stream = prepared.stream(MESSAGES, meter=meter, call_id=meter.call_id)
        result = pool.submit(list, stream)
        try:
            assert waiting.wait(timeout=5)
            meter.settle(None, stream_done=False)
        finally:
            resume.set()
        assert result.result()[-1]["type"] == "done"
    assert [(event.status, event.output_tokens) for event in _events(account)] == [("success", 100)]
    assert len(_ledger(account)) == (0 if local_mode else 1)


def test_expired_reservation_reclaim_skips_outage_wait(monkeypatch, waits, outage):
    hold = Reservation("user", "gateway_compat:expired", "claude-opus-5-5", {"estimated_prompt_tokens": 10})
    monkeypatch.setattr(TokenService, "list_expired_reservations", lambda *args, **kwargs: [hold])
    with pytest.raises(RuntimeError, match="Failed to reclaim 1 expired reservation"):
        billing.reclaim_expired_compat_reservations()
    assert outage.call_count == 2
    assert waits == []
    billing.logger.warning.assert_not_called()


# ── Outcomes ─────────────────────────────────────────────────────────────


def test_success_writes_one_event_and_one_matching_ledger_row(account, gateway_http):
    gateway_http["handler"] = _completion

    payload = _prepared(account, model="claude-opus-5-5").complete(MESSAGES)

    [event] = _events(account)
    assert event.call_id == payload["call_id"]
    assert (event.purpose, event.plugin, event.task_id) == ("note_generation", "", "task-meter")
    assert (event.provider, event.endpoint) == ("pi", "test-provider")
    assert (event.capability, event.status) == ("chat", "success")
    assert (event.input_tokens, event.cache_read_tokens, event.output_tokens) == (800, 200, 100)
    [row] = _ledger(account)
    assert (row.transaction_type, float(row.amount)) == ("note_generation", pytest.approx(-float(event.amount)))
    assert _balance(account) == pytest.approx(100.0 - 0.524)


@pytest.mark.parametrize(
    ("failure", "status", "billed"),
    [
        (httpx.Response(503, json={"error": {"message": "overloaded"}}), "failed", False),
        (httpx.ConnectError("refused"), "failed", False),
        (httpx.ReadTimeout("slow"), "interrupted", True),
    ],
    ids=["http-503", "connect", "read-timeout"],
)
def test_failed_calls_are_recorded_and_billed_only_when_upstream_worked(account, gateway_http, failure, status, billed):
    def handler(request: httpx.Request) -> httpx.Response:
        if isinstance(failure, Exception):
            raise failure
        return httpx.Response(failure.status_code, content=failure.content, request=request)

    gateway_http["handler"] = handler

    with pytest.raises((UpstreamError, UpstreamTimeoutError)):
        _prepared(account, model="claude-opus-5-5").complete(MESSAGES)

    [event] = _events(account)
    assert event.status == status
    assert (float(event.amount) > 0) is billed
    assert len(_ledger(account)) == (1 if billed else 0)


def test_stream_done_reports_the_amount_already_charged(account, gateway_http):
    gateway_http["handler"] = _sse_response(_TEXT, _FINISH, _USAGE, "[DONE]")
    seen: list[dict] = []

    for event in _prepared(account, model="claude-opus-5-5").stream(MESSAGES):
        if event["type"] == "done":
            # The record exists before the caller learns the stream ended.
            assert len(_events(account)) == 1
        seen.append(event)

    assert seen[-1]["amount"] == pytest.approx(0.6)
    assert _balance(account) == pytest.approx(99.4)


def test_stream_broken_midway_bills_the_emitted_output(account, gateway_http):
    gateway_http["handler"] = _sse_response(_TEXT)

    with pytest.raises(UpstreamStreamError):
        list(_prepared(account, model="claude-opus-5-5").stream(MESSAGES))

    [event] = _events(account)
    assert (event.status, event.estimated, event.output_tokens) == ("interrupted", True, 2)
    assert len(_ledger(account)) == 1


@pytest.mark.parametrize("how", ["disconnect", "task-cancelled"])
def test_abandoned_stream_is_recorded_as_cancelled(account, gateway_http, how):
    gateway_http["handler"] = _sse_response(_TEXT, _TEXT, _FINISH, _USAGE, "[DONE]")
    events = _prepared(account, model="claude-opus-5-5").stream(MESSAGES)
    assert next(events)["type"] == "text"

    if how == "disconnect":
        events.close()
    else:
        with pytest.raises(KeyboardInterrupt):
            events.throw(KeyboardInterrupt())

    [event] = _events(account)
    assert (event.status, event.output_tokens) == ("cancelled", 2)
    assert len(_ledger(account)) == 1


def test_cancelled_non_stream_call_is_recorded(account, gateway_http):
    def handler(request: httpx.Request) -> httpx.Response:
        raise KeyboardInterrupt

    gateway_http["handler"] = handler

    with pytest.raises(KeyboardInterrupt):
        _prepared(account, model="claude-opus-5-5").complete(MESSAGES)

    assert [event.status for event in _events(account)] == ["cancelled"]


def test_non_outage_failure_retries_once(account, gateway_http, monkeypatch, local_mode, waits):
    gateway_http["handler"] = _completion
    fail = Mock(side_effect=RuntimeError("invalid record"))
    monkeypatch.setattr(TokenService, "record_usage", fail)

    if local_mode:
        assert _prepared(account).complete(MESSAGES)["choices"][0]["message"]["content"] == "ok"
    else:
        with pytest.raises(GatewayBillingError):
            _prepared(account).complete(MESSAGES)
    assert fail.call_count == 2
    assert waits == []


# ── Balance gate, self-hosted edition, speech and documents ─────────────


def _stt_and_mineru(monkeypatch) -> None:
    config = EndpointRuntimeConfig(
        endpoint_id="builtin",
        display_name="内置",
        driver="openai_chat",
        base_url="https://platform.example/v1",
        models_url="",
        api_key="k",
        default_model="gpt-4o-mini",
        model_ids=("gpt-4o-mini",),
        is_active=True,
    )
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: config)
    monkeypatch.setattr(endpoints, "validate_provider_base_url", lambda base_url, **kwargs: base_url)
    monkeypatch.setattr(endpoints.settings, "MISTRAL_API_KEY", "mistral-key")
    monkeypatch.setattr(endpoints.settings, "MISTRAL_BASE_URL", "https://audio.example.com/v1")
    monkeypatch.setattr(endpoints.settings, "MINERU_API_TOKEN", "mineru-token")
    monkeypatch.setattr(endpoints.settings, "MINERU_API_BASE_URL", "https://mineru.example.com/api/v4")


def _mineru_result_zip(*, pages: int = 7) -> bytes:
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


def _calls(clerk_id: str, tmp_path):
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"wav")
    attribution = CallAttribution("recording_parse")
    return {
        "complete": lambda: _prepared(clerk_id).complete(MESSAGES),
        "stream": lambda: list(_prepared(clerk_id).stream(MESSAGES)),
        "stt": lambda: core.transcribe_audio(clerk_id, str(audio), attribution=attribution),
        "mineru-batch": lambda: core.mineru_batch_parse_pdf(
            clerk_id, b"%PDF-1.4", "paper.pdf", attribution=attribution
        ),
    }


@pytest.mark.parametrize("call", ["complete", "stream", "stt", "mineru-batch"])
def test_negative_balance_is_refused_before_anything_is_sent(account, gateway_http, monkeypatch, tmp_path, call):
    _stt_and_mineru(monkeypatch)
    _set_balance(account, -0.000001)
    gateway_http["handler"] = lambda request: pytest.fail("upstream must not be called")

    with pytest.raises(InsufficientBalanceError):
        _calls(account, tmp_path)[call]()

    assert _events(account) == []


def test_a_balance_of_exactly_zero_still_calls(account, gateway_http):
    _set_balance(account, 0.0)
    gateway_http["handler"] = _completion

    _prepared(account, model="claude-opus-5-5").complete(MESSAGES)

    assert _balance(account) == pytest.approx(-0.524)
    with pytest.raises(InsufficientBalanceError):
        _prepared(account).complete(MESSAGES)


def test_speech_and_documents_are_recorded_at_price_zero(account, gateway_http, monkeypatch, tmp_path):
    _stt_and_mineru(monkeypatch)

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/audio/transcriptions"):
            return httpx.Response(200, json={"text": "hello", "duration": 12.5}, request=request)
        if request.method == "POST" and path.endswith("/file-urls/batch"):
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
            return httpx.Response(200, request=request)
        if path.endswith("/extract-results/batch/batch-1"):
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
    calls = _calls(account, tmp_path)

    calls["stt"]()
    calls["mineru-batch"]()

    assert [
        (event.capability, event.unit, float(event.quantity), float(event.amount), event.status)
        for event in _events(account)
    ] == [("stt", "seconds", 12.5, 0.0, "success"), ("document_parse", "pages", 7.0, 0.0, "success")]
    assert _ledger(account) == []
    assert _balance(account) == 100.0


@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        ({"text": "x", "duration": 12.5}, 12.5),
        ({"text": "x", "usage": {"prompt_audio_seconds": 9}}, 9.0),
        ({"text": "x", "usage": {"seconds": 8}}, 8.0),
        ({"text": "x", "usage": {}}, 7.0),
    ],
)
def test_speech_usage_falls_back_to_reported_or_audio_seconds(
    account, gateway_http, monkeypatch, tmp_path, payload, expected
):
    _stt_and_mineru(monkeypatch)
    gateway_http["handler"] = lambda request: httpx.Response(200, json=payload, request=request)
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"wav")

    core.transcribe_audio(
        account,
        str(audio),
        attribution=CallAttribution("recording_parse"),
        audio_seconds=7.0,
    )

    (event,) = _events(account)
    assert (event.capability, event.unit, float(event.quantity)) == ("stt", "seconds", expected)


@pytest.fixture
def disabled_default_endpoint(account, store_endpoint, monkeypatch):
    from app.transcription.settings_service import TranscriptionSettings

    monkeypatch.setattr(settings, "APP_MODE", "local")
    store_endpoint(account, "openrouter", display_name="OpenRouter", is_active=True, enabled=False)
    store_endpoint(
        account,
        "whisper",
        display_name="My Whisper",
        base_url="https://audio.example.com/v1",
        api_key="whisper-key",
    )
    monkeypatch.setattr(
        endpoints,
        "read_settings",
        lambda _uid: TranscriptionSettings(endpoint_id="whisper", model="whisper-large-v3"),
    )
    monkeypatch.setattr(endpoints.settings, "MINERU_API_TOKEN", "mineru-token")
    monkeypatch.setattr(endpoints.settings, "MINERU_API_BASE_URL", "https://mineru.example.com/api/v4")
    yield account
    with Session(engine) as session:
        for row in session.exec(
            select(LLMProviderConfig).where(LLMProviderConfig.clerk_user_id == account)
        ).all():
            session.delete(row)
        session.commit()


def test_disabled_default_endpoint_keeps_stt_available(disabled_default_endpoint, gateway_http, tmp_path):
    user = disabled_default_endpoint
    requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"text": "hello", "duration": 12.5}, request=request)

    gateway_http["handler"] = handler
    endpoint = endpoints.resolve_stt_endpoint(user)
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"wav")

    result = core.transcribe_audio(user, str(audio), attribution=CallAttribution("recording_parse"))

    assert (endpoint.provider_id, endpoint.driver, endpoint.protocol) == (
        "whisper",
        "openai_audio",
        "openai_audio",
    )
    assert result["text"] == "hello"
    assert len(requests) == 1


def test_disabled_default_endpoint_keeps_mineru_available(disabled_default_endpoint):
    endpoint = endpoints.resolve_mineru_batch_endpoint(disabled_default_endpoint)

    assert (endpoint.provider_id, endpoint.api_key, endpoint.base_url) == (
        "mineru",
        "mineru-token",
        "https://mineru.example.com/api/v4",
    )


def test_disabled_default_endpoint_still_rejects_chat(disabled_default_endpoint):
    with pytest.raises(GatewayNotFoundError) as exc_info:
        endpoints.resolve_chat_endpoint(disabled_default_endpoint, None, "m")

    assert exc_info.value.status_code == 404
    assert "disabled" in str(exc_info.value)


@pytest.mark.parametrize(
    "resolve",
    [endpoints.resolve_stt_endpoint, endpoints.resolve_mineru_batch_endpoint],
    ids=["stt", "mineru"],
)
def test_disabled_default_endpoint_still_requires_identity(disabled_default_endpoint, resolve):
    with pytest.raises(GatewayAuthError):
        resolve("  ")


def test_self_hosted_edition_records_usage_and_never_writes_the_ledger(account, gateway_http, monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "local")
    _set_balance(account, -5.0)
    gateway_http["handler"] = _completion
    _prepared(account, model="claude-opus-5-5").complete(MESSAGES)
    gateway_http["handler"] = _sse_response(_TEXT, _FINISH, _USAGE, "[DONE]")
    list(_prepared(account, model="claude-opus-5-5").stream(MESSAGES))

    assert [(event.status, float(event.amount)) for event in _events(account)] == [("success", 0.0)] * 2
    assert _ledger(account) == []
    assert _balance(account) == -5.0


def test_a_rejected_request_shape_records_nothing(account, monkeypatch):
    def reject(*args, **kwargs):
        raise core.GatewayRequestError("unsupported content")

    monkeypatch.setattr(protocols, "openai_chat_complete", reject)

    with pytest.raises(core.GatewayRequestError):
        _prepared(account).complete(MESSAGES)

    assert _events(account) == []
