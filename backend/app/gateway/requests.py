"""Request parsing and validation shared by the gateway HTTP routes and Node loopback."""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from typing import Any

from .errors import GatewayRequestError

DEFAULT_TEMPERATURE = 0.7
MAX_TEMPERATURE = 2.0
MAX_AGENT_REQUEST_BYTES = 32 * 1024 * 1024

_CHAT_ALLOWED_FIELDS = frozenset(
    {
        "model",
        "provider",
        "capability",
        "messages",
        "max_tokens",
        "max_completion_tokens",
        "temperature",
        "stream",
        "tools",
        "stream_options",
        "store",
        "stop",
        "top_p",
        "presence_penalty",
        "frequency_penalty",
        "response_format",
        "tool_choice",
        "parallel_tool_calls",
        "reasoning_effort",
        "seed",
        "user",
        "logit_bias",
    }
)
_ANTHROPIC_ALLOWED_FIELDS = frozenset(
    {
        "model",
        "provider",
        "capability",
        "messages",
        "system",
        "max_tokens",
        "temperature",
        "stream",
        "tools",
        "top_p",
        "stop_sequences",
        "metadata",
    }
)
_RESPONSES_ALLOWED_FIELDS = frozenset(
    {
        "model",
        "provider",
        "capability",
        "input",
        "instructions",
        "max_output_tokens",
        "temperature",
        "stream",
        "tools",
        "top_p",
        "user",
        "tool_choice",
        "parallel_tool_calls",
        "metadata",
        "store",
        "stream_options",
    }
)


@dataclass(frozen=True)
class ParsedChatRequest:
    """A validated request ready for one gateway call."""

    model: str
    messages: list[dict[str, Any]]
    tools: list[dict[str, Any]] | None
    max_tokens: int | None
    temperature: float
    stream: bool
    extra: dict[str, Any]
    provider: str | None = None
    capability: str | None = None


def parse_json_object(raw: bytes | str) -> dict[str, Any]:
    """Decode one JSON object body, rejecting empty, invalid or non-object payloads."""
    if not raw:
        raise GatewayRequestError("Request body is required")
    try:
        body = json.loads(raw)
    except (TypeError, ValueError, UnicodeDecodeError) as exc:
        raise GatewayRequestError("Invalid JSON body") from exc
    if not isinstance(body, dict):
        raise GatewayRequestError("JSON object body required")
    return body


def _reject_unknown_fields(body: dict[str, Any], allowed: frozenset[str]) -> None:
    for key in body:
        if key not in allowed:
            name = key if len(key) <= 64 else f"{key[:61]}..."
            raise GatewayRequestError(f"Unsupported request field: {name}")


def _parse_optional_string(body: dict[str, Any], field: str, *, allow_empty: bool = False) -> str | None:
    if field not in body or body[field] is None:
        if field in body:
            raise GatewayRequestError(f"{field} must be a string")
        return None
    value = body[field]
    if not isinstance(value, str):
        raise GatewayRequestError(f"{field} must be a string")
    stripped = value.strip()
    if not stripped and not allow_empty:
        raise GatewayRequestError(f"{field} must not be empty")
    return stripped or None


def _parse_model(body: dict[str, Any]) -> str:
    model = body.get("model")
    if not isinstance(model, str) or not model.strip():
        raise GatewayRequestError("model is required")
    return model


def _parse_stream(body: dict[str, Any]) -> bool:
    if "stream" not in body:
        return False
    stream = body["stream"]
    if not isinstance(stream, bool):
        raise GatewayRequestError("stream must be a boolean")
    return stream


def _parse_temperature(body: dict[str, Any]) -> float:
    if "temperature" not in body:
        return DEFAULT_TEMPERATURE
    temperature = body["temperature"]
    if (
        isinstance(temperature, bool)
        or not isinstance(temperature, (int, float))
        or not math.isfinite(float(temperature))
    ):
        raise GatewayRequestError("temperature must be a number")
    value = float(temperature)
    if value < 0 or value > MAX_TEMPERATURE:
        raise GatewayRequestError(f"temperature must be between 0 and {MAX_TEMPERATURE}")
    return value


def _parse_positive_int(value: Any, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise GatewayRequestError(f"{field} must be a positive integer")
    return value


def _parse_token_limit(body: dict[str, Any], fields: tuple[str, ...]) -> int | None:
    present = [(field, body[field]) for field in fields if field in body]
    if not present:
        return None
    parsed = [(field, _parse_positive_int(value, field)) for field, value in present]
    if len(parsed) > 1 and len({value for _, value in parsed}) > 1:
        raise GatewayRequestError(f"Specify only one of {' and '.join(fields)}")
    return parsed[0][1]


def _parse_optional_number(body: dict[str, Any], field: str, *, minimum: float, maximum: float) -> float | None:
    if field not in body:
        return None
    value = body[field]
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise GatewayRequestError(f"{field} must be a number")
    number = float(value)
    if number < minimum or number > maximum:
        raise GatewayRequestError(f"{field} must be between {minimum} and {maximum}")
    return number


def _parse_optional_bool(body: dict[str, Any], field: str) -> bool | None:
    if field not in body:
        return None
    value = body[field]
    if not isinstance(value, bool):
        raise GatewayRequestError(f"{field} must be a boolean")
    return value


def _validate_content_part(part: dict[str, Any], field: str) -> None:
    part_type = part.get("type")
    if part_type == "image_url":
        image_url = part.get("image_url")
        if not isinstance(image_url, dict):
            raise GatewayRequestError(f"{field}.image_url must be an object")
        url = image_url.get("url")
        if not isinstance(url, str) or not url.strip():
            raise GatewayRequestError(f"{field}.image_url.url must be a non-empty string")
    elif part_type == "input_image":
        image_url = part.get("image_url")
        if not isinstance(image_url, str) or not image_url.strip():
            raise GatewayRequestError(f"{field}.image_url must be a non-empty string")


def validate_messages(raw: Any, label: str = "messages", *, allow_none_content: bool = True) -> list[dict[str, Any]]:
    """Validate a chat-style message list and reject malformed elements with 400."""
    if not isinstance(raw, list) or not raw:
        raise GatewayRequestError(f"{label} must be a non-empty list")
    messages: list[dict[str, Any]] = []
    for index, message in enumerate(raw):
        if not isinstance(message, dict):
            raise GatewayRequestError(f"{label}[{index}] must be an object")
        role = message.get("role")
        if not isinstance(role, str) or not role.strip():
            raise GatewayRequestError(f"{label}[{index}].role must be a non-empty string")
        content = message.get("content")
        if content is None:
            if not allow_none_content:
                raise GatewayRequestError(f"{label}[{index}].content is required")
        elif isinstance(content, list):
            for part_index, part in enumerate(content):
                if not isinstance(part, dict):
                    raise GatewayRequestError(f"{label}[{index}].content[{part_index}] must be an object")
                _validate_content_part(part, f"{label}[{index}].content[{part_index}]")
        elif not isinstance(content, str):
            raise GatewayRequestError(f"{label}[{index}].content must be a string, list or null")
        tool_calls = message.get("tool_calls")
        if tool_calls is not None:
            if not isinstance(tool_calls, list):
                raise GatewayRequestError(f"{label}[{index}].tool_calls must be a list")
            for call_index, tool_call in enumerate(tool_calls):
                if not isinstance(tool_call, dict):
                    raise GatewayRequestError(f"{label}[{index}].tool_calls[{call_index}] must be an object")
                function = tool_call.get("function")
                if function is not None and not isinstance(function, dict):
                    raise GatewayRequestError(
                        f"{label}[{index}].tool_calls[{call_index}].function must be an object"
                    )
        messages.append(message)
    return messages


def _parse_chat_tools(raw: Any) -> list[dict[str, Any]] | None:
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise GatewayRequestError("tools must be a list")
    tools: list[dict[str, Any]] = []
    for index, tool in enumerate(raw):
        if not isinstance(tool, dict):
            raise GatewayRequestError(f"tools[{index}] must be an object")
        if tool.get("type") != "function":
            raise GatewayRequestError(f"Tool type {tool.get('type')!r} is not supported by chat completions endpoints")
        function = tool.get("function")
        if not isinstance(function, dict):
            raise GatewayRequestError(f"tools[{index}].function must be an object")
        name = function.get("name")
        if not isinstance(name, str) or not name.strip():
            raise GatewayRequestError(f"tools[{index}].function.name must be a non-empty string")
        if "parameters" in function and not isinstance(function["parameters"], (dict, type(None))):
            raise GatewayRequestError(f"tools[{index}].function.parameters must be an object")
        tools.append(tool)
    return tools


def _parse_chat_extra(body: dict[str, Any]) -> dict[str, Any]:
    extra: dict[str, Any] = {}
    if "stop" in body:
        stop = body["stop"]
        if isinstance(stop, str) and stop:
            extra["stop"] = stop
        elif isinstance(stop, list) and all(isinstance(item, str) and item for item in stop):
            extra["stop"] = stop
        else:
            raise GatewayRequestError("stop must be a non-empty string or list of strings")
    if "top_p" in body:
        extra["top_p"] = _parse_optional_number(body, "top_p", minimum=0.0, maximum=1.0)
    if "presence_penalty" in body:
        extra["presence_penalty"] = _parse_optional_number(body, "presence_penalty", minimum=-2.0, maximum=2.0)
    if "frequency_penalty" in body:
        extra["frequency_penalty"] = _parse_optional_number(body, "frequency_penalty", minimum=-2.0, maximum=2.0)
    if "response_format" in body:
        if not isinstance(body["response_format"], dict):
            raise GatewayRequestError("response_format must be an object")
        extra["response_format"] = body["response_format"]
    if "tool_choice" in body:
        tool_choice = body["tool_choice"]
        if not isinstance(tool_choice, (str, dict)) or (isinstance(tool_choice, str) and not tool_choice):
            raise GatewayRequestError("tool_choice must be a non-empty string or object")
        extra["tool_choice"] = tool_choice
    if "parallel_tool_calls" in body:
        extra["parallel_tool_calls"] = _parse_optional_bool(body, "parallel_tool_calls")
    if "reasoning_effort" in body:
        effort = body["reasoning_effort"]
        if not isinstance(effort, str) or not effort.strip():
            raise GatewayRequestError("reasoning_effort must be a non-empty string")
        extra["reasoning_effort"] = effort
    if "seed" in body:
        seed = body["seed"]
        if isinstance(seed, bool) or not isinstance(seed, int):
            raise GatewayRequestError("seed must be an integer")
        extra["seed"] = seed
    if "user" in body:
        if not isinstance(body["user"], str):
            raise GatewayRequestError("user must be a string")
        extra["user"] = body["user"]
    if "logit_bias" in body:
        if not isinstance(body["logit_bias"], dict):
            raise GatewayRequestError("logit_bias must be an object")
        extra["logit_bias"] = body["logit_bias"]
    if "stream_options" in body and not isinstance(body["stream_options"], dict):
        raise GatewayRequestError("stream_options must be an object")
    if "store" in body and not isinstance(body["store"], bool):
        raise GatewayRequestError("store must be a boolean")
    return extra


def parse_chat_request(body: Any) -> ParsedChatRequest:
    """Validate an OpenAI-compatible chat completions request."""
    if not isinstance(body, dict):
        raise GatewayRequestError("JSON object body required")
    _reject_unknown_fields(body, _CHAT_ALLOWED_FIELDS)
    messages = validate_messages(body.get("messages"))
    tools = _parse_chat_tools(body.get("tools")) if "tools" in body else None
    return ParsedChatRequest(
        model=_parse_model(body),
        messages=messages,
        tools=tools,
        max_tokens=_parse_token_limit(body, ("max_tokens", "max_completion_tokens")),
        temperature=_parse_temperature(body),
        stream=_parse_stream(body),
        extra=_parse_chat_extra(body),
        provider=_parse_optional_string(body, "provider"),
        capability=_parse_optional_string(body, "capability"),
    )


def _validate_content_blocks(blocks: list[Any], label: str) -> None:
    for index, block in enumerate(blocks):
        if not isinstance(block, dict):
            raise GatewayRequestError(f"{label}[{index}] must be an object")
        _validate_content_part(block, f"{label}[{index}]")


def _anthropic_to_chat_messages(
    messages: list[dict[str, Any]], system: Any
) -> tuple[list[dict[str, Any]], list[dict[str, Any]] | None]:
    converted: list[dict[str, Any]] = []
    if system:
        if isinstance(system, str):
            converted.append({"role": "system", "content": system})
        elif isinstance(system, list):
            text = "".join(
                str(block.get("text", "")) for block in system if isinstance(block, dict) and block.get("type") == "text"
            )
            if text:
                converted.append({"role": "system", "content": text})
    for message in messages:
        role = message.get("role")
        content = message.get("content")
        if isinstance(content, str):
            converted.append({"role": role, "content": content})
            continue
        if not isinstance(content, list):
            continue
        text_parts: list[dict[str, Any]] = []
        tool_calls: list[dict[str, Any]] = []
        for block in content:
            block_type = block.get("type")
            if block_type == "text":
                text_parts.append({"type": "text", "text": str(block.get("text", ""))})
            elif block_type == "image":
                source = block.get("source") or {}
                if isinstance(source, dict) and source.get("type") == "base64":
                    media_type = source.get("media_type", "image/png")
                    text_parts.append(
                        {
                            "type": "image_url",
                            "image_url": {"url": f"data:{media_type};base64,{source.get('data', '')}"},
                        }
                    )
                elif isinstance(source, dict) and source.get("url"):
                    text_parts.append({"type": "image_url", "image_url": {"url": source["url"]}})
            elif block_type == "tool_use":
                tool_calls.append(
                    {
                        "id": str(block.get("id", "")),
                        "type": "function",
                        "function": {
                            "name": str(block.get("name", "")),
                            "arguments": json.dumps(block.get("input") or {}, ensure_ascii=False),
                        },
                    }
                )
            elif block_type == "tool_result":
                tool_content = block.get("content")
                if isinstance(tool_content, list):
                    tool_content = "".join(
                        str(part.get("text", "")) for part in tool_content if isinstance(part, dict)
                    )
                    if any(not isinstance(part, dict) for part in block.get("content") or []):
                        raise GatewayRequestError("tool_result content blocks must be objects")
                converted.append(
                    {
                        "role": "tool",
                        "tool_call_id": str(block.get("tool_use_id", "")),
                        "content": tool_content if isinstance(tool_content, str) else str(tool_content or ""),
                    }
                )
        if role == "assistant" and (text_parts or tool_calls):
            text = "".join(str(part.get("text", "")) for part in text_parts)
            assistant: dict[str, Any] = {"role": "assistant", "content": text or None}
            if tool_calls:
                assistant["tool_calls"] = tool_calls
            converted.append(assistant)
        elif text_parts:
            text = "".join(str(part.get("text", "")) for part in text_parts if part.get("type") == "text")
            image_parts = [part for part in text_parts if part.get("type") == "image_url"]
            if image_parts:
                content_out: Any = ([{"type": "text", "text": text}] if text else []) + image_parts
                converted.append({"role": role, "content": content_out})
            else:
                converted.append({"role": role, "content": text})
    return converted, None


def _parse_anthropic_tools(raw: Any) -> list[dict[str, Any]] | None:
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise GatewayRequestError("tools must be a list")
    tools: list[dict[str, Any]] = []
    for index, tool in enumerate(raw):
        if not isinstance(tool, dict):
            raise GatewayRequestError(f"tools[{index}] must be an object")
        tool_type = tool.get("type")
        if tool_type not in (None, "custom"):
            raise GatewayRequestError(
                f"Tool type {tool_type!r} is not supported by Anthropic messages endpoints"
            )
        name = tool.get("name")
        if not isinstance(name, str) or not name.strip():
            raise GatewayRequestError(f"tools[{index}].name must be a non-empty string")
        if "input_schema" in tool and not isinstance(tool["input_schema"], (dict, type(None))):
            raise GatewayRequestError(f"tools[{index}].input_schema must be an object")
        tools.append(
            {
                "type": "function",
                "function": {
                    "name": name,
                    "description": str(tool.get("description", "")),
                    "parameters": tool.get("input_schema") if isinstance(tool.get("input_schema"), dict) else {},
                },
            }
        )
    return tools


def parse_anthropic_request(body: Any) -> ParsedChatRequest:
    """Validate an Anthropic Messages request and convert it to chat messages."""
    if not isinstance(body, dict):
        raise GatewayRequestError("JSON object body required")
    _reject_unknown_fields(body, _ANTHROPIC_ALLOWED_FIELDS)
    raw_messages = body.get("messages")
    if not isinstance(raw_messages, list) or not raw_messages:
        raise GatewayRequestError("messages must be a non-empty list")
    for index, message in enumerate(raw_messages):
        if not isinstance(message, dict):
            raise GatewayRequestError(f"messages[{index}] must be an object")
    messages = validate_messages(raw_messages, allow_none_content=False)
    system = body.get("system")
    if system is not None:
        if isinstance(system, list):
            _validate_content_blocks(system, "system")
        elif not isinstance(system, str):
            raise GatewayRequestError("system must be a string or list of objects")
    tools = _parse_anthropic_tools(body.get("tools")) if "tools" in body else None
    converted, _ = _anthropic_to_chat_messages(messages, system)
    if not converted:
        raise GatewayRequestError("messages must contain user content")
    extra: dict[str, Any] = {}
    if "top_p" in body:
        extra["top_p"] = _parse_optional_number(body, "top_p", minimum=0.0, maximum=1.0)
    if "stop_sequences" in body:
        stop_sequences = body["stop_sequences"]
        if not isinstance(stop_sequences, list) or not all(
            isinstance(item, str) and item for item in stop_sequences
        ):
            raise GatewayRequestError("stop_sequences must be a list of strings")
        if stop_sequences:
            extra["stop"] = stop_sequences
    if "metadata" in body and not isinstance(body["metadata"], dict):
        raise GatewayRequestError("metadata must be an object")
    return ParsedChatRequest(
        model=_parse_model(body),
        messages=converted,
        tools=tools,
        max_tokens=_parse_token_limit(body, ("max_tokens",)),
        temperature=_parse_temperature(body),
        stream=_parse_stream(body),
        extra=extra,
        provider=_parse_optional_string(body, "provider"),
        capability=_parse_optional_string(body, "capability"),
    )


@dataclass(frozen=True)
class ParsedResponsesRequest:
    """A validated Responses request before protocol-specific tool conversion."""

    model: str
    messages: list[dict[str, Any]]
    tools: list[dict[str, Any]] | None
    max_tokens: int | None
    temperature: float
    stream: bool
    extra: dict[str, Any]
    provider: str | None = None
    capability: str | None = None


def _responses_to_chat_messages(body: dict[str, Any]) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    instructions = body.get("instructions")
    if isinstance(instructions, str) and instructions:
        messages.append({"role": "system", "content": instructions})
    raw_input = body.get("input")
    if isinstance(raw_input, str):
        messages.append({"role": "user", "content": raw_input})
    elif isinstance(raw_input, list):
        for item in raw_input:
            item_type = item.get("type")
            if item_type == "function_call_output":
                messages.append(
                    {"role": "tool", "tool_call_id": item.get("call_id", ""), "content": str(item.get("output", ""))}
                )
            elif item_type == "function_call":
                messages.append(
                    {
                        "role": "assistant",
                        "content": None,
                        "tool_calls": [
                            {
                                "id": item.get("call_id", ""),
                                "type": "function",
                                "function": {"name": item.get("name", ""), "arguments": item.get("arguments", "{}")},
                            }
                        ],
                    }
                )
            elif item.get("role"):
                content = item.get("content")
                if isinstance(content, list):
                    content = [
                        {"type": "image_url", "image_url": {"url": part.get("image_url", "")}}
                        if part.get("type") == "input_image"
                        else {"type": "text", "text": str(part.get("text", ""))}
                        for part in content
                    ]
                messages.append({"role": item["role"], "content": content})
    return messages


def _validate_responses_input(raw: Any) -> None:
    if isinstance(raw, str):
        return
    if not isinstance(raw, list) or not raw:
        raise GatewayRequestError("input must be a string or non-empty list")
    for index, item in enumerate(raw):
        if not isinstance(item, dict):
            raise GatewayRequestError(f"input[{index}] must be an object")
        if "role" in item and item.get("type") not in {"function_call", "function_call_output"}:
            role = item.get("role")
            if not isinstance(role, str) or not role.strip():
                raise GatewayRequestError(f"input[{index}].role must be a non-empty string")
        content = item.get("content")
        if content is not None:
            if isinstance(content, list):
                _validate_content_blocks(content, f"input[{index}].content")
            elif not isinstance(content, str):
                raise GatewayRequestError(f"input[{index}].content must be a string or list")


def _parse_responses_extra(body: dict[str, Any]) -> dict[str, Any]:
    extra: dict[str, Any] = {}
    if "top_p" in body:
        extra["top_p"] = _parse_optional_number(body, "top_p", minimum=0.0, maximum=1.0)
    if "user" in body:
        if not isinstance(body["user"], str):
            raise GatewayRequestError("user must be a string")
        extra["user"] = body["user"]
    if "tool_choice" in body:
        tool_choice = body["tool_choice"]
        if not isinstance(tool_choice, (str, dict)) or (isinstance(tool_choice, str) and not tool_choice):
            raise GatewayRequestError("tool_choice must be a non-empty string or object")
        extra["tool_choice"] = tool_choice
    if "parallel_tool_calls" in body:
        extra["parallel_tool_calls"] = _parse_optional_bool(body, "parallel_tool_calls")
    if "metadata" in body and not isinstance(body["metadata"], dict):
        raise GatewayRequestError("metadata must be an object")
    if "stream_options" in body and not isinstance(body["stream_options"], dict):
        raise GatewayRequestError("stream_options must be an object")
    if "store" in body and not isinstance(body["store"], bool):
        raise GatewayRequestError("store must be a boolean")
    return extra


def _parse_responses_tools(raw: Any) -> list[dict[str, Any]] | None:
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise GatewayRequestError("tools must be a list")
    tools: list[dict[str, Any]] = []
    for index, tool in enumerate(raw):
        if not isinstance(tool, dict):
            raise GatewayRequestError(f"tools[{index}] must be an object")
        tool_type = tool.get("type")
        if tool_type != "function":
            raise GatewayRequestError(
                f"Tool type {tool_type!r} is not supported by responses endpoints"
            )
        function = tool.get("function")
        if function is not None:
            if not isinstance(function, dict):
                raise GatewayRequestError(f"tools[{index}].function must be an object")
            name = function.get("name")
            if not isinstance(name, str) or not name.strip():
                raise GatewayRequestError(f"tools[{index}].function.name must be a non-empty string")
            parameters = function.get("parameters")
        else:
            name = tool.get("name")
            if not isinstance(name, str) or not name.strip():
                raise GatewayRequestError(f"tools[{index}].name must be a non-empty string")
            parameters = tool.get("parameters")
        if parameters is not None and not isinstance(parameters, dict):
            raise GatewayRequestError(f"tools[{index}].parameters must be an object")
        tools.append(tool)
    return tools


def parse_responses_request(body: Any) -> ParsedResponsesRequest:
    """Validate a Responses API request and convert input items to chat messages."""
    if not isinstance(body, dict):
        raise GatewayRequestError("JSON object body required")
    _reject_unknown_fields(body, _RESPONSES_ALLOWED_FIELDS)
    if "instructions" in body and not isinstance(body["instructions"], str):
        raise GatewayRequestError("instructions must be a string")
    if "input" not in body or body["input"] is None:
        raise GatewayRequestError("input is required")
    _validate_responses_input(body["input"])
    messages = _responses_to_chat_messages(body)
    if not messages:
        raise GatewayRequestError("input is required")
    tools = _parse_responses_tools(body.get("tools"))
    return ParsedResponsesRequest(
        model=_parse_model(body),
        messages=messages,
        tools=tools,
        max_tokens=_parse_token_limit(body, ("max_output_tokens",)),
        temperature=_parse_temperature(body),
        stream=_parse_stream(body),
        extra=_parse_responses_extra(body),
        provider=_parse_optional_string(body, "provider"),
        capability=_parse_optional_string(body, "capability"),
    )


def responses_tools_to_chat(tools: Any) -> list[dict[str, Any]] | None:
    """Convert validated Responses function tool definitions to chat-completions tools."""
    if not isinstance(tools, list):
        return None
    converted: list[dict[str, Any]] = []
    for tool in tools:
        if not isinstance(tool, dict):
            raise GatewayRequestError("Each tool must be an object")
        tool_type = tool.get("type")
        if tool_type != "function":
            raise GatewayRequestError(f"Tool type {tool_type!r} is not supported by chat completions endpoints")
        if isinstance(tool.get("function"), dict):
            converted.append(tool)
            continue
        name = tool.get("name")
        if not isinstance(name, str) or not name.strip():
            raise GatewayRequestError("Each function tool needs a name")
        function: dict[str, Any] = {
            "name": name,
            "description": str(tool.get("description", "")),
            "parameters": tool.get("parameters") if isinstance(tool.get("parameters"), dict) else {},
        }
        if "strict" in tool:
            function["strict"] = tool["strict"]
        converted.append({"type": "function", "function": function})
    return converted
