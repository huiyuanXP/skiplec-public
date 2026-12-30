"""Bearer credentials scoped to the MCP transport."""

import anyio
from mcp.server.auth.middleware.bearer_auth import BearerAuthBackend, RequireAuthMiddleware
from mcp.server.auth.provider import AccessToken, TokenVerifier
from pydantic import Field
from starlette.authentication import AuthenticationError
from starlette.middleware.authentication import AuthenticationMiddleware
from starlette.responses import JSONResponse
from starlette.types import ASGIApp

from app.auth import access_tokens
from app.kernel.operations import OperationCaller
from app.persistence import access_tokens as store


class VerifiedToken(AccessToken):
    caller: OperationCaller = Field(repr=False, exclude=True)


def _verify(token: str) -> VerifiedToken | None:
    caller = access_tokens.verify(token)
    if not caller or not caller.token_id:
        return None
    return VerifiedToken(
        token=caller.token_id, client_id=caller.token_id, scopes=sorted(caller.scopes), caller=caller
    )


class SkiplecVerifier(TokenVerifier):
    async def verify_token(self, token: str) -> VerifiedToken | None:
        try:
            return await anyio.to_thread.run_sync(_verify, token)
        except store.AccessTokenStoreError as exc:
            raise AuthenticationError("Access token storage is temporarily unavailable") from exc


def authenticated(app: ASGIApp) -> ASGIApp:
    return AuthenticationMiddleware(
        RequireAuthMiddleware(app, required_scopes=[]),
        backend=BearerAuthBackend(SkiplecVerifier()),
        on_error=lambda conn, exc: JSONResponse({"detail": str(exc)}, status_code=503, headers={"Retry-After": "1"}),
    )
