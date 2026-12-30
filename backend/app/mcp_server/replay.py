"""Replay MCP writes when a transport retry would repeat a change or a paid call.

Clients restart JSON-RPC counters each session, so an ID only identifies a retry
with the same token, tool and canonical arguments within a short window. A new
ID lets the model deliberately repeat the operation.
"""

import json
import re
from collections.abc import Callable
from hashlib import sha256
from time import monotonic, time
from typing import Any

import mcp_types as types
from pydantic import BaseModel, FiniteFloat

from app.gateway.billing import observe_usage
from app.kernel.operations import OperationError
from app.mcp_server.auth import VerifiedToken
from app.persistence.locking import NamedLockTimeout, held_lock
from app.shared.logger import get_logger
from app.shared.path_helper import StorageWriteError, UniversalFileHandler
from app.shared.user_paths import get_user_app_path

logger = get_logger(__name__)
_WINDOW = 600
_WAIT = 60


class _Record(BaseModel):
    started_at: FiniteFloat
    result: types.CallToolResult | None = None
    code: str | None = None


def _read(path: str) -> _Record | None:
    data = UniversalFileHandler.read_stored(path)
    return _Record.model_validate_json(data) if data is not None else None


def _write(path: str, record: _Record) -> None:
    if not UniversalFileHandler.write_file(path, record.model_dump_json(by_alias=True), require_s3_sync=True):
        raise StorageWriteError("Could not save MCP request record")


def _remove(path: str) -> None:
    if not UniversalFileHandler.remove(path, strict=True):
        raise StorageWriteError("Could not delete MCP request record")


def _purge(directory: str) -> None:
    cutoff = time() - _WINDOW
    for entry in UniversalFileHandler.list_tree(directory).entries:
        filename = entry["path"]
        if not re.fullmatch(r"[0-9a-f]{64}\.json", filename):
            continue
        if entry["modified_at"] is not None and entry["modified_at"] > cutoff:
            continue
        key = filename[:-5]
        path = f"{directory}/{filename}"
        try:
            # A new call can replace an expired record between listing and deletion.
            with held_lock(f"mcp:{key}", wait=False):
                record = _read(path)
                if record and record.started_at <= cutoff:
                    _remove(path)
        except NamedLockTimeout:
            continue
        except Exception as exc:
            logger.warning("Could not purge MCP result %s: %s", key, type(exc).__name__)


def _cacheable(error: dict[str, Any]) -> bool:
    status = error["status"]
    if not 400 <= status < 500 or "retry_after" in error or status in (408, 423, 425, 429):
        return False
    # Busy jobs use the same conflict code as a stale edit, which has a definitive server version.
    details = error.get("details")
    return status != 409 or (isinstance(details, dict) and "server_version" in details)


def run_write(
    token: VerifiedToken,
    request_id: str | int | None,
    params: types.CallToolRequestParams,
    invoke: Callable[[], tuple[types.CallToolResult, dict[str, Any] | None]],
) -> tuple[types.CallToolResult, str]:
    canonical = json.dumps([token.token, request_id, params.name, params.arguments or {}], sort_keys=True)
    key = sha256(canonical.encode()).hexdigest()
    directory = get_user_app_path(token.caller.user.username, ".mcp_requests")
    path = f"{directory}/{key}.json"
    deadline = monotonic() + _WAIT

    def check_deadline() -> bool:
        if monotonic() >= deadline:
            raise OperationError("unavailable", 503, "Request in progress, retry shortly", headers={"Retry-After": "1"})
        return False

    with held_lock(f"mcp:{key}", should_stop=check_deadline):
        try:
            record = _read(path)
        except Exception as exc:
            raise OperationError(
                "unavailable", 503, "Could not read MCP result, retry shortly", headers={"Retry-After": "1"}
            ) from exc
        started_at = time()
        if record and started_at - record.started_at < _WINDOW:
            if record.result is None or record.code is None:
                raise OperationError(
                    "result_unknown",
                    409,
                    "The previous result is unknown. Check the current target state or job status "
                    "before trying again with a new request ID.",
                )
            return record.result, record.code

        # A durable claim protects paid calls even if the process exits before saving the result.
        try:
            _write(path, _Record(started_at=started_at))
        except Exception as exc:
            raise OperationError(
                "unavailable", 503, "Could not claim MCP request, retry shortly", headers={"Retry-After": "1"}
            ) from exc

        with observe_usage() as usage:
            result, error = invoke()
        code = error["code"] if error else "ok"
        try:
            if error and not usage.metered and not _cacheable(error):
                _remove(path)
            else:
                _write(path, _Record(started_at=started_at, result=result, code=code))
        except Exception as exc:
            logger.warning("Could not finalize MCP request %s: %s", key, type(exc).__name__)

    try:
        _purge(directory)
    except Exception as exc:
        logger.warning("Could not list MCP results for cleanup: %s", type(exc).__name__)
    return result, code
