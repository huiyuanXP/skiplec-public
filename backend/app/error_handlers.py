"""HTTP error responses shared by the API and in-process Operation callers."""

from collections.abc import Awaitable, Callable

from fastapi import Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.gateway.errors import GatewayError
from app.learning.progress_store import ProgressStoreError
from app.learning.quiz_store import QuizStoreError
from app.learning.store import KnowledgeStoreError
from app.llm.endpoint_config_service import (
    BuiltinEndpointNotConfiguredError,
    DispatchSelectionError,
    EndpointNotFoundError,
)
from app.persistence.access_tokens import AccessTokenStoreError
from app.persistence.locking import NamedLockTimeout
from app.persistence.paid_attempts import PaidAttemptError
from app.shared.document_ownership import DocumentOwnershipStorageError
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError

logger = get_logger(__name__)


async def custom_http_exception_handler(request, exc):
    # Don't redirect API routes - return JSON error instead
    if exc.status_code == 404 and not request.url.path.startswith("/api/"):
        return RedirectResponse(url="/")
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail}, headers=exc.headers)


async def gateway_error_handler(request: Request, exc: GatewayError) -> JSONResponse:
    content = exc.to_payload()
    content["detail"] = exc.message
    headers = {"X-Skiplec-Call-Id": exc.call_id} if exc.call_id else None
    return JSONResponse(status_code=exc.status_code, content=content, headers=headers)


async def dispatch_selection_handler(request: Request, exc: DispatchSelectionError) -> JSONResponse:
    detail = {"code": exc.code, "message": str(exc), "endpoint_id": exc.endpoint_id, "model": exc.model}
    return JSONResponse(status_code=422, content={"detail": detail})


async def provider_not_found_handler(request: Request, exc: EndpointNotFoundError) -> JSONResponse:
    return JSONResponse(status_code=404, content={"detail": str(exc)})


async def named_lock_timeout_handler(request: Request, exc: NamedLockTimeout) -> JSONResponse:
    return JSONResponse(
        status_code=503,
        content={"detail": "Another operation is in progress for this artifact; retry shortly"},
        headers={"Retry-After": "1"},
    )


async def endpoint_not_configured_handler(request: Request, exc: BuiltinEndpointNotConfiguredError) -> JSONResponse:
    """Every unconfigured-platform rejection answers 503 here — one boundary, before billing."""
    return JSONResponse(status_code=503, content={"detail": str(exc)})


async def storage_error_handler(request: Request, exc: StorageReadError | StorageWriteError) -> JSONResponse:
    """A stored file that cannot be read or saved fails the request, so the caller retries it."""
    return JSONResponse(status_code=503, content={"detail": str(exc)})


async def knowledge_store_error_handler(request, exc):
    logger.error(
        "Knowledge storage failed: %s",
        exc,
        exc_info=exc,
        extra={"event_domain": "learning", "event_action": "storage", "event_outcome": "failure"},
    )
    return JSONResponse(status_code=503, content={"detail": "Knowledge storage is temporarily unavailable"})


async def progress_store_error_handler(request, exc):
    logger.error(
        "Reading progress storage failed: %s",
        exc,
        exc_info=exc,
        extra={"event_domain": "learning", "event_action": "progress_storage", "event_outcome": "failure"},
    )
    return JSONResponse(status_code=503, content={"detail": "Progress storage is temporarily unavailable"})


async def quiz_store_error_handler(request, exc):
    logger.error(
        "Quiz storage failed: %s",
        exc,
        exc_info=exc,
        extra={"event_domain": "learning", "event_action": "quiz_storage", "event_outcome": "failure"},
    )
    return JSONResponse(status_code=503, content={"detail": "Quiz storage is temporarily unavailable"})


async def access_token_error_handler(request: Request, exc: AccessTokenStoreError) -> JSONResponse:
    return JSONResponse(status_code=503, content={"detail": "Access token storage is temporarily unavailable"})


async def paid_attempt_error_handler(request: Request, exc: PaidAttemptError) -> JSONResponse:
    logger.error(
        "Paid attempt storage failed: %s",
        exc,
        exc_info=exc,
        extra={"event_domain": "persistence", "event_action": "paid_attempt_storage", "event_outcome": "failure"},
    )
    return JSONResponse(status_code=503, content={"detail": "Translation storage is temporarily unavailable"})


async def document_ownership_storage_error_handler(request, exc):
    logger.error(
        "Document ownership storage failed: %s",
        exc,
        exc_info=exc,
        extra={"event_domain": "notes", "event_action": "document_ownership", "event_outcome": "failure"},
    )
    return JSONResponse(status_code=503, content={"detail": "Document storage is temporarily unavailable"})


EXCEPTION_HANDLERS: dict[type[Exception], Callable[..., Awaitable[Response]]] = {
    StarletteHTTPException: custom_http_exception_handler,
    GatewayError: gateway_error_handler,
    DispatchSelectionError: dispatch_selection_handler,
    EndpointNotFoundError: provider_not_found_handler,
    NamedLockTimeout: named_lock_timeout_handler,
    BuiltinEndpointNotConfiguredError: endpoint_not_configured_handler,
    StorageReadError: storage_error_handler,
    StorageWriteError: storage_error_handler,
    KnowledgeStoreError: knowledge_store_error_handler,
    ProgressStoreError: progress_store_error_handler,
    QuizStoreError: quiz_store_error_handler,
    AccessTokenStoreError: access_token_error_handler,
    PaidAttemptError: paid_attempt_error_handler,
    DocumentOwnershipStorageError: document_ownership_storage_error_handler,
}
