"""Shared result and error conversion for remote Operation callers."""

import json
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Any

from pydantic import BaseModel
from pydantic_core import to_jsonable_python
from starlette.datastructures import Headers
from starlette.requests import Request

from app.core.errors import capture_error
from app.kernel.operations import OperationError
from app.shared.s3_service import page_reads


@contextmanager
def read_faults() -> Iterator[None]:
    # POST bypasses PageReadMiddleware. Some readers report a fault and return an empty value.
    state = page_reads.PageRead()
    token = page_reads._page_read.set(state)
    try:
        yield
    finally:
        state.responded = True
        page_reads._page_read.reset(token)
        if state.fault is not None:
            raise OperationError(
                "unavailable", 503, "Document storage is temporarily unavailable", headers={"Retry-After": "1"}
            ) from state.fault


def _with_timezone(value: Any) -> Any:
    # Stored times are naive UTC. Clients validate date-time fields against schemas requiring an offset.
    if isinstance(value, dict):
        return {key: _with_timezone(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_with_timezone(item) for item in value]
    if isinstance(value, datetime) and value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value


def result_json(result: BaseModel) -> Any:
    return to_jsonable_python(_with_timezone(result.model_dump()))


async def error_payload(request: Request, exc: Exception) -> dict[str, Any]:
    if isinstance(exc, OperationError):
        data = {"code": exc.code, "status": exc.status_code, "detail": exc.detail}
        if exc.details is not None:
            data["details"] = exc.details
        headers = Headers(exc.headers)
    else:
        handlers = request.app.exception_handlers
        handler = next((handlers[cls] for cls in type(exc).__mro__ if cls in handlers), None)
        if handler is None:
            capture_error(exc, context="operation")
            return {"code": "internal_error", "status": 500, "detail": "Internal error"}
        response = await handler(request, exc)
        body = json.loads(response.body)
        detail = body["detail"]
        error = body.get("error", detail)
        code = error.get("code") if isinstance(error, dict) else None
        data = {"code": code or "failed", "status": response.status_code, "detail": detail}
        headers = response.headers
    if retry := headers.get("Retry-After"):
        data["retry_after"] = retry
    return data
