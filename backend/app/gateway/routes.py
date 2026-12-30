"""OpenAI, Anthropic Messages, and Responses compatible gateway endpoints."""

from __future__ import annotations

import json
import threading
import time
from collections.abc import AsyncIterator, Generator
from typing import Any
from uuid import uuid4

import anyio
from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.types import Receive, Scope, Send

from app.auth.dependencies import CurrentUser, get_current_user
from app.chat.usage import sanitize_token_count
from app.shared.logger import get_logger

from .billing import (
    GATEWAY_COMPAT_ACTION,
    GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS,
    CallAttribution,
    CompatBilling,
    begin_compat_billing,
    event_output_chars,
    payload_output_chars,
    token_usage,
    tracker_for_call,
)
from .capabilities import Capability, messages_capability, require_messages_capability
from .core import PreparedChat, new_call_id, prepare_chat
from .errors import GatewayBillingError, GatewayError, GatewayRequestError, UpstreamTimeoutError
from .protocols import StreamAbort
from .requests import (
    ParsedChatRequest,
    ParsedResponsesRequest,
    parse_anthropic_request,
    parse_chat_request,
    parse_json_object,
    parse_responses_request,
    responses_tools_to_chat,
)

router = APIRouter(prefix="/api/gateway", tags=["gateway"])
logger = get_logger(__name__)
# An HTTP client brings its own agent harness, so no Provider is attributed.
_ATTRIBUTION = CallAttribution(GATEWAY_COMPAT_ACTION, provider="")


def _capability_from_request(raw: str | None, header_value: str | None, messages: list[dict[str, Any]]) -> Capability:
    selected = raw or header_value or ""
    if selected:
        try:
            return Capability(str(selected).strip().lower())
        except ValueError as exc:
            raise GatewayRequestError(f"Unknown capability: {selected}") from exc
    return messages_capability(messages)


def _provider_from_request(body_provider: str | None, request: Request) -> str | None:
    provider = body_provider or request.headers.get("X-Skiplec-Provider")
    return str(provider).strip() if provider else None


def _error_response(exc: GatewayError, call_id: str | None = None) -> JSONResponse:
    if not exc.call_id and call_id:
        exc.call_id = call_id
    headers = {"X-Skiplec-Call-Id": exc.call_id} if exc.call_id else None
    return JSONResponse(status_code=exc.status_code, content=exc.to_payload(), headers=headers)


def _monotonic() -> float:
    return time.monotonic()


def _stream_events_with_deadline(
    events: Any,
    deadline: float,
    call_id: str,
) -> Generator[dict[str, Any], None, None]:
    """Yield upstream events until the stream's total duration budget expires."""
    iterator = iter(events)
    try:
        while True:
            if _monotonic() >= deadline:
                raise UpstreamTimeoutError(
                    "Upstream stream exceeded the gateway duration limit",
                    call_id=call_id,
                )
            try:
                event = next(iterator)
            except StopIteration:
                return
            if _monotonic() >= deadline:
                raise UpstreamTimeoutError(
                    "Upstream stream exceeded the gateway duration limit",
                    call_id=call_id,
                )
            yield event
    finally:
        close = getattr(events, "close", None)
        if callable(close):
            close()


_STREAM_ENDED = object()


class _AsyncStreamBridge:
    """Iterate a synchronous upstream stream from the async gateway routes.

    Each read runs in a worker thread so the event loop stays responsive.
    Cancellation, errors and early close abort the bound upstream response so a
    blocked read returns and the upstream connection is released.
    """

    def __init__(self, stream: Any, abort: StreamAbort) -> None:
        self._stream = stream
        self._iterator = iter(stream)
        self._abort = abort
        self._close_lock = threading.Lock()

    def close(self) -> None:
        with self._close_lock:
            close = getattr(self._stream, "close", None)
            if not callable(close):
                return
            try:
                close()
            except ValueError:
                # next() is still running in its worker thread. abort() makes
                # that read return, and the worker closes the stream before
                # discarding its result.
                return
            except Exception:  # noqa: BLE001 - cleanup must not skip settlement
                logger.warning(
                    "Upstream stream close failed",
                    exc_info=True,
                    extra={
                        "event_domain": "llm",
                        "event_action": "upstream_stream_close",
                        "event_outcome": "failure",
                        "fields": {"call_id": self._abort.call_id or ""},
                    },
                )

    def _next(self) -> Any:
        if self._abort.aborted:
            self.close()
            return _STREAM_ENDED
        try:
            event = next(self._iterator)
        except StopIteration:
            return _STREAM_ENDED
        except BaseException:
            if self._abort.aborted:
                self.close()
                return _STREAM_ENDED
            raise
        if self._abort.aborted:
            self.close()
            return _STREAM_ENDED
        return event

    async def next(self) -> Any:
        try:
            return await anyio.to_thread.run_sync(self._next, abandon_on_cancel=True)
        except BaseException:
            self.abort()
            raise

    def abort(self) -> None:
        self._abort.abort()


class _GatewayStreamingResponse(StreamingResponse):
    """Close the stream generator when the response ends, including client disconnects."""

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            aclose = getattr(self.body_iterator, "aclose", None)
            if callable(aclose):
                with anyio.CancelScope(shield=True):
                    await aclose()


def _complete_compat(
    prepared: PreparedChat,
    billing: CompatBilling,
    *,
    messages: list[dict[str, Any]],
    max_tokens: int | None,
    temperature: float,
    tools: list[dict[str, Any]] | None,
    extra: dict[str, Any] | None,
    call_id: str,
) -> tuple[dict[str, Any] | None, GatewayError | None]:
    payload: dict[str, Any] | None = None
    error: GatewayError | None = None
    try:
        payload = prepared.complete(
            messages,
            max_tokens=max_tokens,
            temperature=temperature,
            tools=tools,
            extra=extra,
            call_id=call_id,
            meter=billing,
        )
    except GatewayError as exc:
        error = exc
    finally:
        try:
            billing.settle(
                payload.get("usage") if isinstance(payload, dict) else None,
                payload_output_chars(payload),
                stream_done=payload is not None and error is None,
            )
        except GatewayBillingError as exc:
            if error is None:
                error = exc
            else:
                logger.error(
                    "Gateway compatibility settlement failed after upstream error",
                    exc_info=True,
                    extra={
                        "event_domain": "billing",
                        "event_action": "gateway_compat_settle",
                        "event_outcome": "failure",
                        "fields": {"call_id": call_id},
                    },
                )
    return payload, error


def _settle_stream_on_close(billing: CompatBilling, usage: Any, output_chars: int, *, stream_done: bool) -> None:
    if billing.recorded:
        return
    try:
        billing.settle(usage, output_chars, stream_done=stream_done)
    except GatewayBillingError:
        logger.error(
            "Gateway compatibility settlement failed after stream closed",
            exc_info=True,
            extra={
                "event_domain": "billing",
                "event_action": "gateway_compat_settle",
                "event_outcome": "failure",
                "fields": {"call_id": billing.call_id},
            },
        )


async def _finish_stream(
    bridge: _AsyncStreamBridge | None,
    billing: CompatBilling,
    usage: Any,
    output_chars: int,
    *,
    upstream_finished: bool,
    stream_done: bool,
) -> None:
    if bridge is not None and not upstream_finished:
        bridge.abort()

    def close_and_settle() -> None:
        if bridge is not None:
            bridge.close()
        _settle_stream_on_close(billing, usage, output_chars, stream_done=stream_done)

    # Closing the generator can also write usage, even after the client disconnects.
    with anyio.CancelScope(shield=True):
        await anyio.to_thread.run_sync(close_and_settle)


def _sse(payload: dict[str, Any] | str) -> str:
    data = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
    return f"data: {data}\n\n"


def _openai_chunk(model: str, call_id: str, delta: dict[str, Any], finish_reason: str | None = None) -> dict[str, Any]:
    return {
        "id": call_id,
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
        "call_id": call_id,
    }


async def _openai_stream(
    prepared: PreparedChat,
    parsed: ParsedChatRequest,
    max_tokens: int | None,
    call_id: str,
    billing: CompatBilling | None = None,
) -> AsyncIterator[str]:
    billing = billing or tracker_for_call(
        prepared, parsed.messages, parsed.tools, call_id, max_tokens=max_tokens
    )
    usage: dict[str, Any] = {}
    output_chars = 0
    stream_done = False
    upstream_finished = False
    deadline = _monotonic() + GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS
    abort = StreamAbort(call_id)
    bridge: _AsyncStreamBridge | None = None
    try:
        bridge = _AsyncStreamBridge(
            _stream_events_with_deadline(
                prepared.stream(
                    parsed.messages,
                    max_tokens=max_tokens,
                    temperature=parsed.temperature,
                    tools=parsed.tools,
                    extra=parsed.extra or None,
                    deadline=deadline,
                    call_id=call_id,
                    abort=abort,
                    meter=billing,
                ),
                deadline,
                call_id,
            ),
            abort,
        )
        while True:
            event = await bridge.next()
            if event is _STREAM_ENDED:
                upstream_finished = True
                break
            event_type = event.get("type")
            output_chars += event_output_chars(event)
            if event_type == "text":
                yield _sse(_openai_chunk(prepared.model, call_id, {"content": event["text"]}))
            elif event_type == "tool_start":
                yield _sse(
                    _openai_chunk(
                        prepared.model,
                        call_id,
                        {
                            "tool_calls": [
                                {
                                    "index": event.get("index", 0),
                                    "id": event.get("id", ""),
                                    "type": "function",
                                    "function": {"name": event.get("name", ""), "arguments": ""},
                                }
                            ]
                        },
                    )
                )
            elif event_type == "tool_args":
                yield _sse(
                    _openai_chunk(
                        prepared.model,
                        call_id,
                        {
                            "tool_calls": [
                                {
                                    "index": event.get("index", 0),
                                    "function": {"arguments": event.get("delta", "")},
                                }
                            ]
                        },
                    )
                )
            elif event_type == "finish":
                yield _sse(_openai_chunk(prepared.model, call_id, {}, event.get("finish_reason", "stop")))
            elif event_type == "usage":
                usage = event.get("usage") or {}
                yield _sse(
                    {
                        "id": call_id,
                        "object": "chat.completion.chunk",
                        "created": int(time.time()),
                        "model": prepared.model,
                        "choices": [],
                        "usage": usage,
                        "call_id": call_id,
                    }
                )
            elif event_type == "done":
                stream_done = True
                billing.settle(usage, output_chars, stream_done=True)
                yield _sse("[DONE]")
    except GatewayError as exc:
        yield _sse({"error": {"code": exc.code, "message": exc.message, "call_id": call_id}})
        yield _sse("[DONE]")
    finally:
        await _finish_stream(
            bridge, billing, usage, output_chars, upstream_finished=upstream_finished, stream_done=stream_done
        )


@router.post("/v1/chat/completions")
async def gateway_chat_completions(
    request: Request,
    current_user: CurrentUser = Depends(get_current_user),
):
    call_id = new_call_id()
    try:
        parsed = parse_chat_request(parse_json_object(await request.body()))
        capability = _capability_from_request(
            parsed.capability, request.headers.get("X-Skiplec-Capability"), parsed.messages
        )
        require_messages_capability(capability, parsed.messages)
        prepared = prepare_chat(
            current_user.clerk_user_id,
            _provider_from_request(parsed.provider, request),
            parsed.model,
            capability,
            attribution=_ATTRIBUTION,
            call_id=call_id,
        )
        compat_billing = begin_compat_billing(
            prepared, parsed.messages, parsed.tools, call_id, max_tokens=parsed.max_tokens
        )
    except GatewayError as exc:
        return _error_response(exc, call_id)
    if parsed.stream:
        return _GatewayStreamingResponse(
            _openai_stream(prepared, parsed, parsed.max_tokens, call_id, compat_billing),
            media_type="text/event-stream",
            headers={"X-Skiplec-Call-Id": call_id, "Cache-Control": "no-cache"},
        )
    payload, error = await run_in_threadpool(
        _complete_compat,
        prepared,
        compat_billing,
        messages=parsed.messages,
        max_tokens=parsed.max_tokens,
        temperature=parsed.temperature,
        tools=parsed.tools,
        extra=parsed.extra or None,
        call_id=call_id,
    )
    if error is not None:
        return _error_response(error, call_id)
    assert payload is not None
    return JSONResponse(content=payload, headers={"X-Skiplec-Call-Id": payload["call_id"]})


def _anthropic_usage(usage: Any, call_id: str | None = None) -> dict[str, Any]:
    usage_dict = usage if isinstance(usage, dict) else {}
    tokens = token_usage(usage_dict)
    # The Messages shape counts cached tokens beside `input_tokens`, never inside it.
    output: dict[str, Any] = {
        "input_tokens": tokens.input_tokens,
        "output_tokens": tokens.output_tokens,
        "call_id": usage_dict.get("call_id") or call_id,
    }
    if tokens.cache_read_tokens:
        output["cache_read_input_tokens"] = tokens.cache_read_tokens
    if tokens.cache_write_tokens:
        output["cache_creation_input_tokens"] = tokens.cache_write_tokens
    return output


def _chat_to_anthropic(payload: dict[str, Any], model: str) -> dict[str, Any]:
    choice = (payload.get("choices") or [{}])[0]
    message = choice.get("message") or {}
    blocks: list[dict[str, Any]] = []
    content = message.get("content")
    if isinstance(content, str) and content:
        blocks.append({"type": "text", "text": content})
    for tool_call in message.get("tool_calls") or []:
        function = tool_call.get("function") or {}
        try:
            arguments = json.loads(function.get("arguments") or "{}")
        except json.JSONDecodeError:
            arguments = {"_raw": function.get("arguments")}
        blocks.append(
            {
                "type": "tool_use",
                "id": tool_call.get("id") or f"toolu_{uuid4().hex[:24]}",
                "name": function.get("name", ""),
                "input": arguments if isinstance(arguments, dict) else {"value": arguments},
            }
        )
    finish = choice.get("finish_reason")
    stop_reason = "tool_use" if message.get("tool_calls") else ("max_tokens" if finish in {"length", "max_tokens"} else "end_turn")
    return {
        "id": payload.get("id") or f"msg_{uuid4().hex[:24]}",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": blocks,
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": _anthropic_usage(payload.get("usage") or {}, payload.get("call_id")),
        "call_id": payload.get("call_id"),
    }


async def _anthropic_stream(
    prepared: PreparedChat,
    parsed: ParsedChatRequest,
    max_tokens: int | None,
    call_id: str,
    billing: CompatBilling | None = None,
) -> AsyncIterator[str]:
    billing = billing or tracker_for_call(
        prepared, parsed.messages, parsed.tools, call_id, max_tokens=max_tokens
    )

    def event(name: str, payload: dict[str, Any]) -> str:
        return f"event: {name}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"

    block_index = 0
    text_open = False
    open_blocks: list[int] = []
    tool_blocks: dict[int, int] = {}
    saw_tool = False
    usage_payload: dict[str, Any] = {}
    finish_reason: str | None = None
    output_chars = 0
    stream_done = False
    upstream_finished = False
    deadline = _monotonic() + GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS
    abort = StreamAbort(call_id)
    bridge: _AsyncStreamBridge | None = None
    try:
        yield event(
            "message_start",
            {
                "type": "message_start",
                "message": {
                    "id": call_id,
                    "type": "message",
                    "role": "assistant",
                    "model": prepared.model,
                    "content": [],
                    "stop_reason": None,
                    "usage": {"input_tokens": 0, "output_tokens": 0},
                },
            },
        )
        bridge = _AsyncStreamBridge(
            _stream_events_with_deadline(
                prepared.stream(
                    parsed.messages,
                    max_tokens=max_tokens,
                    temperature=parsed.temperature,
                    tools=parsed.tools,
                    extra=parsed.extra or None,
                    deadline=deadline,
                    call_id=call_id,
                    abort=abort,
                    meter=billing,
                ),
                deadline,
                call_id,
            ),
            abort,
        )
        while True:
            item = await bridge.next()
            if item is _STREAM_ENDED:
                upstream_finished = True
                break
            event_type = item.get("type")
            output_chars += event_output_chars(item)
            if event_type == "text":
                if not text_open:
                    yield event(
                        "content_block_start",
                        {"type": "content_block_start", "index": block_index, "content_block": {"type": "text", "text": ""}},
                    )
                    open_blocks.append(block_index)
                    text_open = True
                yield event(
                    "content_block_delta",
                    {"type": "content_block_delta", "index": block_index, "delta": {"type": "text_delta", "text": item["text"]}},
                )
            elif event_type == "tool_start":
                if text_open:
                    yield event("content_block_stop", {"type": "content_block_stop", "index": block_index})
                    if block_index in open_blocks:
                        open_blocks.remove(block_index)
                    block_index += 1
                    text_open = False
                tool_blocks[item.get("index", 0)] = block_index
                saw_tool = True
                yield event(
                    "content_block_start",
                    {
                        "type": "content_block_start",
                        "index": block_index,
                        "content_block": {
                            "type": "tool_use",
                            "id": item.get("id", ""),
                            "name": item.get("name", ""),
                            "input": {},
                        },
                    },
                )
                open_blocks.append(block_index)
                block_index += 1
            elif event_type == "tool_args":
                index = tool_blocks.get(item.get("index", 0))
                if index is not None:
                    yield event(
                        "content_block_delta",
                        {
                            "type": "content_block_delta",
                            "index": index,
                            "delta": {"type": "input_json_delta", "partial_json": item.get("delta", "")},
                        },
                    )
            elif event_type == "usage":
                usage_payload = item.get("usage") or {}
            elif event_type == "finish":
                finish_reason = str(item.get("finish_reason") or "")
            elif event_type == "done":
                for index in sorted(open_blocks):
                    yield event("content_block_stop", {"type": "content_block_stop", "index": index})
                open_blocks.clear()
                stream_done = True
                billing.settle(usage_payload, output_chars, stream_done=True)
                stop_reason = (
                    "tool_use"
                    if saw_tool
                    else ("max_tokens" if finish_reason in {"length", "max_tokens"} else "end_turn")
                )
                yield event(
                    "message_delta",
                    {
                        "type": "message_delta",
                        "delta": {"stop_reason": stop_reason, "stop_sequence": None},
                        "usage": _anthropic_usage(usage_payload, call_id),
                    },
                )
                yield event("message_stop", {"type": "message_stop", "call_id": call_id})
    except GatewayError as exc:
        yield event("error", {"type": "error", "error": {"type": exc.code, "message": exc.message, "call_id": call_id}})
    finally:
        await _finish_stream(
            bridge, billing, usage_payload, output_chars, upstream_finished=upstream_finished, stream_done=stream_done
        )


@router.post("/v1/messages")
async def gateway_anthropic_messages(
    request: Request,
    current_user: CurrentUser = Depends(get_current_user),
):
    call_id = new_call_id()
    try:
        parsed = parse_anthropic_request(parse_json_object(await request.body()))
        capability = _capability_from_request(
            parsed.capability, request.headers.get("X-Skiplec-Capability"), parsed.messages
        )
        require_messages_capability(capability, parsed.messages)
        prepared = prepare_chat(
            current_user.clerk_user_id,
            _provider_from_request(parsed.provider, request),
            parsed.model,
            capability,
            attribution=_ATTRIBUTION,
            call_id=call_id,
        )
        compat_billing = begin_compat_billing(
            prepared, parsed.messages, parsed.tools, call_id, max_tokens=parsed.max_tokens
        )
    except GatewayError as exc:
        return _error_response(exc, call_id)
    if parsed.stream:
        return _GatewayStreamingResponse(
            _anthropic_stream(prepared, parsed, parsed.max_tokens, call_id, compat_billing),
            media_type="text/event-stream",
            headers={"X-Skiplec-Call-Id": call_id, "Cache-Control": "no-cache"},
        )
    payload, error = await run_in_threadpool(
        _complete_compat,
        prepared,
        compat_billing,
        messages=parsed.messages,
        max_tokens=parsed.max_tokens,
        temperature=parsed.temperature,
        tools=parsed.tools,
        extra=parsed.extra or None,
        call_id=call_id,
    )
    if error is not None:
        return _error_response(error, call_id)
    assert payload is not None
    response = _chat_to_anthropic(payload, parsed.model)
    return JSONResponse(content=response, headers={"X-Skiplec-Call-Id": payload["call_id"]})


def _responses_usage(usage: Any, call_id: str | None = None) -> dict[str, Any]:
    usage_dict = usage if isinstance(usage, dict) else {}
    tokens = token_usage(usage_dict)
    total = sanitize_token_count(usage_dict.get("total_tokens"))
    if total <= 0:
        total = tokens.total_tokens
    return {
        "input_tokens": tokens.prompt_tokens,
        "output_tokens": tokens.output_tokens,
        "total_tokens": total,
        "call_id": usage_dict.get("call_id") or call_id,
    }


def _responses_output(payload: dict[str, Any], model: str) -> dict[str, Any]:
    choice = (payload.get("choices") or [{}])[0]
    message = choice.get("message") or {}
    output: list[dict[str, Any]] = []
    content = message.get("content")
    if isinstance(content, str) and content:
        output.append(
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": content}],
            }
        )
    for tool_call in message.get("tool_calls") or []:
        function = tool_call.get("function") or {}
        output.append(
            {
                "type": "function_call",
                "call_id": tool_call.get("id", ""),
                "name": function.get("name", ""),
                "arguments": function.get("arguments", "{}"),
            }
        )
    return {
        "id": payload.get("id") or f"resp_{uuid4().hex[:24]}",
        "object": "response",
        "status": "completed",
        "model": model,
        "output": output,
        "output_text": content if isinstance(content, str) else "",
        "usage": _responses_usage(payload.get("usage"), payload.get("call_id")),
        "call_id": payload.get("call_id"),
    }


async def _responses_stream(
    prepared: PreparedChat,
    parsed: ParsedResponsesRequest,
    tools: list[dict[str, Any]] | None,
    max_tokens: int | None,
    model: str,
    call_id: str,
    billing: CompatBilling | None = None,
) -> AsyncIterator[str]:
    """Translate normalized gateway stream events into Responses SSE events."""
    billing = billing or tracker_for_call(
        prepared, parsed.messages, tools, call_id, max_tokens=max_tokens
    )

    next_output_index = 0
    message_item: dict[str, Any] | None = None
    message_output_index = -1
    text_parts: list[str] = []
    tool_items: dict[int, dict[str, Any]] = {}
    usage: dict[str, Any] = {}
    output_chars = 0
    stream_done = False
    upstream_finished = False
    abort = StreamAbort(call_id)
    bridge: _AsyncStreamBridge | None = None

    def ensure_tool(index: int) -> tuple[dict[str, Any], bool]:
        nonlocal next_output_index
        entry = tool_items.get(index)
        if entry is not None:
            return entry, False
        item_id = f"fc_{uuid4().hex[:24]}"
        entry = {
            "item_id": item_id,
            "call_id": item_id,
            "name": "",
            "arguments": "",
            "output_index": next_output_index,
        }
        next_output_index += 1
        tool_items[index] = entry
        return entry, True

    def tool_added_event(entry: dict[str, Any]) -> dict[str, Any]:
        return {
            "type": "response.output_item.added",
            "output_index": entry["output_index"],
            "item": {
                "id": entry["item_id"],
                "type": "function_call",
                "call_id": entry["call_id"],
                "name": entry["name"],
                "arguments": "",
            },
        }

    try:
        deadline = _monotonic() + GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS
        yield _sse({"type": "response.created", "response": {"id": call_id, "object": "response", "model": model, "status": "in_progress"}})
        bridge = _AsyncStreamBridge(
            _stream_events_with_deadline(
                prepared.stream(
                    parsed.messages,
                    max_tokens=max_tokens,
                    temperature=parsed.temperature,
                    tools=tools,
                    extra=parsed.extra or None,
                    deadline=deadline,
                    call_id=call_id,
                    abort=abort,
                    meter=billing,
                ),
                deadline,
                call_id,
            ),
            abort,
        )
        while True:
            event = await bridge.next()
            if event is _STREAM_ENDED:
                upstream_finished = True
                break
            event_type = event.get("type")
            output_chars += event_output_chars(event)
            if event_type == "text":
                delta = event["text"]
                if message_item is None:
                    message_item = {
                        "id": f"msg_{uuid4().hex[:24]}",
                        "type": "message",
                        "role": "assistant",
                        "status": "in_progress",
                        "content": [{"type": "output_text", "text": "", "annotations": []}],
                    }
                    message_output_index = next_output_index
                    next_output_index += 1
                    yield _sse(
                        {
                            "type": "response.output_item.added",
                            "output_index": message_output_index,
                            "item": {
                                "id": message_item["id"],
                                "type": "message",
                                "role": "assistant",
                                "status": "in_progress",
                                "content": [],
                            },
                        }
                    )
                    yield _sse(
                        {
                            "type": "response.content_part.added",
                            "item_id": message_item["id"],
                            "output_index": message_output_index,
                            "content_index": 0,
                            "part": {"type": "output_text", "text": "", "annotations": []},
                        }
                    )
                text_parts.append(delta)
                message_item["content"][0]["text"] += delta
                yield _sse(
                    {
                        "type": "response.output_text.delta",
                        "item_id": message_item["id"],
                        "output_index": message_output_index,
                        "content_index": 0,
                        "delta": delta,
                    }
                )
            elif event_type == "tool_start":
                upstream_index = int(event.get("index", 0) or 0)
                entry, created = ensure_tool(upstream_index)
                if event.get("id"):
                    entry["call_id"] = str(event["id"])
                if event.get("name"):
                    entry["name"] = str(event["name"])
                if created:
                    yield _sse(tool_added_event(entry))
            elif event_type == "tool_args":
                upstream_index = int(event.get("index", 0) or 0)
                entry, created = ensure_tool(upstream_index)
                if created:
                    yield _sse(tool_added_event(entry))
                delta = str(event.get("delta") or "")
                if delta:
                    entry["arguments"] += delta
                    yield _sse(
                        {
                            "type": "response.function_call_arguments.delta",
                            "item_id": entry["item_id"],
                            "output_index": entry["output_index"],
                            "delta": delta,
                        }
                    )
            elif event_type == "usage":
                usage = event.get("usage") or {}
            elif event_type == "done":
                output: list[tuple[int, dict[str, Any]]] = []
                if message_item is not None:
                    text = "".join(text_parts)
                    message_item["status"] = "completed"
                    message_item["content"] = [{"type": "output_text", "text": text, "annotations": []}]
                    yield _sse(
                        {
                            "type": "response.output_text.done",
                            "item_id": message_item["id"],
                            "output_index": message_output_index,
                            "content_index": 0,
                            "text": text,
                        }
                    )
                    yield _sse(
                        {
                            "type": "response.content_part.done",
                            "item_id": message_item["id"],
                            "output_index": message_output_index,
                            "content_index": 0,
                            "part": {"type": "output_text", "text": text, "annotations": []},
                        }
                    )
                    yield _sse(
                        {
                            "type": "response.output_item.done",
                            "output_index": message_output_index,
                            "item": message_item,
                        }
                    )
                    output.append((message_output_index, message_item))
                for entry in tool_items.values():
                    item = {
                        "id": entry["item_id"],
                        "type": "function_call",
                        "status": "completed",
                        "call_id": entry["call_id"],
                        "name": entry["name"],
                        "arguments": entry["arguments"],
                    }
                    yield _sse(
                        {
                            "type": "response.function_call_arguments.done",
                            "item_id": entry["item_id"],
                            "output_index": entry["output_index"],
                            "arguments": entry["arguments"],
                        }
                    )
                    yield _sse(
                        {
                            "type": "response.output_item.done",
                            "output_index": entry["output_index"],
                            "item": item,
                        }
                    )
                    output.append((entry["output_index"], item))
                output.sort(key=lambda pair: pair[0])
                response = {
                    "id": call_id,
                    "object": "response",
                    "model": model,
                    "status": "completed",
                    "output": [item for _, item in output],
                    "output_text": "".join(text_parts),
                    "usage": _responses_usage(usage, call_id),
                }
                stream_done = True
                billing.settle(usage, output_chars, stream_done=True)
                yield _sse({"type": "response.completed", "response": response, "call_id": call_id})
                yield _sse("[DONE]")
    except GatewayError as exc:
        yield _sse({"type": "error", "error": {"code": exc.code, "message": exc.message, "call_id": call_id}})
        yield _sse("[DONE]")
    finally:
        await _finish_stream(
            bridge, billing, usage, output_chars, upstream_finished=upstream_finished, stream_done=stream_done
        )


@router.post("/v1/responses")
async def gateway_responses(
    request: Request,
    current_user: CurrentUser = Depends(get_current_user),
):
    call_id = new_call_id()
    try:
        parsed = parse_responses_request(parse_json_object(await request.body()))
        capability = _capability_from_request(
            parsed.capability, request.headers.get("X-Skiplec-Capability"), parsed.messages
        )
        require_messages_capability(capability, parsed.messages)
        prepared = prepare_chat(
            current_user.clerk_user_id,
            _provider_from_request(parsed.provider, request),
            parsed.model,
            capability,
            attribution=_ATTRIBUTION,
            call_id=call_id,
        )
        tools = parsed.tools
        if prepared.endpoint.protocol == "openai_chat":
            tools = responses_tools_to_chat(tools)
        compat_billing = begin_compat_billing(
            prepared, parsed.messages, tools, call_id, max_tokens=parsed.max_tokens
        )
    except GatewayError as exc:
        return _error_response(exc, call_id)
    if parsed.stream:
        return _GatewayStreamingResponse(
            _responses_stream(prepared, parsed, tools, parsed.max_tokens, parsed.model, call_id, compat_billing),
            media_type="text/event-stream",
            headers={"X-Skiplec-Call-Id": call_id, "Cache-Control": "no-cache"},
        )
    payload, error = await run_in_threadpool(
        _complete_compat,
        prepared,
        compat_billing,
        messages=parsed.messages,
        max_tokens=parsed.max_tokens,
        temperature=parsed.temperature,
        tools=tools,
        extra=parsed.extra or None,
        call_id=call_id,
    )
    if error is not None:
        return _error_response(error, call_id)
    assert payload is not None
    response = _responses_output(payload, parsed.model)
    return JSONResponse(content=response, headers={"X-Skiplec-Call-Id": payload["call_id"]})
