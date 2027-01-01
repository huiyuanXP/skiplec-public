"""Short-lived plugin grants and the in-process Operation transport."""

from __future__ import annotations

import asyncio
import json
import secrets
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, replace
from threading import Lock
from time import monotonic
from types import SimpleNamespace
from typing import Any

import anyio
import httpx
from starlette.requests import Request

from app.auth.dependencies import account_role_scope
from app.error_handlers import EXCEPTION_HANDLERS
from app.kernel import operations as ops
from app.kernel import plugin_registry
from app.kernel.operation_transport import error_payload, read_faults, result_json
from app.shared.logger import get_logger

logger = get_logger(__name__)


@dataclass(frozen=True)
class Grant:
    caller: ops.OperationCaller
    group_id: str | None
    expires: float
    live: Callable[[], bool] | None


_grants: dict[str, Grant] = {}
_lock = Lock()


@contextmanager
def plugin_token(
    info: plugin_registry.PluginInfo,
    caller: ops.OperationCaller,
    *,
    read_only: bool,
    group_id: str | None = None,
    ttl: float,
    live: Callable[[], bool] | None = None,
) -> Iterator[str]:
    plugin_caller = replace(
        caller,
        plugin_id=info.id,
        scopes=frozenset(scope for scope in info.permissions if caller.allows(scope)),
        write_tier="read" if read_only else caller.write_tier,
    )
    token = "skpp_" + secrets.token_urlsafe(32)
    with _lock:
        _grants[token] = Grant(plugin_caller, group_id, monotonic() + ttl, live)
    try:
        yield token
    finally:
        with _lock:
            _grants.pop(token, None)


def resolve(token: str) -> Grant | None:
    with _lock:
        grant = _grants.get(token)
    if grant is None:
        return None

    # Account settings can block on storage. Recheck the grant after releasing the lock for I/O.
    caller = grant.caller
    assert caller.plugin_id is not None
    valid = (
        monotonic() < grant.expires
        and (grant.live is None or grant.live())
        and plugin_registry.enabled(caller.user.clerk_user_id, caller.plugin_id)
    )
    with _lock:
        if valid and monotonic() < grant.expires:
            return _grants.get(token)
        _grants.pop(token, None)
        return None


def _execute(request: httpx.Request, name: str, grant: Grant) -> httpx.Response:
    try:
        payload = json.loads(request.read())
    except ValueError as exc:
        raise ops.OperationError("invalid_input", 422, "Invalid JSON") from exc
    if not isinstance(payload, dict):
        raise ops.OperationError("invalid_input", 422, "Operation input must be an object")

    op = ops._registry.get(name)
    with account_role_scope(grant.caller.user), read_faults() if op and op.side_effect == "read" else nullcontext():
        result = ops.execute_operation(name, payload, grant.caller, group_id=grant.group_id)
    return httpx.Response(200, json=result_json(result))


def _error(name: str, exc: Exception) -> dict[str, Any]:
    request = Request(
        {
            "type": "http",
            "path": f"/api/operations/{name}",
            "headers": [],
            "app": SimpleNamespace(exception_handlers=EXCEPTION_HANDLERS),
        }
    )
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return anyio.run(error_payload, request, exc)
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(anyio.run, error_payload, request, exc).result()


class KernelTransport(httpx.BaseTransport):
    def handle_request(self, request: httpx.Request) -> httpx.Response:
        _, route, name = request.url.path.rpartition("/operations/")
        plugin_id = None
        try:
            if not route or not name or "/" in name:
                raise ops.OperationError("not_found", 404, "Unknown Operation route")
            if request.method != "POST":
                raise ops.OperationError("method_not_allowed", 405, "Operations require POST")
            scheme, _, token = request.headers.get("Authorization", "").partition(" ")
            grant = resolve(token) if scheme.lower() == "bearer" else None
            if grant is None:
                raise ops.OperationError("invalid_token", 401, "Invalid or expired plugin token")
            plugin_id = grant.caller.plugin_id
            response = _execute(request, name, grant)
            code = "ok"
        except Exception as exc:
            error = _error(name, exc)
            code = error["code"]
            headers = {"Retry-After": error["retry_after"]} if "retry_after" in error else None
            response = httpx.Response(error["status"], json=error, headers=headers)
        logger.info("plugin=%s operation=%s code=%s", plugin_id, name if name in ops._registry else "unknown", code)
        return response
