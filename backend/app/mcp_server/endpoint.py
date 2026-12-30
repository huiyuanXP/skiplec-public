"""One stateless transport per application lifespan."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import TransportSecuritySettings
from starlette.types import ASGIApp, Receive, Scope, Send

from app.core.config import settings
from app.mcp_server.auth import authenticated
from app.mcp_server.server import server


@asynccontextmanager
async def run_endpoint() -> AsyncIterator[ASGIApp]:
    manager = StreamableHTTPSessionManager(
        server,
        stateless=True,
        json_response=True,
        max_request_body_size=32 * 1024 * 1024,
        security_settings=TransportSecuritySettings(validate_host=False, allowed_origins=settings.ALLOWED_ORIGINS),
    )
    async with manager.run():
        yield authenticated(manager.handle_request)


class MCPEndpoint:
    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        await scope["app"].state.mcp(scope, receive, send)
