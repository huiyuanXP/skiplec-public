"""Synchronous calls to in-process MCP servers."""

from __future__ import annotations

import asyncio
import json
from builtins import BaseExceptionGroup
from collections.abc import Callable, Coroutine
from concurrent.futures import Future, wait
from threading import Event, Thread
from time import monotonic
from typing import TYPE_CHECKING, Any, TypeVar, cast

import anyio

if TYPE_CHECKING:
    from mcp import types
    from mcp.client.client import Client
    from mcp.server.mcpserver import MCPServer

T = TypeVar("T")
Progress = Callable[[float, float | None, str | None], None]


class ToolFailed(Exception):
    """The server handled the request but the tool failed."""


class ServerUnavailable(Exception):
    """The host could not communicate with the server."""


def _run(
    server: MCPServer,
    request: Callable[[Client], Coroutine[Any, Any, T]],
    timeout: float,
    should_stop: Callable[[], bool] | None = None,
) -> T:
    from mcp.client.client import Client

    async def connected() -> T:
        async with Client(server, validate_tool_results=False) as client:
            return await request(client)

    result: Future[T] = Future()

    def worker() -> None:
        try:
            result.set_result(anyio.run(connected))
        except BaseException as exc:
            result.set_exception(exc)

    # A tool can re-enter the kernel and call another tool on its event loop.
    # A daemon also lets the caller revoke its grant while a blocked tool unwinds.
    deadline = monotonic() + timeout
    if should_stop and should_stop():
        raise asyncio.CancelledError
    if monotonic() < deadline:
        Thread(target=worker, daemon=True).start()
    while True:
        left = deadline - monotonic()
        if left <= 0:
            raise ToolFailed(f"Plugin call timed out after {timeout:g} seconds")
        if result.done():
            break
        wait([result], timeout=min(0.5, left))
        if should_stop and should_stop():
            raise asyncio.CancelledError
    try:
        return result.result()
    except BaseException as exc:
        while isinstance(exc, BaseExceptionGroup) and len(exc.exceptions) == 1:
            exc = exc.exceptions[0]
        raise ServerUnavailable(str(exc) or type(exc).__name__) from exc


def list_tools(server: MCPServer) -> list[types.Tool]:
    async def listing(client: Client) -> list[types.Tool]:
        tools = []
        cursor = None
        while True:
            page = await client.list_tools(cursor=cursor)
            tools.extend(page.tools)
            cursor = page.next_cursor
            if not cursor:
                return tools

    return _run(server, listing, 10.0)


def read_resource(server: MCPServer, uri: str) -> str | None:
    from mcp import types

    async def read(client: Client) -> str | None:
        cursor = None
        while True:
            page = await client.list_resources(cursor=cursor)
            if any(str(item.uri) == uri for item in page.resources):
                resource = await client.read_resource(uri)
                (content,) = resource.contents
                if not isinstance(content, types.TextResourceContents):
                    raise ValueError(f"Expected text from {uri}")
                return content.text
            cursor = page.next_cursor
            if not cursor:
                return None

    return _run(server, read, 10.0)


def call_tool(
    server: MCPServer,
    name: str,
    arguments: dict[str, Any],
    *,
    token: str | None,
    timeout: float,
    meta: dict[str, Any] | None = None,
    should_stop: Callable[[], bool] | None = None,
    on_progress: Progress | None = None,
) -> dict[str, Any]:
    from skiplec_sdk.plugin import TOKEN_META

    metadata = dict(meta or {})
    metadata.pop(TOKEN_META, None)
    if token is not None:
        metadata[TOKEN_META] = token

    finished = Event()

    async def progress(progress: float, total: float | None, message: str | None) -> None:
        if on_progress and not finished.is_set():
            on_progress(progress, total, message)

    async def call(client: Client) -> types.CallToolResult:
        return await client.call_tool(
            name,
            arguments,
            meta=cast("types.RequestParamsMeta", metadata),
            progress_callback=progress if on_progress else None,
        )

    try:
        result = _run(server, call, timeout, should_stop)
    finally:
        finished.set()
    texts = [block.text for block in result.content if block.type == "text"]
    text = "\n".join(texts)
    if result.is_error:
        # MCP prefixes the message a tool wrote for its user.
        raise ToolFailed(text.removeprefix(f"Error executing tool {name}: ") or f"{name} failed")
    if isinstance(result.structured_content, dict):
        return result.structured_content
    if len(texts) == 1:
        try:
            value = json.loads(text)
        except ValueError:
            return {"text": text}
        if isinstance(value, dict):
            return value
    return {"text": text}
