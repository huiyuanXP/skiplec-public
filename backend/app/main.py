import logging
import threading
from contextlib import asynccontextmanager

import sentry_sdk
from sentry_sdk.integrations.fastapi import FastApiIntegration
from sentry_sdk.integrations.logging import LoggingIntegration
from sentry_sdk.integrations.starlette import StarletteIntegration

from app.core.config import settings
from app.shared.logger import get_logger
from app.shared.sentry_filtering import sentry_before_send
from app.shared.structured_logging import configure_uvicorn_access_log_filter

_startup_logger = get_logger(__name__)


# --- Sentry must init BEFORE importing routes so all modules are instrumented ---
if settings.SENTRY_DSN:
    try:
        init_options = {
            "dsn": settings.SENTRY_DSN,
            "environment": settings.ENV,
            "integrations": [
                FastApiIntegration(),
                StarletteIntegration(),
                LoggingIntegration(level=logging.INFO, event_level=logging.ERROR),
            ],
            "traces_sample_rate": 0.2 if settings.ENV == "production" else 1.0,
            "send_default_pii": False,
            "include_local_variables": False,
            "before_send": sentry_before_send,
            "before_send_transaction": sentry_before_send,
        }
        if settings.SENTRY_RELEASE:
            init_options["release"] = settings.SENTRY_RELEASE
        sentry_sdk.init(**init_options)
    except Exception:
        _startup_logger.warning("Sentry initialization failed", exc_info=True)


from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, RedirectResponse
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.routing import Route

from app import operation_catalog  # noqa: F401  An invalid Operation declaration stops startup.
from app.admin.routes import router as admin_router
from app.agent_sessions import runtime as turn_runtime
from app.agent_sessions.routes import router as turn_router
from app.auth.access_token_routes import router as access_token_router
from app.auth.account_routes import router as account_router
from app.auth.routes import router as auth_router
from app.billing.stripe_routes import router as stripe_router
from app.billing.token_routes import router as tokens_router
from app.chat.attachment_routes import router as chat_attachment_router
from app.chat.conversation_routes import router as conversations_router
from app.chat.instruction_routes import router as chat_instruction_router
from app.chat.routes import router as chat_router
from app.cheatsheet.routes import router as cheatsheet_router
from app.document_parsing.note_routes import router as note_gen_router
from app.document_parsing.routes import router as parsing_router
from app.gateway.errors import GatewayError
from app.gateway.routes import router as gateway_router
from app.kernel.checkpoint_routes import router as checkpoint_router
from app.kernel.operation_routes import router as operation_router
from app.kernel.proposal_routes import router as proposal_router
from app.kernel.quota_routes import router as storage_quota_router
from app.knowledge_map.relation_routes import router as relation_search_router
from app.knowledge_map.routes import router as knowledge_map_router
from app.learning.progress_routes import router as progress_router
from app.learning.progress_store import ProgressStoreError
from app.learning.quiz_routes import router as quiz_router
from app.learning.quiz_store import QuizStoreError
from app.learning.relation_routes import router as knowledge_relation_router
from app.learning.routes import router as knowledge_router
from app.learning.store import KnowledgeStoreError
from app.llm.agent_provider_routes import router as agent_provider_router
from app.llm.config_routes import router as config_router
from app.llm.endpoint_config_service import (
    BuiltinEndpointNotConfiguredError,
    DispatchSelectionError,
    EndpointNotFoundError,
)
from app.llm.model_catalog_routes import router as model_catalog_router
from app.llm.model_defaults_routes import router as settings_router
from app.llm.profile_routes import router as profile_router
from app.mcp_server.endpoint import MCPEndpoint, run_endpoint
from app.notes.routes import router as notes_router
from app.notes.source_routes import router as source_notes_router
from app.notes.unified_search_routes import router as search_router
from app.paper_reader.routes import router as paper_reader_router
from app.persistence.access_tokens import AccessTokenStoreError
from app.persistence.locking import NamedLockTimeout
from app.persistence.paid_attempts import PaidAttemptError
from app.shared.document_ownership import DocumentOwnershipMiddleware, DocumentOwnershipStorageError
from app.shared.path_helper import StorageReadError, StorageWriteError
from app.shared.s3_service.page_reads import PageReadMiddleware
from app.shared.suggested_prompts_routes import router as suggested_prompts_router
from app.shared.toolbar_preferences_routes import router as toolbar_preferences_router
from app.transcription.routes import router as transcription_router
from app.vibe_study.routes import router as vibe_study_router

logger = get_logger(__name__)


@asynccontextmanager
async def lifespan(application: FastAPI):
    await startup_event()
    with turn_runtime.lifespan():
        async with run_endpoint() as endpoint:
            application.state.mcp = endpoint
            try:
                yield
            finally:
                del application.state.mcp


app = FastAPI(
    lifespan=lifespan,
    title="AI Chat Backend",
    description="Backend API for AI Chat Application",
    version="0.1.0",
)

# Keep CORS outside page reads so browsers can read storage errors.
app.add_middleware(PageReadMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


app.add_middleware(DocumentOwnershipMiddleware)

# Include routers — URL prefixes are IDENTICAL to preserve API compatibility
app.include_router(parsing_router, prefix="/api/file_parser", tags=["file_parser"])
app.include_router(note_gen_router, prefix="/api/file_parser", tags=["note_generation"])
app.include_router(auth_router, prefix="/api/auth", tags=["auth"])
app.include_router(access_token_router, prefix="/api/access-tokens", tags=["access-tokens"])
app.include_router(account_router, prefix="/api/account", tags=["account"])
app.include_router(notes_router, prefix="/api/html_notes", tags=["html_notes"])
app.include_router(source_notes_router, prefix="/api/notes", tags=["notes"])
app.include_router(paper_reader_router, prefix="/api/paper_reader", tags=["paper_reader"])
app.include_router(turn_router, prefix="/api/agent/turns", tags=["agent"])
app.include_router(chat_router, prefix="/api/chat", tags=["chat"])
app.include_router(chat_instruction_router, prefix="/api/chat", tags=["chat"])
app.include_router(chat_attachment_router, prefix="/api/chat", tags=["chat"])
app.include_router(conversations_router, prefix="/api/conversations", tags=["conversations"])
app.include_router(transcription_router, prefix="/api", tags=["stt"])
app.include_router(stripe_router, prefix="/api/stripe", tags=["stripe"])
app.include_router(tokens_router, prefix="/api/tokens", tags=["tokens"])
app.include_router(admin_router, prefix="/api/admin", tags=["admin"])
app.include_router(config_router, prefix="/api/config", tags=["config"])
app.include_router(settings_router, prefix="/api", tags=["settings"])
app.include_router(agent_provider_router, prefix="/api", tags=["settings"])
app.include_router(model_catalog_router, prefix="/api", tags=["settings"])
app.include_router(profile_router, prefix="/api", tags=["settings"])
app.include_router(toolbar_preferences_router, prefix="/api", tags=["settings"])
app.include_router(suggested_prompts_router, prefix="/api", tags=["settings"])
app.include_router(knowledge_router, prefix="/api/knowledge", tags=["knowledge"])
app.include_router(knowledge_relation_router, prefix="/api/knowledge", tags=["knowledge"])
app.include_router(knowledge_map_router, prefix="/api/knowledge-map", tags=["knowledge-map"])
app.include_router(relation_search_router, prefix="/api/knowledge-map", tags=["knowledge-map"])
app.include_router(progress_router, prefix="/api/progress", tags=["progress"])
app.include_router(quiz_router, prefix="/api/quiz", tags=["quiz"])
app.include_router(cheatsheet_router, prefix="/api/cheatsheets", tags=["cheatsheets"])
app.include_router(vibe_study_router, prefix="/api/vibe-study", tags=["vibe-study"])
app.include_router(search_router, prefix="/api/search", tags=["search"])
app.include_router(checkpoint_router, prefix="/api/checkpoints", tags=["checkpoints"])
app.include_router(operation_router, prefix="/api/operations", tags=["operations"])
app.include_router(proposal_router, prefix="/api/proposals", tags=["proposals"])
app.include_router(storage_quota_router, prefix="/api", tags=["settings"])
app.include_router(gateway_router)
for path in ("/api/mcp", "/api/mcp/"):
    app.router.routes.append(Route(path, endpoint=MCPEndpoint(), methods=["POST"], include_in_schema=False))


@app.exception_handler(StarletteHTTPException)
async def custom_http_exception_handler(request, exc):
    # Don't redirect API routes - return JSON error instead
    if exc.status_code == 404 and not request.url.path.startswith("/api/"):
        return RedirectResponse(url="/")
    content: dict = {"detail": exc.detail}
    if request.url.path == "/api/chat/pi/api/stream":
        # The pi proxy reads only the error field of a failed stream response.
        content["error"] = f"{exc.status_code} {exc.detail}"
    return JSONResponse(
        status_code=exc.status_code,
        content=content,
        headers=exc.headers,
    )


@app.exception_handler(GatewayError)
async def gateway_error_handler(request: Request, exc: GatewayError) -> JSONResponse:
    content = exc.to_payload()
    content["detail"] = exc.message
    if request.url.path == "/api/chat/pi/api/stream":
        call_suffix = f" (call_id={exc.call_id})" if exc.call_id else ""
        content["error"] = f"{exc.status_code} {exc.message}{call_suffix}"
    headers = {"X-Skiplec-Call-Id": exc.call_id} if exc.call_id else None
    return JSONResponse(status_code=exc.status_code, content=content, headers=headers)


@app.exception_handler(DispatchSelectionError)
async def dispatch_selection_handler(request: Request, exc: DispatchSelectionError) -> JSONResponse:
    detail = {"code": exc.code, "message": str(exc), "endpoint_id": exc.endpoint_id, "model": exc.model}
    return JSONResponse(status_code=422, content={"detail": detail})


@app.exception_handler(EndpointNotFoundError)
async def provider_not_found_handler(request: Request, exc: EndpointNotFoundError) -> JSONResponse:
    content = {"detail": str(exc)}
    if request.url.path == "/api/chat/pi/api/stream":
        # The pi proxy reads only the error field of a failed stream response.
        content["error"] = f"404 {exc}"
    return JSONResponse(status_code=404, content=content)


@app.exception_handler(NamedLockTimeout)
async def named_lock_timeout_handler(request: Request, exc: NamedLockTimeout) -> JSONResponse:
    return JSONResponse(
        status_code=503,
        content={"detail": "Another operation is in progress for this artifact; retry shortly"},
        headers={"Retry-After": "1"},
    )


@app.exception_handler(BuiltinEndpointNotConfiguredError)
async def endpoint_not_configured_handler(
    request: Request, exc: BuiltinEndpointNotConfiguredError
) -> JSONResponse:
    """Every unconfigured-platform rejection answers 503 here — one boundary, before billing."""
    content = {"detail": str(exc)}
    if request.url.path == "/api/chat/pi/api/stream":
        # The pi proxy reads only the error field of a failed stream response.
        content["error"] = f"503 {exc}"
    return JSONResponse(status_code=503, content=content)


@app.exception_handler(StorageReadError)
@app.exception_handler(StorageWriteError)
async def storage_error_handler(request: Request, exc: StorageReadError | StorageWriteError) -> JSONResponse:
    """A stored file that cannot be read or saved fails the request, so the caller retries it."""
    return JSONResponse(status_code=503, content={"detail": str(exc)})


@app.exception_handler(KnowledgeStoreError)
async def knowledge_store_error_handler(request, exc):
    logger.error(
        "Knowledge storage failed: %s",
        exc,
        exc_info=exc,
        extra={"event_domain": "learning", "event_action": "storage", "event_outcome": "failure"},
    )
    return JSONResponse(status_code=503, content={"detail": "Knowledge storage is temporarily unavailable"})


@app.exception_handler(ProgressStoreError)
async def progress_store_error_handler(request, exc):
    logger.error(
        "Reading progress storage failed: %s",
        exc,
        exc_info=exc,
        extra={"event_domain": "learning", "event_action": "progress_storage", "event_outcome": "failure"},
    )
    return JSONResponse(status_code=503, content={"detail": "Progress storage is temporarily unavailable"})


@app.exception_handler(QuizStoreError)
async def quiz_store_error_handler(request, exc):
    logger.error(
        "Quiz storage failed: %s",
        exc,
        exc_info=exc,
        extra={"event_domain": "learning", "event_action": "quiz_storage", "event_outcome": "failure"},
    )
    return JSONResponse(status_code=503, content={"detail": "Quiz storage is temporarily unavailable"})


@app.exception_handler(AccessTokenStoreError)
async def access_token_error_handler(request: Request, exc: AccessTokenStoreError) -> JSONResponse:
    return JSONResponse(status_code=503, content={"detail": "Access token storage is temporarily unavailable"})


@app.exception_handler(PaidAttemptError)
async def paid_attempt_error_handler(request: Request, exc: PaidAttemptError) -> JSONResponse:
    logger.error(
        "Paid attempt storage failed: %s",
        exc,
        exc_info=exc,
        extra={"event_domain": "persistence", "event_action": "paid_attempt_storage", "event_outcome": "failure"},
    )
    return JSONResponse(status_code=503, content={"detail": "Translation storage is temporarily unavailable"})


@app.exception_handler(DocumentOwnershipStorageError)
async def document_ownership_storage_error_handler(request, exc):
    logger.error(
        "Document ownership storage failed: %s",
        exc,
        exc_info=exc,
        extra={"event_domain": "notes", "event_action": "document_ownership", "event_outcome": "failure"},
    )
    return JSONResponse(status_code=503, content={"detail": "Document storage is temporarily unavailable"})


async def startup_event():

    configure_uvicorn_access_log_filter()
    from app.notes import note_rewind
    from app.notes import trash as notes_trash

    note_rewind.register_builtin_rewind_hooks()
    notes_trash.register_builtin_trash_purges()
    logger.info("Application starting up...")
    logger.info(f"Allowed origins: {settings.ALLOWED_ORIGINS}")

    if settings.is_local_mode:
        try:
            from app.auth.local_mode import ensure_local_user

            user = ensure_local_user()
            logger.info("Local mode enabled for user: %s", user.username)
        except Exception as e:
            logger.warning("Local user bootstrap failed (non-fatal): %s", e)

    # Fail tasks that were running inside the previous API process; tasks owned by
    # Celery, Lambda or ECS keep running across API restarts.
    # Wrapped in try/except so a transient DB issue doesn't crash the worker on startup.
    try:
        from app.document_parsing.task_service import task_manager

        failed = task_manager.fail_api_process_tasks()
        if failed > 0:
            logger.info(f"Failed {failed} tasks left by the previous API process")
    except Exception as e:
        logger.warning("Startup task recovery failed (non-fatal): %s", e)

    threading.Thread(
        target=_settle_lost_runs_on_startup,
        name="settle-lost-runs",
        daemon=True,
    ).start()


def _settle_lost_runs_on_startup() -> None:
    try:
        from app.document_parsing.run_liveness import settle_lost_runs

        settled = settle_lost_runs()
        if settled > 0:
            logger.info(f"Settled {settled} lost background tasks")
    except Exception as e:
        logger.warning("Startup lost-task settlement failed (non-fatal): %s", e)


@app.get("/")
async def root():
    return {"message": "AI Chat Backend API"}


@app.get("/health")
@app.get("/api/health")
async def health_check():
    return {"status": "healthy"}
