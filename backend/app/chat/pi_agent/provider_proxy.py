"""Translate configured provider streams into pi Agent stream events."""

from __future__ import annotations

import json
import time
from collections.abc import Generator
from typing import Any

from app.chat.instructions import compose_chat_system_prompt
from app.chat.usage import sanitize_token_cost, sanitize_token_count
from app.gateway.capabilities import require_chat_driver
from app.gateway.service import GatewayChatService
from app.gateway.vendors import vendor_features

from .schemas import PiProxyContext, PiProxyOptions


def _value(value: Any, key: str, default: Any = None) -> Any:
    if isinstance(value, dict):
        return value.get(key, default)
    return getattr(value, key, default)


def _text_content(content: Any) -> str:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "".join(
        str(part.get("text") or "")
        for part in content
        if isinstance(part, dict) and part.get("type") in {"text", "thinking"}
    )


def _image_parts(content: Any) -> list[dict[str, Any]]:
    if not isinstance(content, list):
        return []
    return [
        {"type": "image_url", "image_url": {"url": f"data:{part.get('mimeType')};base64,{part.get('data')}"}}
        for part in content
        if isinstance(part, dict) and part.get("type") == "image" and part.get("data") and part.get("mimeType")
    ]


def _pi_system_prompt(context: PiProxyContext) -> str:
    return compose_chat_system_prompt(context.system_prompt, has_sources=bool(context.tools))


def _chat_messages(context: PiProxyContext) -> list[dict[str, Any]]:
    """OpenAI chat messages; tool-result images follow the tool messages as one user message."""
    messages: list[dict[str, Any]] = [
        {"role": "system", "content": _pi_system_prompt(context)}
    ]
    pending_images: list[dict[str, Any]] = []

    def flush_images() -> None:
        if pending_images:
            messages.append(
                {
                    "role": "user",
                    "content": [{"type": "text", "text": "Images returned by the tools:"}, *pending_images],
                }
            )
            pending_images.clear()

    for message in context.messages:
        role = message.get("role")
        if role != "toolResult":
            flush_images()
        if role == "user":
            text = _text_content(message.get("content"))
            images = _image_parts(message.get("content"))
            if images:
                content: Any = [{"type": "text", "text": text}, *images] if text else images
                messages.append({"role": "user", "content": content})
            else:
                messages.append({"role": "user", "content": text})
            continue
        if role == "assistant":
            content = message.get("content")
            blocks = content if isinstance(content, list) else []
            assistant: dict[str, Any] = {
                "role": "assistant",
                "content": _text_content(content) or None,
            }
            tool_calls = [
                {
                    "id": str(block.get("id") or ""),
                    "type": "function",
                    "function": {
                        "name": str(block.get("name") or ""),
                        "arguments": json.dumps(block.get("arguments") or {}, ensure_ascii=False),
                    },
                }
                for block in blocks
                if isinstance(block, dict) and block.get("type") == "toolCall"
            ]
            if tool_calls:
                assistant["tool_calls"] = tool_calls
            messages.append(assistant)
            continue
        if role == "toolResult":
            messages.append(
                {
                    "role": "tool",
                    "tool_call_id": str(message.get("toolCallId") or ""),
                    "name": str(message.get("toolName") or ""),
                    "content": _text_content(message.get("content")),
                }
            )
            pending_images.extend(_image_parts(message.get("content")))
    flush_images()
    return messages


def _chat_tools(context: PiProxyContext) -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.parameters,
            },
        }
        for tool in context.tools
    ]


def _empty_usage() -> dict[str, Any]:
    return {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0,
        "totalTokens": 0,
        "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0},
    }


def _assistant_message(model_id: str, provider_id: str) -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": [],
        "api": "openai-completions",
        "provider": provider_id,
        "model": model_id,
        "usage": _empty_usage(),
        "stopReason": "stop",
        "timestamp": int(time.time() * 1000),
    }


def _set_usage(message: dict[str, Any], usage: Any) -> None:
    prompt_tokens = sanitize_token_count(_value(usage, "prompt_tokens", _value(usage, "input_tokens", 0)))
    completion_tokens = sanitize_token_count(_value(usage, "completion_tokens", _value(usage, "output_tokens", 0)))
    message["usage"] = {
        **_empty_usage(),
        "input": prompt_tokens,
        "output": completion_tokens,
        "totalTokens": prompt_tokens + completion_tokens,
    }


def _parse_arguments(value: str) -> dict[str, Any]:
    try:
        parsed = json.loads(value or "{}")
    except json.JSONDecodeError:
        return {"_raw": value}
    return parsed if isinstance(parsed, dict) else {"value": parsed}


def _reasoning_extra(base_url: str, model_id: str) -> dict[str, str]:
    model = model_id.lower()
    for prefix, effort in vendor_features(base_url).minimal_effort:
        if model.startswith(prefix):
            return {"reasoning_effort": effort}
    return {}


def stream_provider_events(
    *,
    service: GatewayChatService,
    provider_id: str,
    model_id: str,
    context: PiProxyContext,
    options: PiProxyOptions,
    effort: str = "",
) -> Generator[dict[str, Any], None, None]:
    require_chat_driver(service.driver)
    message = _assistant_message(model_id, provider_id)
    message["api"] = "openai-responses" if service.driver == "openai_responses" else "openai-completions"
    yield {"type": "start"}

    messages = _chat_messages(context)
    tools = _chat_tools(context) if context.tools else None
    text_index: int | None = None
    pending_tools: dict[int, dict[str, Any]] = {}
    tool_order: list[int] = []
    finish_reason = "stop"
    call_id: str | None = None

    def pending_tool(upstream_index: int) -> dict[str, Any]:
        tool = pending_tools.get(upstream_index)
        if tool is None:
            tool = {"id": "", "name": "", "deltas": []}
            pending_tools[upstream_index] = tool
            tool_order.append(upstream_index)
        return tool

    if effort:
        extra = {"reasoning_effort": effort}
    elif options.reasoning == "minimal":
        extra = _reasoning_extra(service.prepared.endpoint.base_url, model_id)
    else:
        extra = {}
    for event in service.prepared.stream(
        messages,
        max_tokens=options.max_tokens,
        temperature=options.temperature,
        tools=tools,
        extra=extra or None,
    ):
        event_type = event.get("type")
        if event_type == "text":
            content = event.get("text")
            if not isinstance(content, str) or not content:
                continue
            if text_index is None:
                text_index = len(message["content"])
                message["content"].append({"type": "text", "text": ""})
                yield {"type": "text_start", "contentIndex": text_index}
            message["content"][text_index]["text"] += content
            yield {"type": "text_delta", "contentIndex": text_index, "delta": content}
        elif event_type == "tool_start":
            tool = pending_tool(int(event.get("index", 0) or 0))
            if event.get("id"):
                tool["id"] = str(event["id"])
            if event.get("name"):
                tool["name"] = str(event["name"])
        elif event_type == "tool_args":
            delta = str(event.get("delta", "") or "")
            if delta:
                pending_tool(int(event.get("index", 0) or 0))["deltas"].append(delta)
        elif event_type == "usage":
            usage = event.get("usage")
            if isinstance(usage, dict):
                call_id = str(usage.get("call_id") or call_id or "") or None
                _set_usage(message, usage)
                if call_id:
                    message["usage"]["callId"] = call_id
        elif event_type == "finish":
            finish_reason = str(event.get("finish_reason") or "stop")
        elif event_type == "done":
            if event.get("call_id"):
                call_id = str(event["call_id"])
            message["usage"]["cost"]["total"] = sanitize_token_cost(event.get("amount")) or 0.0

    if text_index is not None:
        yield {"type": "text_end", "contentIndex": text_index}

    # A truncated tool call has incomplete arguments and must never run; length stops the run.
    truncated = finish_reason in {"length", "max_tokens"}
    if not truncated:
        for upstream_index in tool_order:
            tool = pending_tools[upstream_index]
            content_index = len(message["content"])
            arguments = "".join(tool["deltas"])
            message["content"].append(
                {
                    "type": "toolCall",
                    "id": tool["id"],
                    "name": tool["name"],
                    "arguments": _parse_arguments(arguments),
                }
            )
            yield {
                "type": "toolcall_start",
                "contentIndex": content_index,
                "id": tool["id"],
                "toolName": tool["name"],
            }
            for delta in tool["deltas"]:
                yield {"type": "toolcall_delta", "contentIndex": content_index, "delta": delta}
            yield {"type": "toolcall_end", "contentIndex": content_index}

    if truncated:
        reason = "length"
    elif tool_order or finish_reason in {"tool_calls", "function_call"}:
        reason = "toolUse"
    else:
        reason = "stop"
    message["stopReason"] = reason
    done: dict[str, Any] = {"type": "done", "reason": reason, "usage": message["usage"]}
    if call_id:
        done["callId"] = call_id
    yield done


def error_event(
    *,
    provider_id: str,
    model_id: str,
    error_message: str | None = None,
    error_kind: str | None = None,
    call_id: str | None = None,
) -> dict[str, Any]:
    message = _assistant_message(model_id, provider_id)
    if call_id:
        message["usage"]["callId"] = call_id
    event: dict[str, Any] = {
        "type": "error",
        "reason": "error",
        "errorMessage": error_message or "An error occurred while generating the response.",
        "usage": message["usage"],
    }
    if error_kind:
        event["errorKind"] = error_kind
    if call_id:
        event["callId"] = call_id
    return event
