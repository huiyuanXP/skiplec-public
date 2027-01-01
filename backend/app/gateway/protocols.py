"""Outbound HTTP protocol adapters used only by the model gateway."""

from __future__ import annotations

import json
import os
import socket
import threading
import time
from collections.abc import Callable, Generator
from typing import Any
from urllib.parse import urlparse

import httpx

from app.core.config import settings
from app.llm.base_service import reasoning_effort_for
from app.shared.logger import get_logger

from .billing import token_usage
from .endpoints import GatewayEndpoint
from .errors import (
    GatewayError,
    GatewayRequestError,
    GatewayStreamInterruptedError,
    UpstreamError,
    UpstreamStreamError,
    UpstreamTimeoutError,
    classify_upstream_error,
    upstream_rejection,
)
from .vendors import vendor_features

logger = get_logger(__name__)

REQUEST_TIMEOUT_SECONDS = 300.0
CONNECT_TIMEOUT_SECONDS = 10.0
MODELS_TIMEOUT_SECONDS = 30.0
MIN_STREAM_READ_TIMEOUT_SECONDS = 1.0


class StreamAbort:
    """Thread-safe handle that closes the active upstream stream on disconnect.

    The gateway's async stream binds the open upstream connection once headers
    arrive. Aborting shuts down the connection's socket from the event loop
    thread so a read blocked in the worker thread returns, then the stream
    unwinding closes the response and connection.
    """

    def __init__(self, call_id: str | None = None) -> None:
        self.call_id = call_id
        self._aborted = threading.Event()
        self._lock = threading.Lock()
        self._close: Callable[[], None] | None = None

    @property
    def aborted(self) -> bool:
        return self._aborted.is_set()

    def bind(self, close: Callable[[], None]) -> None:
        close_now = False
        with self._lock:
            if self._aborted.is_set():
                close_now = True
            else:
                self._close = close
        if close_now:
            self._close_quietly(close)

    def unbind(self) -> None:
        with self._lock:
            self._close = None

    def abort(self) -> None:
        with self._lock:
            self._aborted.set()
            close = self._close
            self._close = None
        if close is not None:
            self._close_quietly(close)

    def _close_quietly(self, close: Callable[[], None]) -> None:
        try:
            close()
        except Exception:  # noqa: BLE001 - disconnect cleanup keeps the original cancellation
            logger.warning(
                "Upstream stream close failed during disconnect",
                exc_info=True,
                extra={
                    "event_domain": "llm",
                    "event_action": "upstream_stream_close",
                    "event_outcome": "failure",
                    "fields": {"call_id": self.call_id or ""},
                },
            )


def _monotonic() -> float:
    return time.monotonic()


def _check_stream_deadline(
    deadline: float | None,
    call_id: str,
    *,
    message: str = "Upstream stream exceeded the gateway duration limit",
) -> None:
    """Stop an upstream call once the gateway's total duration budget expires."""
    if deadline is not None and _monotonic() >= deadline:
        raise UpstreamTimeoutError(message, call_id=call_id)


def _stream_client_timeout(timeout: float | None, deadline: float | None) -> float:
    base = timeout if timeout is not None else REQUEST_TIMEOUT_SECONDS
    if deadline is None:
        return base
    remaining = deadline - _monotonic()
    return max(min(base, remaining), MIN_STREAM_READ_TIMEOUT_SECONDS)


def _warn_unwrapped_stream(call_id: str | None) -> None:
    logger.warning(
        "Streaming response exposes no network_stream; reads use only the client timeout",
        extra={
            "event_domain": "llm",
            "event_action": "upstream_stream_deadline",
            "event_outcome": "degraded",
            "fields": {"call_id": call_id or ""},
        },
    )


def _response_network_stream(response: httpx.Response) -> Any:
    extensions = getattr(response, "extensions", None)
    return extensions.get("network_stream") if isinstance(extensions, dict) else None


def _bind_stream_abort(response: httpx.Response, abort: StreamAbort | None) -> None:
    if abort is None:
        return
    network_stream = _response_network_stream(response)
    get_extra_info = getattr(network_stream, "get_extra_info", None) if network_stream is not None else None
    client_socket: Any = None
    if callable(get_extra_info):
        try:
            client_socket = get_extra_info("socket")
        except Exception:  # noqa: BLE001 - socket lookup is best effort
            client_socket = None

    def close() -> None:
        if client_socket is not None and callable(getattr(client_socket, "shutdown", None)):
            try:
                client_socket.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            return
        response.close()

    abort.bind(close)


def _bound_stream_reads(response: httpx.Response, deadline: float | None, call_id: str | None = None) -> None:
    """Cap each network read on a streaming response to the remaining budget."""
    if deadline is None:
        return
    network_stream = _response_network_stream(response)
    if network_stream is None:
        _warn_unwrapped_stream(call_id)
        return
    original_read = getattr(network_stream, "read", None)
    if not callable(original_read):
        _warn_unwrapped_stream(call_id)
        return

    def read(max_bytes: int, timeout: float | None = None) -> bytes:
        remaining = deadline - _monotonic()
        if remaining <= 0:
            raise httpx.ReadTimeout("Upstream stream exceeded the gateway duration limit")
        return original_read(max_bytes, timeout=remaining if timeout is None else min(timeout, remaining))

    network_stream.read = read


def new_client(timeout: float = REQUEST_TIMEOUT_SECONDS) -> httpx.Client:
    """Create the gateway's outbound HTTP client."""
    return httpx.Client(
        timeout=httpx.Timeout(timeout, connect=CONNECT_TIMEOUT_SECONDS),
        follow_redirects=False,
    )


def _with_v1(base_url: str) -> str:
    base = base_url.rstrip("/")
    parsed = urlparse(base)
    if parsed.path.rstrip("/").endswith("/v1"):
        return base
    return f"{base}/v1"


def chat_completions_url(base_url: str) -> str:
    return f"{_with_v1(base_url)}/chat/completions"


def responses_url(base_url: str) -> str:
    return f"{_with_v1(base_url)}/responses"


def audio_transcriptions_url(base_url: str) -> str:
    return f"{_with_v1(base_url)}/audio/transcriptions"


def models_url(base_url: str) -> str:
    return f"{_with_v1(base_url)}/models"


def _auth_headers(endpoint: GatewayEndpoint) -> dict[str, str]:
    if endpoint.protocol == "mistral_audio":
        return {"x-api-key": endpoint.api_key} if endpoint.api_key else {}
    headers: dict[str, str] = {}
    if endpoint.api_key:
        headers["Authorization"] = f"Bearer {endpoint.api_key}"
    if vendor_features(endpoint.base_url).app_headers:
        if settings.OPENROUTER_APP_URL:
            headers["HTTP-Referer"] = settings.OPENROUTER_APP_URL
        if settings.OPENROUTER_APP_TITLE:
            headers["X-Title"] = settings.OPENROUTER_APP_TITLE
    return headers


def _error_detail(response: httpx.Response) -> str:
    try:
        text = response.text
    except Exception:  # noqa: BLE001 - best-effort error body
        text = ""
    if text:
        try:
            payload = json.loads(text)
        except json.JSONDecodeError:
            return text[:1000]
        message = _error_message(payload)
        return message or text[:1000]
    return response.reason_phrase or f"HTTP {response.status_code}"


def _error_message(value: Any) -> str:
    """The upstream's message plus its named code and type, which may be the only mention of the cause."""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, dict):
        for key in ("message", "error", "detail"):
            message = _error_message(value.get(key))
            if not message:
                continue
            if isinstance(value[key], str):
                for name in (value.get("code"), value.get("type")):
                    if isinstance(name, str) and name and name not in message:
                        message = f"{message} [{name}]"
            return message
    return ""


def _retry_after(response: httpx.Response) -> float | None:
    try:
        value = float(response.headers.get("Retry-After", ""))
    except ValueError:
        return None
    return max(value, 0.0)


def _log_upstream_failure(
    message: str,
    *,
    call_id: str | None,
    status_code: int | None = None,
    detail: str | None = None,
    retry_after: float | None = None,
    exc_info: bool = False,
) -> None:
    fields: dict[str, Any] = {"call_id": call_id or ""}
    if status_code is not None:
        fields["http_status_code"] = status_code
    if retry_after is not None:
        fields["retry_after"] = retry_after
    if detail:
        fields["detail"] = detail[:1000]
    logger.error(
        message,
        exc_info=exc_info,
        extra={
            "event_domain": "llm",
            "event_action": "upstream_request",
            "event_outcome": "failure",
            "fields": fields,
        },
    )


def _upstream_error(
    status: int | None,
    detail: str | None,
    *,
    message: str,
    call_id: str | None = None,
    retry_after: float | None = None,
    usage: dict[str, Any] | None = None,
) -> UpstreamError:
    """A refused account gets its reason as the message; other failures keep ``message``."""
    rejection = upstream_rejection(status, detail) if status is not None else None
    kind, text = rejection or (classify_upstream_error(detail), message)
    return UpstreamError(
        text,
        upstream_status=status,
        retry_after=retry_after,
        call_id=call_id,
        upstream_error_kind=kind,
        detail=detail,
        usage=usage,
    )


def _error_detail_value(value: Any) -> str:
    """Upstream error text for logs and exception detail, from an error object or string."""
    message = _error_message(value)
    if message:
        return message
    if value is None:
        return ""
    try:
        return json.dumps(value, ensure_ascii=False)[:1000]
    except (TypeError, ValueError):
        return str(value)[:1000]


def _error_http_status(error: Any) -> int | None:
    """The non-2xx HTTP rejection status an upstream error code names, if any."""
    if not isinstance(error, dict):
        return None
    code = error.get("code")
    if isinstance(code, bool):
        return None
    if isinstance(code, str) and code.strip().isdigit():
        code = int(code.strip())
    if not isinstance(code, int) or not 100 <= code < 600 or 200 <= code < 300:
        return None
    return code


def _reported_usage(usage: dict[str, Any] | None) -> dict[str, Any] | None:
    """Usage with every count at zero means nothing was billed."""
    if not usage or not any(isinstance(count, (int, float)) and count > 0 for count in usage.values()):
        return None
    return usage


def _reply_error(
    error: Any,
    *,
    call_id: str | None,
    message: str,
    log_message: str,
    raw_detail: str = "",
    has_output: bool = False,
    usage: dict[str, Any] | None = None,
) -> UpstreamError:
    """An error inside a 2xx reply: a rejection without output or nonzero usage stays a zero-usage failure."""
    detail = _error_detail_value(error) or raw_detail
    reported_usage = _reported_usage(usage)
    upstream_status = None if (has_output or reported_usage) else _error_http_status(error)
    _log_upstream_failure(
        log_message,
        call_id=call_id,
        status_code=upstream_status,
        detail=detail or None,
    )
    return _upstream_error(
        upstream_status,
        detail or None,
        message=message,
        call_id=call_id,
        usage=reported_usage,
    )


def _raise_for_status(response: httpx.Response, call_id: str) -> None:
    if 200 <= response.status_code < 300:
        return
    detail = _error_detail(response)
    retry_after = _retry_after(response)
    _log_upstream_failure(
        "Upstream returned an error response",
        call_id=call_id,
        status_code=response.status_code,
        detail=detail,
        retry_after=retry_after,
    )
    raise _upstream_error(
        response.status_code,
        detail,
        message=f"Upstream returned HTTP {response.status_code}",
        call_id=call_id,
        retry_after=retry_after,
    )


def _map_timeout(exc: Exception, call_id: str) -> UpstreamTimeoutError:
    return UpstreamTimeoutError("Upstream request timed out", call_id=call_id)


def _mark_unreached(error: GatewayError, exc: Exception) -> GatewayError:
    """A connection that never opened sent nothing, so the call is not billed."""
    error.reached_upstream = not isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout))
    return error


def _effort_kwargs(endpoint: GatewayEndpoint) -> dict[str, str]:
    if not vendor_features(endpoint.base_url).default_reasoning_effort:
        return {}
    effort = reasoning_effort_for(endpoint.model, settings.CLAUDE_REASONING_EFFORT)
    return {"reasoning_effort": effort} if effort else {}


def chat_payload(
    endpoint: GatewayEndpoint,
    messages: list[dict[str, Any]],
    *,
    max_tokens: int | None,
    temperature: float,
    tools: list[dict[str, Any]] | None = None,
    extra: dict[str, Any] | None = None,
    stream: bool = False,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "model": endpoint.model,
        "messages": messages,
        "temperature": temperature,
    }
    if max_tokens is not None:
        payload["max_tokens"] = max_tokens
    if tools:
        payload["tools"] = tools
    payload.update(_effort_kwargs(endpoint))
    if extra:
        payload.update(extra)
    if stream:
        payload["stream"] = True
        payload.setdefault("stream_options", {"include_usage": True})
    return payload


def _chat_reply_error(payload: dict[str, Any]) -> tuple[Any, str] | None:
    """The upstream error in a Chat Completions reply or chunk, including `finish_reason == "error"`."""
    error = payload.get("error")
    if error is not None:
        return error, ""
    for choice in payload.get("choices") or []:
        if not isinstance(choice, dict):
            continue
        choice_error = choice.get("error")
        if choice_error is not None:
            return choice_error, ""
        if choice.get("finish_reason") == "error":
            return None, json.dumps(choice, ensure_ascii=False)[:1000]
    return None


def _chat_has_output(payload: dict[str, Any]) -> bool:
    for choice in payload.get("choices") or []:
        if not isinstance(choice, dict):
            continue
        message = choice.get("message")
        if not isinstance(message, dict):
            continue
        content = message.get("content")
        if isinstance(content, str) and content:
            return True
        if any(isinstance(tool, dict) for tool in message.get("tool_calls") or []):
            return True
    return False


def _post_json(
    url: str,
    *,
    headers: dict[str, str],
    payload: dict[str, Any],
    timeout: float | None,
    deadline: float | None,
    call_id: str,
) -> httpx.Response:
    """POST JSON and return the fully read response, ending at the absolute deadline.

    A deadline uses a streaming client whose reads are capped by the remaining
    budget, so an upstream that keeps sending bytes cannot extend the call.
    """
    try:
        if deadline is None:
            with new_client(timeout if timeout is not None else REQUEST_TIMEOUT_SECONDS) as client:
                return client.post(url, headers=headers, json=payload)
        _check_stream_deadline(deadline, call_id, message="Upstream request timed out")
        with new_client(_stream_client_timeout(timeout, deadline)) as client:
            with client.stream("POST", url, headers=headers, json=payload) as response:
                _bound_stream_reads(response, deadline, call_id)
                response.read()
                return response
    except httpx.TimeoutException as exc:
        raise _mark_unreached(_map_timeout(exc, call_id), exc) from exc
    except httpx.HTTPError as exc:
        _log_upstream_failure("Upstream request failed", call_id=call_id, detail=str(exc), exc_info=True)
        raise _mark_unreached(UpstreamError("Upstream request failed", call_id=call_id), exc) from exc


def openai_chat_complete(
    endpoint: GatewayEndpoint,
    messages: list[dict[str, Any]],
    *,
    call_id: str,
    tools: list[dict[str, Any]] | None = None,
    max_tokens: int | None = None,
    temperature: float = 0.7,
    extra: dict[str, Any] | None = None,
    timeout: float | None = None,
    deadline: float | None = None,
) -> dict[str, Any]:
    url = chat_completions_url(endpoint.base_url)
    payload = chat_payload(
        endpoint,
        messages,
        max_tokens=max_tokens,
        temperature=temperature,
        tools=tools,
        extra=extra,
        stream=False,
    )
    headers = {"Content-Type": "application/json", **_auth_headers(endpoint)}
    response = _post_json(
        url,
        headers=headers,
        payload=payload,
        timeout=timeout,
        deadline=deadline,
        call_id=call_id,
    )
    _raise_for_status(response, call_id)
    try:
        data = response.json()
    except json.JSONDecodeError as exc:
        raise UpstreamError("Upstream returned invalid JSON", call_id=call_id) from exc
    payload = data if isinstance(data, dict) else {"data": data}
    reply_error = _chat_reply_error(payload)
    if reply_error is not None:
        error_value, raw_detail = reply_error
        raise _reply_error(
            error_value,
            call_id=call_id,
            message="Upstream returned an error",
            log_message="Upstream returned an error response",
            raw_detail=raw_detail,
            has_output=_chat_has_output(payload),
            usage=_normalize_chat_usage(payload.get("usage")),
        )
    return payload


def _normalize_chat_usage(usage: Any) -> dict[str, Any]:
    """One usage object in Chat Completions shape: `prompt_tokens` includes the cached tokens.

    `token_usage` does the split, so streamed and whole replies price the same usage alike.
    """
    if not isinstance(usage, dict):
        return {}
    tokens = token_usage(usage)
    details = usage.get("prompt_tokens_details")
    if not isinstance(details, dict):
        details = usage.get("input_tokens_details")
    if not isinstance(details, dict):
        details = {}
    reported = {**details, **usage}

    def has_count(*keys: str) -> bool:
        return any(isinstance(reported.get(key), int) for key in keys)

    normalized: dict[str, Any] = {}
    if has_count("prompt_tokens", "input_tokens"):
        normalized["prompt_tokens"] = tokens.prompt_tokens
    if has_count("completion_tokens", "output_tokens"):
        normalized["completion_tokens"] = tokens.output_tokens
    total = usage.get("total_tokens")
    if isinstance(total, int):
        normalized["total_tokens"] = total
    elif "prompt_tokens" in normalized and "completion_tokens" in normalized:
        normalized["total_tokens"] = tokens.total_tokens
    if has_count("cached_tokens", "cache_read_input_tokens"):
        normalized["cached_tokens"] = tokens.cache_read_tokens
    if has_count("cache_write_tokens", "cached_creation_tokens", "cache_creation_input_tokens"):
        normalized["cache_write_tokens"] = tokens.cache_write_tokens
    return normalized


def stream_openai_chat(
    endpoint: GatewayEndpoint,
    messages: list[dict[str, Any]],
    *,
    call_id: str,
    tools: list[dict[str, Any]] | None = None,
    max_tokens: int | None = None,
    temperature: float = 0.7,
    extra: dict[str, Any] | None = None,
    timeout: float | None = None,
    deadline: float | None = None,
    abort: StreamAbort | None = None,
) -> Generator[dict[str, Any], None, None]:
    url = chat_completions_url(endpoint.base_url)
    payload = chat_payload(
        endpoint,
        messages,
        max_tokens=max_tokens,
        temperature=temperature,
        tools=tools,
        extra=extra,
        stream=True,
    )
    headers = {"Content-Type": "application/json", **(_auth_headers(endpoint))}
    saw_terminal = False
    saw_data = False
    reported_usage: dict[str, Any] = {}
    has_output = False
    try:
        with new_client(_stream_client_timeout(timeout, deadline)) as client:
            try:
                with client.stream("POST", url, headers=headers, json=payload) as response:
                    _bind_stream_abort(response, abort)
                    _bound_stream_reads(response, deadline, call_id)
                    if response.status_code >= 300:
                        response.read()
                    _raise_for_status(response, call_id)
                    _check_stream_deadline(deadline, call_id)
                    for line in response.iter_lines():
                        _check_stream_deadline(deadline, call_id)
                        if not line or not line.startswith("data:"):
                            continue
                        raw = line[5:].strip()
                        if raw == "[DONE]":
                            saw_terminal = True
                            break
                        try:
                            event = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(event, dict):
                            continue
                        saw_data = True
                        usage = event.get("usage")
                        normalized_usage: dict[str, Any] = {}
                        if isinstance(usage, dict):
                            normalized_usage = _normalize_chat_usage(usage)
                            if normalized_usage:
                                reported_usage = normalized_usage
                        reply_error = _chat_reply_error(event)
                        if reply_error is not None:
                            error_value, raw_detail = reply_error
                            raise _reply_error(
                                error_value,
                                call_id=call_id,
                                message="Upstream stream error",
                                log_message="Upstream stream error event",
                                raw_detail=raw_detail,
                                has_output=has_output,
                                usage=reported_usage or None,
                            )
                        if normalized_usage:
                            saw_terminal = True
                            yield {"type": "usage", "usage": normalized_usage}
                        for choice in event.get("choices") or []:
                            if not isinstance(choice, dict):
                                continue
                            delta = choice.get("delta") or {}
                            content = delta.get("content") if isinstance(delta, dict) else None
                            if isinstance(content, str) and content:
                                has_output = True
                                yield {"type": "text", "text": content}
                            for tool_delta in (delta.get("tool_calls") or []) if isinstance(delta, dict) else []:
                                if not isinstance(tool_delta, dict):
                                    continue
                                index = int(tool_delta.get("index", 0) or 0)
                                function = tool_delta.get("function") or {}
                                tool_id = tool_delta.get("id")
                                tool_name = function.get("name") if isinstance(function, dict) else None
                                if tool_id or tool_name:
                                    has_output = True
                                    yield {
                                        "type": "tool_start",
                                        "index": index,
                                        "id": str(tool_id or ""),
                                        "name": str(tool_name or ""),
                                    }
                                arguments = function.get("arguments") if isinstance(function, dict) else None
                                if isinstance(arguments, str) and arguments:
                                    has_output = True
                                    yield {"type": "tool_args", "index": index, "delta": arguments}
                            finish = choice.get("finish_reason")
                            if finish:
                                saw_terminal = True
                                yield {"type": "finish", "finish_reason": str(finish)}
            finally:
                if abort is not None:
                    abort.unbind()

    except GatewayError:
        raise
    except httpx.TimeoutException as exc:
        if abort is not None and abort.aborted:
            return
        raise _mark_unreached(_map_timeout(exc, call_id), exc) from exc
    except httpx.HTTPError as exc:
        if abort is not None and abort.aborted:
            return
        _log_upstream_failure("Upstream stream failed", call_id=call_id, detail=str(exc), exc_info=True)
        raise _mark_unreached(UpstreamStreamError("Upstream stream failed", call_id=call_id), exc) from exc
    if abort is not None and abort.aborted:
        return
    if saw_data and not saw_terminal:
        raise GatewayStreamInterruptedError("Upstream stream ended before completion", call_id=call_id)
    if not saw_data:
        raise GatewayStreamInterruptedError("Upstream stream closed without data", call_id=call_id)
    yield {"type": "done"}


def _part_image_url(part: dict[str, Any]) -> str:
    image_url = part.get("image_url")
    if isinstance(image_url, dict):
        url = image_url.get("url")
        return url if isinstance(url, str) else ""
    return image_url if isinstance(image_url, str) else ""


def _responses_input(messages: list[dict[str, Any]]) -> tuple[str, list[dict[str, Any]]]:
    instructions: list[str] = []
    inputs: list[dict[str, Any]] = []
    for message in messages:
        role = message.get("role")
        content = message.get("content")
        if role == "system":
            if isinstance(content, str):
                instructions.append(content)
            elif isinstance(content, list):
                instructions.extend(
                    str(part.get("text", "")) for part in content if isinstance(part, dict) and part.get("text")
                )
            continue
        if role == "tool":
            inputs.append(
                {
                    "type": "function_call_output",
                    "call_id": message.get("tool_call_id", ""),
                    "output": content if isinstance(content, str) else "",
                }
            )
            continue
        if role == "assistant" and message.get("tool_calls"):
            for tool_call in message["tool_calls"]:
                function = tool_call.get("function") or {}
                inputs.append(
                    {
                        "type": "function_call",
                        "call_id": tool_call.get("id", ""),
                        "name": function.get("name", ""),
                        "arguments": function.get("arguments", "{}"),
                    }
                )
        if isinstance(content, str):
            parts: list[dict[str, Any]] = [{"type": "input_text", "text": content}]
        elif isinstance(content, list):
            parts = [
                {"type": "input_image", "image_url": _part_image_url(part)}
                if isinstance(part, dict) and part.get("type") == "image_url"
                else {"type": "input_text", "text": str(part.get("text", "")) if isinstance(part, dict) else ""}
                for part in content
            ]
        else:
            parts = []
        if parts and role:
            inputs.append({"role": role, "content": parts})
    return "\n\n".join(part for part in instructions if part), inputs


def _responses_tools(tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
    output: list[dict[str, Any]] = []
    for tool in tools:
        if tool.get("type") != "function":
            raise GatewayRequestError(
                f"Tool type {tool.get('type')!r} is not supported by responses endpoints"
            )
        if isinstance(tool.get("function"), dict):
            function = tool["function"]
            output.append(
                {
                    "type": "function",
                    "name": function.get("name", ""),
                    "description": function.get("description", ""),
                    "parameters": function.get("parameters", {}),
                }
            )
        else:
            formatted: dict[str, Any] = {
                "type": "function",
                "name": tool.get("name", ""),
                "description": tool.get("description", ""),
                "parameters": tool.get("parameters") if isinstance(tool.get("parameters"), dict) else {},
            }
            if "strict" in tool:
                formatted["strict"] = tool["strict"]
            output.append(formatted)
    return output


def _responses_text_format(response_format: Any) -> dict[str, Any]:
    """The Responses `text.format` matching a Chat Completions `response_format`."""
    if not isinstance(response_format, dict):
        raise GatewayRequestError("response_format must be an object")
    kind = response_format.get("type")
    if kind == "json_schema":
        json_schema = response_format.get("json_schema")
        if not isinstance(json_schema, dict):
            raise GatewayRequestError("response_format.json_schema must be an object")
        formatted: dict[str, Any] = {"type": "json_schema"}
        for key in ("name", "schema", "strict", "description"):
            if key in json_schema:
                formatted[key] = json_schema[key]
        return formatted
    if kind in {"json_object", "text"}:
        return {"type": kind}
    raise GatewayRequestError(f"Unsupported response_format type: {kind!r}")


def responses_payload(
    endpoint: GatewayEndpoint,
    messages: list[dict[str, Any]],
    *,
    tools: list[dict[str, Any]] | None,
    max_tokens: int | None,
    temperature: float,
    extra: dict[str, Any] | None = None,
    stream: bool = False,
) -> dict[str, Any]:
    instructions, inputs = _responses_input(messages)
    payload: dict[str, Any] = {
        "model": endpoint.model,
        "input": inputs,
        "temperature": temperature,
    }
    if instructions:
        payload["instructions"] = instructions
    if max_tokens is not None:
        payload["max_output_tokens"] = max_tokens
    if tools:
        payload["tools"] = _responses_tools(tools)
    extra = dict(extra or {})
    response_format = extra.pop("response_format", None)
    reasoning_effort = extra.pop("reasoning_effort", None)
    text_extra = extra.pop("text", None)
    reasoning_extra = extra.pop("reasoning", None)
    payload.update(extra)
    text_format = _responses_text_format(response_format) if response_format is not None else None
    if text_extra is not None and not isinstance(text_extra, dict):
        raise GatewayRequestError("text must be an object")
    if reasoning_extra is not None and not isinstance(reasoning_extra, dict):
        raise GatewayRequestError("reasoning must be an object")
    text = dict(text_extra or {})
    explicit_format = text.get("format")
    if explicit_format is not None and not isinstance(explicit_format, dict):
        raise GatewayRequestError("text.format must be an object")
    if text_format is not None and explicit_format is not None and explicit_format != text_format:
        raise GatewayRequestError("response_format and text.format disagree")
    if text_format is not None:
        text["format"] = text_format
    if text:
        payload["text"] = text
    reasoning = dict(reasoning_extra or {})
    if reasoning_effort:
        reasoning.setdefault("effort", reasoning_effort)
    if reasoning:
        payload["reasoning"] = reasoning
    if stream:
        payload["stream"] = True
    return payload


def _responses_text(payload: dict[str, Any]) -> str:
    output_text = payload.get("output_text")
    if isinstance(output_text, str):
        return output_text
    chunks: list[str] = []
    output = payload.get("output")
    if not isinstance(output, list):
        return ""
    for item in output:
        if not isinstance(item, dict):
            continue
        content = item.get("content")
        if not isinstance(content, list):
            continue
        for part in content:
            if isinstance(part, dict) and part.get("type") != "refusal" and isinstance(part.get("text"), str):
                chunks.append(part["text"])
    return "".join(chunks)


def _responses_refusal(payload: dict[str, Any]) -> str:
    output = payload.get("output")
    if not isinstance(output, list):
        return ""
    chunks: list[str] = []
    for item in output:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "refusal":
            text = item.get("refusal")
            if isinstance(text, str):
                chunks.append(text)
        content = item.get("content")
        if not isinstance(content, list):
            continue
        for part in content:
            if not isinstance(part, dict) or part.get("type") != "refusal":
                continue
            text = part.get("refusal") if isinstance(part.get("refusal"), str) else part.get("text")
            if isinstance(text, str):
                chunks.append(text)
    return "".join(chunks)


def _responses_finish_reason(
    payload: dict[str, Any],
    *,
    has_tool_calls: bool = False,
    refused: bool = False,
) -> str:
    """Map a Responses terminal payload onto the Chat Completions finish reason."""
    if payload.get("status") == "incomplete":
        details = payload.get("incomplete_details")
        reason = details.get("reason") if isinstance(details, dict) else None
        return "content_filter" if reason == "content_filter" else "length"
    if refused or _responses_refusal(payload):
        return "refusal"
    if has_tool_calls:
        return "tool_calls"
    return "stop"


def _responses_reply_error(
    payload: dict[str, Any],
    *,
    call_id: str | None,
    has_output: bool,
    usage: dict[str, Any] | None,
    message: str,
    log_message: str,
) -> UpstreamError | None:
    error = payload.get("error")
    if error is None and payload.get("status") not in {"failed", "cancelled"}:
        return None
    return _reply_error(
        error,
        call_id=call_id,
        message=message,
        log_message=log_message,
        raw_detail="Responses provider failed",
        has_output=has_output,
        usage=usage,
    )


def _responses_tool_calls(payload: dict[str, Any]) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []
    output = payload.get("output")
    if not isinstance(output, list):
        return calls
    for item in output:
        if isinstance(item, dict) and item.get("type") == "function_call":
            calls.append(
                {
                    "id": item.get("call_id") or item.get("id") or "",
                    "type": "function",
                    "function": {
                        "name": item.get("name", ""),
                        "arguments": item.get("arguments", "{}"),
                    },
                }
            )
    return calls


def _to_chat_completion(payload: dict[str, Any], *, call_id: str | None = None) -> dict[str, Any]:
    text = _responses_text(payload)
    refusal = _responses_refusal(payload)
    tool_calls = _responses_tool_calls(payload)
    usage = _normalize_chat_usage(payload.get("usage"))
    reply_error = _responses_reply_error(
        payload,
        call_id=call_id,
        has_output=bool(text or refusal or tool_calls),
        usage=usage,
        message="Upstream returned an error",
        log_message="Upstream returned an error response",
    )
    if reply_error is not None:
        raise reply_error
    message: dict[str, Any] = {"role": "assistant", "content": text or None}
    if refusal:
        message["refusal"] = refusal
    if tool_calls:
        message["tool_calls"] = tool_calls
    finish = _responses_finish_reason(payload, has_tool_calls=bool(tool_calls), refused=bool(refusal))
    return {
        "choices": [{"message": message, "finish_reason": finish}],
        "usage": usage,
        "raw_response": payload,
    }


def openai_responses_complete(
    endpoint: GatewayEndpoint,
    messages: list[dict[str, Any]],
    *,
    call_id: str,
    tools: list[dict[str, Any]] | None = None,
    max_tokens: int | None = None,
    temperature: float = 0.7,
    extra: dict[str, Any] | None = None,
    timeout: float | None = None,
    deadline: float | None = None,
) -> dict[str, Any]:
    payload = responses_payload(
        endpoint,
        messages,
        tools=tools,
        max_tokens=max_tokens,
        temperature=temperature,
        extra=extra,
        stream=False,
    )
    headers = {"Content-Type": "application/json", **_auth_headers(endpoint)}
    response = _post_json(
        responses_url(endpoint.base_url),
        headers=headers,
        payload=payload,
        timeout=timeout,
        deadline=deadline,
        call_id=call_id,
    )
    _raise_for_status(response, call_id)
    try:
        data = response.json()
    except json.JSONDecodeError as exc:
        raise UpstreamError("Upstream returned invalid JSON", call_id=call_id) from exc
    return _to_chat_completion(data if isinstance(data, dict) else {}, call_id=call_id)


def stream_openai_responses(
    endpoint: GatewayEndpoint,
    messages: list[dict[str, Any]],
    *,
    call_id: str,
    tools: list[dict[str, Any]] | None = None,
    max_tokens: int | None = None,
    temperature: float = 0.7,
    extra: dict[str, Any] | None = None,
    timeout: float | None = None,
    deadline: float | None = None,
    abort: StreamAbort | None = None,
) -> Generator[dict[str, Any], None, None]:
    payload = responses_payload(
        endpoint,
        messages,
        tools=tools,
        max_tokens=max_tokens,
        temperature=temperature,
        extra=extra,
        stream=True,
    )
    headers = {"Content-Type": "application/json", **_auth_headers(endpoint)}
    saw_terminal = False
    saw_data = False
    tool_indexes: dict[str, int] = {}
    tool_args: dict[int, str] = {}
    next_tool_index = 0
    reported_usage: dict[str, Any] = {}
    has_output = False
    refused = False
    refusal_streamed = False
    try:
        with new_client(_stream_client_timeout(timeout, deadline)) as client:
            try:
                with client.stream("POST", responses_url(endpoint.base_url), headers=headers, json=payload) as response:
                    _bind_stream_abort(response, abort)
                    _bound_stream_reads(response, deadline, call_id)
                    if response.status_code >= 300:
                        response.read()
                    _raise_for_status(response, call_id)
                    _check_stream_deadline(deadline, call_id)
                    for line in response.iter_lines():
                        _check_stream_deadline(deadline, call_id)
                        if not line or not line.startswith("data:"):
                            continue
                        raw = line[5:].strip()
                        if raw == "[DONE]":
                            saw_terminal = True
                            break
                        try:
                            event = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(event, dict):
                            continue
                        saw_data = True
                        event_type = event.get("type")
                        if event_type in {"response.failed", "error", "response.cancelled"}:
                            failed = event.get("response") if event_type != "error" else event
                            if not isinstance(failed, dict):
                                failed = event
                            error = failed.get("error")
                            if error is None:
                                error = event.get("error")
                            failed_usage = _normalize_chat_usage(failed.get("usage"))
                            raw_detail = "Responses provider failed"
                            if error is None and event_type == "error":
                                raw_detail = _error_detail_value(event) or raw_detail
                            raise _reply_error(
                                error,
                                call_id=call_id,
                                message="Upstream stream error",
                                log_message="Upstream stream error event",
                                raw_detail=raw_detail,
                                has_output=has_output,
                                usage=failed_usage or reported_usage or None,
                            )
                        event_usage = _normalize_chat_usage(event.get("usage"))
                        if event_usage:
                            reported_usage = event_usage
                        if event.get("error") is not None:
                            raise _reply_error(
                                event.get("error"),
                                call_id=call_id,
                                message="Upstream stream error",
                                log_message="Upstream stream error event",
                                has_output=has_output,
                                usage=reported_usage or None,
                            )
                        if event_type == "response.refusal.delta":
                            refused = True
                            delta = event.get("delta")
                            if isinstance(delta, str) and delta:
                                refusal_streamed = True
                                has_output = True
                                yield {"type": "refusal", "text": delta}
                            continue
                        if event_type in {None, "response.output_text.delta"}:
                            delta = event.get("delta")
                            if event_type is None and not delta:
                                delta = event.get("text")
                            if isinstance(delta, str) and delta:
                                has_output = True
                                yield {"type": "text", "text": delta}
                            continue
                        if event_type == "response.output_item.added":
                            item = event.get("item") or {}
                            if item.get("type") != "function_call":
                                continue
                            item_id = str(item.get("id") or item.get("call_id") or next_tool_index)
                            index = next_tool_index
                            next_tool_index += 1
                            tool_indexes[item_id] = index
                            if item.get("call_id"):
                                tool_indexes[str(item["call_id"])] = index
                            has_output = True
                            yield {
                                "type": "tool_start",
                                "index": index,
                                "id": str(item.get("call_id") or item_id),
                                "name": str(item.get("name") or ""),
                            }
                            initial = str(item.get("arguments") or "")
                            tool_args[index] = initial
                            if initial:
                                yield {"type": "tool_args", "index": index, "delta": initial}
                            continue
                        if event_type == "response.function_call_arguments.delta":
                            item_id = str(event.get("item_id") or "")
                            tool_index = tool_indexes.get(item_id)
                            delta = event.get("delta")
                            if tool_index is not None and isinstance(delta, str) and delta:
                                tool_args[tool_index] = tool_args.get(tool_index, "") + delta
                                has_output = True
                                yield {"type": "tool_args", "index": tool_index, "delta": delta}
                            continue
                        if event_type == "response.output_item.done":
                            item = event.get("item") or {}
                            if not isinstance(item, dict) or item.get("type") != "function_call":
                                continue
                            item_id = str(item.get("id") or item.get("call_id") or "")
                            tool_index = tool_indexes.get(item_id)
                            if tool_index is None and item.get("call_id"):
                                tool_index = tool_indexes.get(str(item["call_id"]))
                            if tool_index is None:
                                continue
                            accumulated = tool_args.get(tool_index, "")
                            final_arguments = str(item.get("arguments") or accumulated)
                            if not final_arguments.startswith(accumulated):
                                raise UpstreamStreamError(
                                    "Responses provider returned inconsistent tool arguments",
                                    call_id=call_id,
                                )
                            missing_arguments = final_arguments[len(accumulated) :]
                            if missing_arguments:
                                tool_args[tool_index] = final_arguments
                                has_output = True
                                yield {"type": "tool_args", "index": tool_index, "delta": missing_arguments}
                            continue
                        if event_type in {"response.completed", "response.incomplete"}:
                            completed = event.get("response") or event
                            if not isinstance(completed, dict):
                                completed = {}
                            usage = _normalize_chat_usage(completed.get("usage"))
                            reply_error = _responses_reply_error(
                                completed,
                                call_id=call_id,
                                has_output=has_output,
                                usage=usage or reported_usage or None,
                                message="Upstream stream error",
                                log_message="Upstream stream error event",
                            )
                            if reply_error is not None:
                                raise reply_error
                            refusal_text = _responses_refusal(completed)
                            if refusal_text and not refusal_streamed:
                                has_output = True
                                yield {"type": "refusal", "text": refusal_text}
                            refused = refused or bool(refusal_text)
                            if usage:
                                reported_usage = usage
                                yield {"type": "usage", "usage": usage}
                            saw_terminal = True
                            yield {
                                "type": "finish",
                                "finish_reason": _responses_finish_reason(
                                    completed,
                                    has_tool_calls=next_tool_index > 0,
                                    refused=refused,
                                ),
                            }
                            break
            finally:
                if abort is not None:
                    abort.unbind()

    except GatewayError:
        raise
    except httpx.TimeoutException as exc:
        if abort is not None and abort.aborted:
            return
        raise _mark_unreached(_map_timeout(exc, call_id), exc) from exc
    except httpx.HTTPError as exc:
        if abort is not None and abort.aborted:
            return
        _log_upstream_failure("Upstream stream failed", call_id=call_id, detail=str(exc), exc_info=True)
        raise _mark_unreached(UpstreamStreamError("Upstream stream failed", call_id=call_id), exc) from exc
    if abort is not None and abort.aborted:
        return
    if not saw_data or not saw_terminal:
        if saw_data:
            raise GatewayStreamInterruptedError("Upstream stream ended before completion", call_id=call_id)
        raise GatewayStreamInterruptedError("Upstream stream closed without data", call_id=call_id)
    yield {"type": "done"}


def audio_transcribe(
    endpoint: GatewayEndpoint,
    audio_path: str,
    *,
    call_id: str,
    model: str | None = None,
    response_format: str | None = None,
    language: str | None = None,
    timestamp_granularities: str | None = None,
    timeout: float | None = None,
) -> dict[str, Any]:
    url = audio_transcriptions_url(endpoint.base_url)
    filename = os.path.basename(audio_path)
    data: dict[str, str] = {"model": model or endpoint.model}
    if response_format:
        data["response_format"] = response_format
    if language:
        data["language"] = language
    if timestamp_granularities:
        data["timestamp_granularities"] = timestamp_granularities
    try:
        with open(audio_path, "rb") as audio_file:
            files = {"file": (filename, audio_file, "application/octet-stream")}
            with new_client(timeout if timeout is not None else REQUEST_TIMEOUT_SECONDS) as client:
                response = client.post(url, headers=_auth_headers(endpoint), data=data, files=files)
    except FileNotFoundError:
        raise
    except httpx.TimeoutException as exc:
        raise _mark_unreached(_map_timeout(exc, call_id), exc) from exc
    except httpx.HTTPError as exc:
        _log_upstream_failure("Upstream request failed", call_id=call_id, detail=str(exc), exc_info=True)
        raise _mark_unreached(UpstreamError("Upstream request failed", call_id=call_id), exc) from exc
    _raise_for_status(response, call_id)
    try:
        payload = response.json()
    except json.JSONDecodeError:
        payload = {"text": response.text}
    return payload if isinstance(payload, dict) else {"text": str(payload)}


def list_models(endpoint: GatewayEndpoint, *, call_id: str, timeout: float | None = None) -> list[dict[str, Any]]:
    """List models from the Endpoint's OpenAI-compatible /models catalog."""
    url = models_url(endpoint.base_url)
    try:
        with new_client(timeout if timeout is not None else MODELS_TIMEOUT_SECONDS) as client:
            response = client.get(url, headers=_auth_headers(endpoint))
    except httpx.TimeoutException as exc:
        raise _mark_unreached(_map_timeout(exc, call_id), exc) from exc
    except httpx.HTTPError as exc:
        _log_upstream_failure("Model catalog request failed", call_id=call_id, detail=str(exc), exc_info=True)
        raise _mark_unreached(UpstreamError("Model catalog request failed", call_id=call_id), exc) from exc
    _raise_for_status(response, call_id)
    payload = response.json()
    raw_models = payload.get("data", payload.get("models", [])) if isinstance(payload, dict) else payload
    if not isinstance(raw_models, list):
        return []
    return [
        {
            "id": model if isinstance(model, str) else model.get("id", ""),
            "name": model if isinstance(model, str) else model.get("name") or model.get("id", ""),
        }
        for model in raw_models
        if (isinstance(model, str) and model) or (isinstance(model, dict) and model.get("id"))
    ]


def fetch_models_url(
    url: str,
    *,
    api_key: str,
    resolved_address: str,
    timeout: float | None = None,
) -> list[dict[str, Any]]:
    """Fetch a pinned models catalog URL without following redirects."""
    parsed = urlparse(url)
    hostname = parsed.hostname
    if not hostname:
        return []
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    pinned_host = f"[{resolved_address}]" if ":" in resolved_address else resolved_address
    pinned_url = parsed._replace(netloc=f"{pinned_host}:{port}").geturl()
    with httpx.Client(
        timeout=timeout if timeout is not None else MODELS_TIMEOUT_SECONDS,
        follow_redirects=False,
        trust_env=False,
    ) as client:
        request = client.build_request(
            "GET",
            pinned_url,
            headers={"Authorization": f"Bearer {api_key}", "Host": parsed.netloc},
            extensions={"sni_hostname": hostname},
        )
        response = client.send(request)
    if not (200 <= response.status_code < 300):
        detail = _error_detail(response)
        _log_upstream_failure(
            "Model catalog upstream returned an error response",
            call_id=None,
            status_code=response.status_code,
            detail=detail,
        )
        raise _upstream_error(
            response.status_code, detail, message=f"Upstream returned HTTP {response.status_code}"
        )
    payload = response.json()
    raw_models = payload.get("data", payload.get("models", [])) if isinstance(payload, dict) else payload
    if not isinstance(raw_models, list):
        return []
    return [
        {
            "id": model if isinstance(model, str) else model.get("id", ""),
            "name": model if isinstance(model, str) else model.get("name") or model.get("id", ""),
        }
        for model in raw_models
        if (isinstance(model, str) and model) or (isinstance(model, dict) and model.get("id"))
    ]
