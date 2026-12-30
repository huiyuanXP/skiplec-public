"""Session-authenticated HTTP access to the Operation registry."""

from contextlib import nullcontext
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from app.auth.dependencies import CurrentUser, get_current_user
from app.kernel import operations as ops
from app.kernel.operation_transport import error_payload, read_faults, result_json

router = APIRouter()


def _execute(name: str, payload: dict[str, Any], caller: ops.OperationCaller) -> JSONResponse:
    op = ops._registry.get(name)
    with read_faults() if op and op.side_effect == "read" else nullcontext():
        result = ops.execute_operation(name, payload, caller)
    return JSONResponse(result_json(result))


@router.post("/{name}")
async def call_operation(
    name: str, payload: dict[str, Any], request: Request, user: CurrentUser = Depends(get_current_user)
) -> JSONResponse:
    try:
        return await run_in_threadpool(_execute, name, payload, ops.OperationCaller.session(user))
    except Exception as exc:
        error = await error_payload(request, exc)
        headers = {"Retry-After": error["retry_after"]} if "retry_after" in error else None
        return JSONResponse(error, status_code=error["status"], headers=headers)
