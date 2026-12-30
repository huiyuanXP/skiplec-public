"""Gateway reply outcomes: upstream errors inside 2xx replies, truncation, refusal and Responses request fields."""

from __future__ import annotations

import json
import math
from typing import Any

import httpx
import pytest

from app.billing.token_service import TokenService
from app.gateway import protocols
from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability
from app.gateway.core import PreparedChat
from app.gateway.endpoints import GatewayEndpoint
from app.gateway.errors import GatewayRequestError, UpstreamError
from tests.gateway.conftest import make_endpoint

MESSAGES = [{"role": "user", "content": "hello"}]


def _sse(*chunks: dict | str) -> bytes:
    return "".join(
        f"data: {chunk}\n\n" if isinstance(chunk, str) else f"data: {json.dumps(chunk)}\n\n" for chunk in chunks
    ).encode()


def _responses_endpoint() -> GatewayEndpoint:
    return make_endpoint(driver="openai_responses", protocol="openai_responses")


def _prepared(endpoint: GatewayEndpoint | None = None, capability: Capability = Capability.CHAT) -> PreparedChat:
    return PreparedChat(
        endpoint=endpoint or make_endpoint(),
        capability=capability,
        clerk_user_id="clerk_test",
        attribution=CallAttribution("chat"),
    )


class _CaptureLogger:
    def __init__(self) -> None:
        self.records: list[dict[str, Any]] = []

    def info(self, message: str, *args, **kwargs) -> None:
        self.records.append(kwargs.get("extra") or {})

    def error(self, message: str, *args, **kwargs) -> None:
        self.records.append(kwargs.get("extra") or {})

    def warning(self, message: str, *args, **kwargs) -> None:
        self.records.append(kwargs.get("extra") or {})


@pytest.fixture
def usage_records(monkeypatch):
    records: list[Any] = []

    def capture(self, record, **kwargs):
        records.append(record)
        return record.amount

    monkeypatch.setattr(TokenService, "get_account_balance", lambda self, clerk_user_id: None)
    monkeypatch.setattr(TokenService, "record_usage", capture)
    return records


def _only_record(records: list[Any]) -> Any:
    assert len(records) == 1
    return records[0]


def _chat_json_handler(chunks: list[httpx.Request], body: dict[str, Any]):
    def handler(request: httpx.Request) -> httpx.Response:
        chunks.append(request)
        return httpx.Response(200, json=body, request=request)

    return handler


def _sse_handler(chunks: list[httpx.Request], *events: dict | str):
    def handler(request: httpx.Request) -> httpx.Response:
        chunks.append(request)
        return httpx.Response(
            200, content=_sse(*events), headers={"Content-Type": "text/event-stream"}, request=request
        )

    return handler


# ── Chat Completions: errors inside HTTP 200 ─────────────────────────────


def test_chat_200_error_body_with_http_code_records_failed_zero_usage(
    gateway_http, usage_records, monkeypatch
):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests, {"error": {"code": 502, "message": "provider failed sk-secret-key-123456"}}
    )
    logger = _CaptureLogger()
    monkeypatch.setattr(protocols, "logger", logger)

    with pytest.raises(UpstreamError) as exc_info:
        _prepared().complete(MESSAGES)

    exc = exc_info.value
    assert exc.message == "Upstream returned an error"
    assert exc.upstream_status == 502
    assert "sk-secret-key" not in exc.message
    assert "sk-secret-key-123456" in (exc.detail or "")
    assert any(
        "sk-secret-key-123456" in record.get("fields", {}).get("detail", "") for record in logger.records
    )
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "failed"
    assert record.quantity == 0
    assert record.input_tokens == 0
    assert record.output_tokens == 0
    assert record.amount == 0


def test_chat_200_empty_error_object_records_interrupted_usage(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(requests, {"error": {}})

    with pytest.raises(UpstreamError) as exc_info:
        _prepared().complete(MESSAGES)

    assert exc_info.value.message == "Upstream returned an error"
    assert exc_info.value.upstream_status is None
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "interrupted"
    assert record.quantity > 0
    assert record.estimated is True


def test_chat_200_null_error_is_success(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests,
        {
            "error": None,
            "choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6},
        },
    )

    payload = _prepared().complete(MESSAGES)

    assert payload["choices"][0]["message"]["content"] == "ok"
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "success"
    assert (record.input_tokens, record.output_tokens) == (4, 2)


def test_chat_choice_error_records_failed_zero_usage(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests,
        {
            "choices": [
                {
                    "error": {"code": "429", "message": "rate limited"},
                    "message": {"role": "assistant", "content": ""},
                    "finish_reason": None,
                }
            ]
        },
    )

    with pytest.raises(UpstreamError) as exc_info:
        _prepared().complete(MESSAGES)

    assert exc_info.value.message == "Upstream returned an error"
    assert exc_info.value.upstream_status == 429
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "failed"
    assert record.quantity == 0
    assert record.amount == 0


def test_chat_error_with_output_and_usage_records_interrupted_with_reported_usage(
    gateway_http, usage_records
):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests,
        {
            "error": {"code": 500, "message": "stream aborted"},
            "choices": [{"message": {"role": "assistant", "content": "partial answer"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 4, "total_tokens": 14},
        },
    )

    with pytest.raises(UpstreamError) as exc_info:
        _prepared().complete(MESSAGES)

    assert exc_info.value.upstream_status is None
    assert exc_info.value.usage == {"prompt_tokens": 10, "completion_tokens": 4, "total_tokens": 14}
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "interrupted"
    assert (record.input_tokens, record.output_tokens) == (10, 4)
    assert record.estimated is False


def test_chat_error_with_usage_counts_keeps_reported_usage(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests,
        {
            "error": {"code": 502, "message": "stream aborted"},
            "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
        },
    )

    with pytest.raises(UpstreamError) as exc_info:
        _prepared().complete(MESSAGES)

    assert exc_info.value.upstream_status is None
    assert exc_info.value.usage == {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}
    assert exc_info.value.resend_is_safe is False
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "interrupted"
    assert (record.input_tokens, record.output_tokens) == (10, 2)
    assert record.estimated is False


def test_chat_error_with_zero_usage_counts_as_an_unbilled_failure(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests,
        {
            "error": {"code": 502, "message": "provider rejected"},
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        },
    )

    with pytest.raises(UpstreamError) as exc_info:
        _prepared().complete(MESSAGES)

    exc = exc_info.value
    assert exc.message == "Upstream returned an error"
    assert exc.upstream_status == 502
    assert exc.usage is None
    assert exc.resend_is_safe is True
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "failed"
    assert record.quantity == 0
    assert record.amount == 0


def test_chat_finish_reason_error_raises(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests, {"choices": [{"message": {"role": "assistant", "content": ""}, "finish_reason": "error"}]}
    )

    with pytest.raises(UpstreamError) as exc_info:
        _prepared().complete(MESSAGES)

    assert exc_info.value.message == "Upstream returned an error"
    assert exc_info.value.upstream_status is None
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "interrupted"
    assert record.quantity > 0
    assert record.estimated is True


def test_chat_stream_initial_error_chunk_records_failed_zero_usage(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _sse_handler(
        requests, {"error": {"code": 502, "message": "provider died"}}, "[DONE]"
    )

    with pytest.raises(UpstreamError) as exc_info:
        list(_prepared().stream(MESSAGES))

    assert exc_info.value.message == "Upstream stream error"
    assert exc_info.value.upstream_status == 502
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "failed"
    assert record.quantity == 0
    assert record.amount == 0


def test_chat_stream_mid_stream_error_after_text_records_interrupted_with_output(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _sse_handler(
        requests,
        {"choices": [{"delta": {"content": "half answer"}}]},
        {"error": {"code": 502, "message": "upstream died"}},
        "[DONE]",
    )
    stream = _prepared().stream(MESSAGES)

    with pytest.raises(UpstreamError) as exc_info:
        list(stream)

    assert exc_info.value.message == "Upstream stream error"
    assert exc_info.value.upstream_status is None
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "interrupted"
    assert record.output_tokens == math.ceil(len("half answer") / 4)
    assert record.quantity > 0
    assert record.estimated is True


def test_chat_stream_error_with_reported_usage_records_that_usage(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _sse_handler(
        requests,
        {"choices": [{"delta": {"content": "half answer"}}]},
        {
            "error": {"code": 502, "message": "upstream died"},
            "usage": {"prompt_tokens": 20, "completion_tokens": 5},
        },
        "[DONE]",
    )

    with pytest.raises(UpstreamError) as exc_info:
        list(_prepared().stream(MESSAGES))

    assert exc_info.value.upstream_status is None
    assert exc_info.value.usage == {"prompt_tokens": 20, "completion_tokens": 5, "total_tokens": 25}
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "interrupted"
    assert (record.input_tokens, record.output_tokens) == (20, 5)
    assert record.estimated is False


def test_chat_stream_error_with_zero_usage_counts_as_an_unbilled_failure(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _sse_handler(
        requests,
        {
            "error": {"code": 503, "message": "provider rejected"},
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        },
        "[DONE]",
    )

    with pytest.raises(UpstreamError) as exc_info:
        list(_prepared().stream(MESSAGES))

    exc = exc_info.value
    assert exc.message == "Upstream stream error"
    assert exc.upstream_status == 503
    assert exc.usage is None
    assert exc.resend_is_safe is True
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "failed"
    assert record.quantity == 0
    assert record.amount == 0


def test_chat_stream_finish_reason_error_raises(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _sse_handler(
        requests,
        {"choices": [{"delta": {"content": "part"}}]},
        {"choices": [{"delta": {}, "finish_reason": "error"}]},
        "[DONE]",
    )

    with pytest.raises(UpstreamError) as exc_info:
        list(_prepared().stream(MESSAGES))

    assert exc_info.value.message == "Upstream stream error"
    assert exc_info.value.upstream_status is None
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "interrupted"
    assert record.output_tokens == math.ceil(len("part") / 4)
    assert record.estimated is True


# ── Responses: incomplete, refusal, failed ───────────────────────────────


@pytest.mark.parametrize(
    ("reason", "finish"),
    [
        ("max_output_tokens", "length"),
        ("content_filter", "content_filter"),
        ("other_reason", "length"),
    ],
)
def test_responses_incomplete_maps_finish_reason_without_raising(gateway_http, usage_records, reason, finish):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests,
        {
            "status": "incomplete",
            "incomplete_details": {"reason": reason},
            "output": [{"type": "message", "content": [{"type": "output_text", "text": "half"}]}],
            "usage": {"input_tokens": 4, "output_tokens": 3},
        },
    )

    payload = _prepared(_responses_endpoint()).complete(MESSAGES)

    choice = payload["choices"][0]
    assert choice["finish_reason"] == finish
    assert choice["message"]["content"] == "half"
    assert payload["raw_response"]["status"] == "incomplete"
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "success"
    assert (record.input_tokens, record.output_tokens) == (4, 3)


def test_responses_incomplete_takes_priority_over_tool_calls(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests,
        {
            "status": "incomplete",
            "incomplete_details": {"reason": "max_output_tokens"},
            "output": [
                {"type": "function_call", "call_id": "tool_1", "name": "lookup", "arguments": '{"q":1}'}
            ],
        },
    )

    payload = _prepared(_responses_endpoint()).complete(MESSAGES)

    choice = payload["choices"][0]
    assert choice["finish_reason"] == "length"
    assert choice["message"]["tool_calls"][0]["function"]["name"] == "lookup"
    assert len(requests) == 1
    assert _only_record(usage_records).status == "success"


@pytest.mark.parametrize(
    ("reason", "finish"),
    [
        ("max_output_tokens", "length"),
        ("content_filter", "content_filter"),
    ],
)
def test_responses_stream_incomplete_event_is_terminal_with_usage(gateway_http, usage_records, reason, finish):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _sse_handler(
        requests,
        {"type": "response.output_text.delta", "delta": "half"},
        {
            "type": "response.incomplete",
            "response": {
                "status": "incomplete",
                "incomplete_details": {"reason": reason},
                "usage": {"input_tokens": 3, "output_tokens": 2},
            },
        },
        "[DONE]",
    )

    events = list(_prepared(_responses_endpoint()).stream(MESSAGES))

    assert [event["text"] for event in events if event["type"] == "text"] == ["half"]
    assert next(event for event in events if event["type"] == "finish")["finish_reason"] == finish
    assert events[-1]["type"] == "done"
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "success"
    assert (record.input_tokens, record.output_tokens) == (3, 2)


def test_responses_refusal_block_uses_message_refusal(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests,
        {
            "status": "completed",
            "output": [{"type": "message", "content": [{"type": "refusal", "refusal": "I cannot help"}]}],
            "usage": {"input_tokens": 2, "output_tokens": 3},
        },
    )

    payload = _prepared(_responses_endpoint()).complete(MESSAGES)

    choice = payload["choices"][0]
    assert choice["finish_reason"] == "refusal"
    assert choice["message"]["refusal"] == "I cannot help"
    assert choice["message"]["content"] is None
    assert len(requests) == 1
    assert _only_record(usage_records).status == "success"


def test_responses_stream_refusal_delta_marks_refusal(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _sse_handler(
        requests,
        {"type": "response.refusal.delta", "delta": "I cannot "},
        {"type": "response.refusal.delta", "delta": "help"},
        {
            "type": "response.completed",
            "response": {"status": "completed", "usage": {"input_tokens": 2, "output_tokens": 3}},
        },
        "[DONE]",
    )

    events = list(_prepared(_responses_endpoint()).stream(MESSAGES))

    assert [event["text"] for event in events if event["type"] == "refusal"] == ["I cannot ", "help"]
    assert [event for event in events if event["type"] == "text"] == []
    assert next(event for event in events if event["type"] == "finish")["finish_reason"] == "refusal"
    assert events[-1]["type"] == "done"
    assert len(requests) == 1
    assert _only_record(usage_records).status == "success"


def test_responses_failed_status_records_failed_zero_usage(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests, {"status": "failed", "error": {"code": 502, "message": "provider died"}}
    )

    with pytest.raises(UpstreamError) as exc_info:
        _prepared(_responses_endpoint()).complete(MESSAGES)

    assert exc_info.value.message == "Upstream returned an error"
    assert exc_info.value.upstream_status == 502
    assert "provider died" in (exc_info.value.detail or "")
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "failed"
    assert record.quantity == 0
    assert record.amount == 0


def test_responses_cancelled_status_with_output_records_interrupted_usage(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests,
        {
            "status": "cancelled",
            "output": [{"type": "message", "content": [{"type": "output_text", "text": "partial"}]}],
            "usage": {"input_tokens": 5, "output_tokens": 1},
        },
    )

    with pytest.raises(UpstreamError) as exc_info:
        _prepared(_responses_endpoint()).complete(MESSAGES)

    assert exc_info.value.upstream_status is None
    assert exc_info.value.usage == {"prompt_tokens": 5, "completion_tokens": 1, "total_tokens": 6}
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "interrupted"
    assert (record.input_tokens, record.output_tokens) == (5, 1)
    assert record.estimated is False


def test_responses_top_level_error_records_failed_zero_usage(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        requests, {"error": {"code": "503", "message": "overloaded"}, "output": []}
    )

    with pytest.raises(UpstreamError) as exc_info:
        _prepared(_responses_endpoint()).complete(MESSAGES)

    assert exc_info.value.upstream_status == 503
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "failed"
    assert record.quantity == 0


def test_responses_stream_failed_event_records_failed_zero_usage(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _sse_handler(
        requests,
        {"type": "response.failed", "response": {"status": "failed", "error": {"code": 502, "message": "bad"}}},
        "[DONE]",
    )

    with pytest.raises(UpstreamError) as exc_info:
        list(_prepared(_responses_endpoint()).stream(MESSAGES))

    assert exc_info.value.message == "Upstream stream error"
    assert exc_info.value.upstream_status == 502
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "failed"
    assert record.quantity == 0
    assert record.amount == 0


def test_responses_stream_failed_after_text_with_usage_records_interrupted_usage(gateway_http, usage_records):
    requests: list[httpx.Request] = []
    gateway_http["handler"] = _sse_handler(
        requests,
        {"type": "response.output_text.delta", "delta": "half"},
        {
            "type": "response.failed",
            "response": {
                "status": "failed",
                "error": {"code": 502, "message": "bad"},
                "usage": {"input_tokens": 7, "output_tokens": 2},
            },
        },
        "[DONE]",
    )

    with pytest.raises(UpstreamError) as exc_info:
        list(_prepared(_responses_endpoint()).stream(MESSAGES))

    assert exc_info.value.upstream_status is None
    assert len(requests) == 1
    record = _only_record(usage_records)
    assert record.status == "interrupted"
    assert (record.input_tokens, record.output_tokens) == (7, 2)
    assert record.estimated is False


# ── Responses request body mapping ───────────────────────────────────────


@pytest.mark.parametrize(
    ("response_format", "expected"),
    [
        (
            {
                "type": "json_schema",
                "json_schema": {
                    "name": "reply",
                    "schema": {"type": "object"},
                    "strict": True,
                    "description": "a reply",
                    "ignored": "value",
                },
            },
            {
                "type": "json_schema",
                "name": "reply",
                "schema": {"type": "object"},
                "strict": True,
                "description": "a reply",
            },
        ),
        (
            {"type": "json_schema", "json_schema": {"name": "reply", "schema": {"type": "object"}}},
            {"type": "json_schema", "name": "reply", "schema": {"type": "object"}},
        ),
        ({"type": "json_object"}, {"type": "json_object"}),
        ({"type": "text"}, {"type": "text"}),
    ],
    ids=["json-schema-all-fields", "json-schema-given-fields", "json-object", "text"],
)
def test_responses_payload_maps_response_format_into_text_format(response_format, expected):
    payload = protocols.responses_payload(
        _responses_endpoint(),
        MESSAGES,
        tools=None,
        max_tokens=None,
        temperature=0.7,
        extra={"response_format": response_format},
    )

    assert payload["text"] == {"format": expected}
    assert "response_format" not in payload


def test_responses_payload_keeps_explicit_text_format_and_other_text_keys():
    explicit = {"type": "json_schema", "name": "reply", "schema": {"type": "object"}}
    payload = protocols.responses_payload(
        _responses_endpoint(),
        MESSAGES,
        tools=None,
        max_tokens=None,
        temperature=0.7,
        extra={"text": {"format": explicit, "verbosity": "low"}},
    )

    assert payload["text"] == {"format": explicit, "verbosity": "low"}

    matching = protocols.responses_payload(
        _responses_endpoint(),
        MESSAGES,
        tools=None,
        max_tokens=None,
        temperature=0.7,
        extra={
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "reply", "schema": {"type": "object"}},
            },
            "text": {"format": explicit, "verbosity": "low"},
        },
    )

    assert matching["text"] == {"format": explicit, "verbosity": "low"}
    assert "response_format" not in matching


def test_responses_payload_rejects_conflicting_response_format_and_text_format():
    with pytest.raises(GatewayRequestError):
        protocols.responses_payload(
            _responses_endpoint(),
            MESSAGES,
            tools=None,
            max_tokens=None,
            temperature=0.7,
            extra={"response_format": {"type": "json_object"}, "text": {"format": {"type": "text"}}},
        )


@pytest.mark.parametrize(
    ("extra", "expected"),
    [
        ({"reasoning_effort": "high"}, {"effort": "high"}),
        ({"reasoning_effort": "high", "reasoning": {"summary": "auto"}}, {"summary": "auto", "effort": "high"}),
        ({"reasoning_effort": "high", "reasoning": {"effort": "low"}}, {"effort": "low"}),
    ],
    ids=["effort-only", "keeps-reasoning-keys", "explicit-effort-wins"],
)
def test_responses_payload_maps_reasoning_effort_into_reasoning(extra, expected):
    payload = protocols.responses_payload(
        _responses_endpoint(),
        MESSAGES,
        tools=None,
        max_tokens=None,
        temperature=0.7,
        extra=extra,
    )

    assert payload["reasoning"] == expected
    assert "reasoning_effort" not in payload


def test_responses_request_body_uses_mapped_fields(gateway_http, usage_records):
    captured: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        captured,
        {"status": "completed", "output_text": "ok", "usage": {"input_tokens": 1, "output_tokens": 1}},
    )

    _prepared(_responses_endpoint()).complete(
        MESSAGES,
        extra={
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "reply", "schema": {"type": "object"}, "strict": True},
            },
            "reasoning_effort": "high",
        },
    )

    body = json.loads(captured[0].content)
    assert body["text"] == {
        "format": {"type": "json_schema", "name": "reply", "schema": {"type": "object"}, "strict": True}
    }
    assert body["reasoning"] == {"effort": "high"}
    assert "response_format" not in body
    assert "reasoning_effort" not in body


def test_chat_request_body_keeps_response_format_and_reasoning_effort(gateway_http, usage_records):
    captured: list[httpx.Request] = []
    gateway_http["handler"] = _chat_json_handler(
        captured,
        {"choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]},
    )

    _prepared().complete(
        MESSAGES,
        extra={
            "response_format": {"type": "json_object"},
            "reasoning_effort": "high",
        },
    )

    body = json.loads(captured[0].content)
    assert body["response_format"] == {"type": "json_object"}
    assert body["reasoning_effort"] == "high"
    assert "text" not in body
    assert "reasoning" not in body
