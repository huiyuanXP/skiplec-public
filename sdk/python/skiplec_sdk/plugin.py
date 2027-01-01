"""Helpers for plugin MCP servers running inside Skiplec."""

import httpx
from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError

from .client import OperationClient, OperationError
from .contributions import Contributions

CONTRIBUTIONS_URI = "skiplec://contributions"
TOKEN_META = "skiplec/token"
_transport: httpx.BaseTransport | None = None


def contribute(server: MCPServer, contributions: Contributions) -> None:
    @server.resource(CONTRIBUTIONS_URI, mime_type="application/json")
    async def declarations() -> str:
        return contributions.model_dump_json()


def operation_meta(scope: str, undo: str = "none") -> dict[str, str]:
    return {"skiplec/scope": scope, "skiplec/undo": undo}


def use_transport(transport: httpx.BaseTransport) -> None:
    global _transport
    _transport = transport


class PluginOperationError(OperationError, ToolError):
    """MCP can show an Operation failure to the caller as a tool error."""


class PluginClient(OperationClient):
    def _call(self, name: str, input: object) -> object:
        try:
            return super()._call(name, input)
        except OperationError as exc:
            raise PluginOperationError(
                exc.operation,
                exc.code,
                exc.status,
                exc.detail,
                details=exc.details,
                retry_after=exc.retry_after,
            ) from exc


def client(ctx: Context) -> PluginClient:
    token = (ctx.request_context.meta or {}).get(TOKEN_META)
    if not isinstance(token, str) or not token:
        raise ToolError("Missing Skiplec plugin token")
    if _transport is None:
        raise ToolError("Skiplec transport is unavailable")
    http = httpx.Client(
        base_url="http://skiplec",
        transport=_transport,
        headers={"Authorization": f"Bearer {token}"},
    )
    return PluginClient(http)
