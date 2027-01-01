"""One turn run by an external Agent Provider through the gateway."""

from __future__ import annotations

import copy
import json
import math
import threading
from collections.abc import Callable
from typing import Any, TypeGuard
from uuid import uuid4

import httpx

from app.agent_sessions.kinds import TurnPlan
from app.agent_sessions.node_process import plan_tools
from app.core.config import settings
from app.gateway.agent_provider import AgentTurn
from app.gateway.capabilities import messages_capability
from app.gateway.core import prepare_chat

MCP_TIMEOUT_SECONDS = 300.0
MCP_PROTOCOL_VERSION = "2025-06-18"
MAX_FOUND_LABELS = 5


def _collect_def_refs(value: Any, refs: set[str]) -> None:
    if isinstance(value, list):
        for item in value:
            _collect_def_refs(item, refs)
        return
    if not isinstance(value, dict):
        return
    for key, child in value.items():
        if key == "$ref" and isinstance(child, str) and child.startswith("#/$defs/"):
            refs.add(child[len("#/$defs/") :])
        elif key != "$defs":
            _collect_def_refs(child, refs)


def _prune_unreferenced_defs(schema: dict[str, Any]) -> None:
    defs = schema.get("$defs")
    if not isinstance(defs, dict):
        return
    reachable: set[str] = set()
    pending: list[Any] = [schema]
    while pending:
        refs: set[str] = set()
        _collect_def_refs(pending.pop(), refs)
        for ref in refs:
            if ref in reachable:
                continue
            reachable.add(ref)
            if ref in defs:
                pending.append(defs[ref])
    for name in list(defs.keys()):
        if name not in reachable:
            del defs[name]
    if not defs:
        del schema["$defs"]


def operation_parameters(input_schema: dict[str, Any], bound_keys: list[str]) -> dict[str, Any]:
    schema = copy.deepcopy(input_schema)
    required = schema.get("required")
    if isinstance(required, list):
        kept = [key for key in required if str(key) not in bound_keys]
        if kept:
            schema["required"] = kept
        else:
            schema.pop("required", None)
    properties = schema.get("properties")
    if isinstance(properties, dict):
        for key in bound_keys:
            properties.pop(key, None)
    _prune_unreferenced_defs(schema)
    return schema


def _js_string(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return "null"
    return str(value)


def _js_number(value: Any) -> int | float | None:
    if isinstance(value, bool):
        return 1 if value else 0
    if value is None:
        return 0
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str):
        text = value.strip()
        if not text:
            return 0
        try:
            number = float(text)
        except ValueError:
            return None
    else:
        return None
    if not math.isfinite(number):
        return None
    return int(number) if number.is_integer() else number


def _started_fields(args: Any) -> dict[str, Any]:
    if not isinstance(args, dict):
        return {}
    fields: dict[str, Any] = {}
    query = args.get("query")
    if isinstance(query, str):
        fields["query"] = query
    sources = args.get("sources")
    if isinstance(sources, list):
        fields["sources"] = [_js_string(item) for item in sources]
    scope = args.get("scope")
    if isinstance(scope, str):
        fields["scope"] = scope
    pages = args.get("pages")
    if isinstance(pages, list):
        fields["pages"] = [_js_number(item) for item in pages]
    return fields


def _error_description(text: str) -> str:
    try:
        body = json.loads(text)
    except Exception:
        return text
    if not isinstance(body, dict):
        return text
    candidates = [body.get("detail"), body.get("error_description")]
    error = body.get("error")
    if isinstance(error, dict):
        candidates.append(error.get("message"))
    candidates.append(body.get("message"))
    for value in candidates:
        if value is not None:
            return value if isinstance(value, str) else text
    return text


def _content_chars(content: Any) -> int:
    if isinstance(content, str):
        return len(content)
    if not isinstance(content, list):
        return 0
    total = 0
    for part in content:
        if isinstance(part, dict) and part.get("type") == "text":
            text = part.get("text")
            if isinstance(text, str):
                total += len(text)
    return total


def _message_chars(message: dict[str, Any]) -> int:
    return _content_chars(message.get("content"))


def _convert_message(message: dict[str, Any], accepts_images: bool) -> dict[str, Any]:
    role = message.get("role")
    content = message.get("content")
    images = message.get("images")
    if accepts_images and isinstance(images, list) and images:
        parts: list[dict[str, Any]] = [{"type": "text", "text": content if isinstance(content, str) else ""}]
        for image in images:
            if not isinstance(image, dict):
                continue
            data = image.get("data")
            mime_type = image.get("mime_type")
            if isinstance(data, str) and isinstance(mime_type, str):
                parts.append(
                    {"type": "image_url", "image_url": {"url": f"data:{mime_type};base64,{data}"}}
                )
        return {"role": role, "content": parts}
    return {"role": role, "content": content if isinstance(content, str) else ""}


def _truncate_text(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    marker = f"\n…[truncated {len(text) - max_chars} chars]"
    if len(marker) >= max_chars:
        return text[:max_chars]
    return text[: max_chars - len(marker)] + marker


def _clip_content(content: list[dict[str, Any]], max_chars: int) -> list[dict[str, Any]]:
    remaining = max_chars
    clipped: list[dict[str, Any]] = []
    for block in content:
        if block.get("type") != "text":
            clipped.append(block)
            continue
        text = _truncate_text(block.get("text") or "", remaining)
        remaining = max(0, remaining - len(text))
        clipped.append({**block, "text": text})
    return clipped


def _first_text(content: list[dict[str, Any]]) -> str | None:
    for block in content:
        if block.get("type") == "text":
            text = block.get("text")
            if isinstance(text, str):
                return text
    return None


def _tool_result(result: dict[str, Any], tool: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    data = result.get("structuredContent")
    structured = data if isinstance(data, dict) else {}
    details = {"items": structured.get("items"), "truncated": structured.get("truncated")}
    blocks = result.get("content")
    blocks = blocks if isinstance(blocks, list) else []
    content: list[dict[str, Any]] = []
    if not isinstance(structured.get("content"), str):
        content = [
            {"type": "text", "text": block["text"]}
            for block in blocks
            if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str)
        ]
        return content, details
    next_offset = structured.get("next_offset")
    if structured.get("truncated") and isinstance(next_offset, (int, float)) and not isinstance(next_offset, bool):
        content.append(
            {
                "type": "text",
                "text": (
                    "This is only part of the document. To read on, call "
                    f"{tool['name']} again with the same query and sources and offset {next_offset}."
                ),
            }
        )
    content.append({"type": "text", "text": structured.get("content") or tool.get("empty_text") or ""})
    for block in blocks:
        if isinstance(block, dict) and block.get("type") == "image":
            image = {"type": "image", "data": block.get("data"), "mimeType": block.get("mimeType")}
            content.append({key: value for key, value in image.items() if value is not None})
    return content, details


def _is_number(value: Any) -> TypeGuard[float]:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _message_usage(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    input_tokens = raw.get("input_tokens")
    output_tokens = raw.get("output_tokens")
    if not _is_number(input_tokens) or not _is_number(output_tokens):
        return None
    cache_read = raw.get("cache_read_input_tokens")
    cache_write = raw.get("cache_creation_input_tokens")
    prompt_tokens = (
        input_tokens
        + (cache_read if _is_number(cache_read) else 0)
        + (cache_write if _is_number(cache_write) else 0)
    )
    return {"prompt_tokens": prompt_tokens, "completion_tokens": output_tokens, "cost": 0.0}


def _post_mcp(url: str, headers: dict[str, str], payload: dict[str, Any]) -> httpx.Response:
    with httpx.Client(timeout=MCP_TIMEOUT_SECONDS) as client:
        return client.post(url, headers=headers, json=payload)


class ExternalAgent:
    """One turn run by an external Agent Provider, reported with the same events as the built-in pi."""

    def __init__(
        self,
        clerk_user_id: str,
        plan: TurnPlan,
        token: str | None,
        emit: Callable[[dict[str, Any]], None],
        deadline: float,
    ):
        self.clerk_user_id = clerk_user_id
        self.plan = plan
        self.token = token
        self.emit = emit
        self.deadline = deadline
        self._cancel = threading.Event()
        self._lock = threading.Lock()
        self._tools = plan_tools(plan)
        self._tools_by_name = {tool["name"]: tool for tool in self._tools}
        self._steps: dict[str, dict[str, Any]] = {}
        self._notes = 0
        self._narration = ""
        self._daemon_tools = [
            {
                "name": tool["name"],
                "description": tool["description"],
                "input_schema": operation_parameters(tool["input_schema"], list(tool["bound"].keys())),
            }
            for tool in self._tools
        ]

    def _messages(self) -> list[dict[str, Any]]:
        raw = self.plan.messages
        history = list(raw[:-1]) if raw else []
        current = raw[-1] if raw else None
        total = len(self.plan.system) + sum(_message_chars(message) for message in raw)
        while history and total > self.plan.max_context_chars:
            removed = history.pop(0)
            total -= _message_chars(removed)
        messages = [{"role": "system", "content": self.plan.system}]
        for message in history:
            messages.append(_convert_message(message, self.plan.accepts_images))
        if current is not None:
            messages.append(_convert_message(current, self.plan.accepts_images))
        return messages

    def run(self) -> dict[str, Any] | None:
        messages = self._messages()
        capability = messages_capability(messages)
        prepared = prepare_chat(
            self.clerk_user_id,
            self.plan.endpoint_id,
            self.plan.model,
            capability,
            attribution=self.plan.attribution,
        )
        extra = {"reasoning_effort": self.plan.effort} if self.plan.effort else None
        turn = AgentTurn(
            tools=self._daemon_tools,
            call_tool=self.call_tool,
            session_id=self.plan.session_id,
            resume=self.plan.resume,
            mode=self.plan.mode,
            max_turns=self.plan.max_turns,
        )
        usage: Any = None
        events = prepared.stream(
            messages,
            model=self.plan.model,
            max_tokens=self.plan.max_tokens,
            temperature=self.plan.temperature,
            extra=extra,
            deadline=self.deadline,
            cancel_event=self._cancel,
            agent_turn=turn,
        )
        try:
            for event in events:
                kind = event.get("type")
                if kind == "text":
                    delta = event.get("text")
                    if isinstance(delta, str) and delta:
                        self._narration += delta
                        self.emit({"type": "text", "delta": delta})
                elif kind == "tool_call":
                    self._tool_call(event)
                elif kind == "final":
                    final_text = event.get("text")
                    self.emit({"type": "reset"})
                    if isinstance(final_text, str) and final_text:
                        self.emit({"type": "text", "delta": final_text})
                elif kind == "session":
                    session = event.get("session")
                    if isinstance(session, dict):
                        session_id = session.get("id")
                        harness_session_id = session.get("harness_session_id")
                        if isinstance(session_id, str) and isinstance(harness_session_id, str):
                            self.emit(
                                {
                                    "type": "meta",
                                    "agent_session": {
                                        "source": self.plan.endpoint_id,
                                        "id": session_id,
                                        "harness_session_id": harness_session_id,
                                    },
                                }
                            )
                elif kind == "usage":
                    usage = event.get("usage")
        finally:
            close = getattr(events, "close", None)
            if callable(close):
                close()
        return _message_usage(usage)

    def _tool_call(self, event: dict[str, Any]) -> None:
        call_id = str(event.get("id") or "")
        name = str(event.get("name") or "")
        arguments = event.get("arguments")
        narration = self._narration.strip()
        self._narration = ""
        if narration:
            self._notes += 1
            self.emit({"type": "step", "step": {"kind": "note", "id": f"note-{self._notes}", "text": narration}})
        step = {
            "kind": "tool",
            "id": call_id,
            "tool": name,
            "status": "running",
            **_started_fields(arguments),
        }
        with self._lock:
            self._steps[call_id] = step
        self.emit({"type": "step", "step": step})

    def call_tool(self, call_id: str, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            started = self._steps.get(call_id)
        if started is None:
            started = {
                "kind": "tool",
                "id": call_id,
                "tool": name,
                "status": "running",
                **_started_fields(arguments),
            }
        tool = self._tools_by_name.get(name)
        if tool is None:
            message = f"Unknown agent tool: {name}"
            content = _clip_content([{"type": "text", "text": message}], self.plan.max_tool_result_chars)
            self._finish_error_step(started, _first_text(content) or message)
            return {"content": content, "is_error": True}
        args = arguments if isinstance(arguments, dict) else {}
        filtered = {key: value for key, value in args.items() if key not in tool["bound"]}
        merged = {**filtered, **tool["bound"]}
        try:
            result = self._mcp_call(tool["operation"], merged)
        except Exception as exc:
            message = str(exc)
            content = _clip_content([{"type": "text", "text": message}], self.plan.max_tool_result_chars)
            self._finish_error_step(started, _first_text(content) or message)
            return {"content": content, "is_error": True}
        content, details = _tool_result(result, tool)
        content = _clip_content(content, self.plan.max_tool_result_chars)
        self._finish_done_step(started, details)
        return {"content": content, "is_error": False}

    def _mcp_call(self, operation: str, arguments: dict[str, Any]) -> dict[str, Any]:
        payload = {
            "jsonrpc": "2.0",
            "id": str(uuid4()),
            "method": "tools/call",
            "params": {"name": operation, "arguments": arguments},
        }
        headers = {
            "Accept": "application/json, text/event-stream",
            "Content-Type": "application/json",
            "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        response = _post_mcp(settings.AGENT_MCP_URL, headers, payload)
        if not response.is_success:
            message = _error_description(response.text) or f"MCP HTTP {response.status_code}"
            raise RuntimeError(message)
        body = response.json()
        if isinstance(body, dict) and body.get("error"):
            error = body["error"]
            raise RuntimeError(str(error.get("message")) if isinstance(error, dict) else str(error))
        result = body.get("result") if isinstance(body, dict) else None
        if not isinstance(result, dict):
            raise RuntimeError(f"MCP tool {operation} failed")
        if result.get("isError"):
            text = next(
                (
                    block.get("text")
                    for block in result.get("content") or []
                    if isinstance(block, dict) and block.get("type") == "text"
                ),
                None,
            )
            if isinstance(text, str) and text:
                raise RuntimeError(_error_description(text))
            raise RuntimeError(f"MCP tool {operation} failed")
        return result

    def _finish_done_step(self, started: dict[str, Any], details: dict[str, Any]) -> None:
        step = {**started, "status": "done"}
        items = details.get("items")
        if isinstance(items, list):
            labels: list[str] = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                page = item.get("page")
                label = f"p.{page}" if page is not None else item.get("label")
                if label is None:
                    continue
                text = _js_string(label)
                if text not in labels:
                    labels.append(text)
            step["found"] = {
                "count": len(items),
                "labels": labels[:MAX_FOUND_LABELS],
                "truncated": bool(details.get("truncated")),
            }
        self.emit({"type": "step", "step": step})

    def _finish_error_step(self, started: dict[str, Any], error: str) -> None:
        step = {**started, "status": "error"}
        if error:
            step["error"] = error
        self.emit({"type": "step", "step": step})

    def terminate(self) -> None:
        self._cancel.set()
