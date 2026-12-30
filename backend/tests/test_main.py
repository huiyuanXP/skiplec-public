"""Tests for main application endpoints."""

import json
import logging

import pytest
from fastapi import HTTPException
from starlette.requests import Request

from app.main import custom_http_exception_handler


def test_root_endpoint(client):
    """Test the root endpoint returns correct message."""
    response = client.get("/")
    assert response.status_code == 200
    assert response.json() == {"message": "AI Chat Backend API"}


def test_health_check(client):
    """Test the health check endpoint."""
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "healthy"}


def test_database_engine_hides_bound_parameters_from_errors():
    import secrets

    from sqlalchemy import text

    from app.core.db import create_db_engine

    token = secrets.token_urlsafe(32)
    engine = create_db_engine("sqlite://")
    try:
        with pytest.raises(Exception) as exc_info:
            with engine.connect() as connection:
                connection.execute(
                    text("SELECT * FROM note_shares WHERE token = :token_1"),
                    {"token_1": token},
                )
    finally:
        engine.dispose()

    assert token not in str(exc_info.value)
    assert "note_shares" in str(exc_info.value)


@pytest.mark.asyncio
async def test_api_http_error_preserves_retry_headers():
    """The JSON error wrapper must retain headers from HTTPException."""
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "scheme": "https",
            "path": "/api/probe",
            "raw_path": b"/api/probe",
            "query_string": b"",
            "headers": [],
            "client": ("testclient", 123),
            "server": ("app.example.test", 443),
        }
    )

    response = await custom_http_exception_handler(
        request,
        HTTPException(
            status_code=503,
            detail="temporarily unavailable",
            headers={"Retry-After": "2"},
        ),
    )

    assert response.status_code == 503
    assert response.headers["retry-after"] == "2"
    assert json.loads(response.body) == {"detail": "temporarily unavailable"}


@pytest.mark.asyncio
async def test_startup_recovers_only_api_process_tasks_and_survives_a_store_outage(monkeypatch):
    from app.document_parsing.task_service import task_manager
    from app.main import startup_event

    calls = []
    monkeypatch.setattr(task_manager, "fail_api_process_tasks", lambda: calls.append("recover") or 0)
    await startup_event()
    assert calls == ["recover"]

    def unavailable():
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(task_manager, "fail_api_process_tasks", unavailable)
    await startup_event()


@pytest.mark.asyncio
async def test_startup_redacts_share_tokens_in_uvicorn_access_logs(monkeypatch):
    import uvicorn.logging as uvicorn_logging

    from app.document_parsing.task_service import task_manager
    from app.main import startup_event

    token = "AbC" * 14 + "d"
    access_logger = logging.getLogger("uvicorn.access")
    original_filters = list(access_logger.filters)
    access_logger.filters.clear()
    monkeypatch.setattr(task_manager, "fail_api_process_tasks", lambda: 0)
    try:
        await startup_event()

        def render_access_line(method: str, path: str) -> str:
            record = access_logger.makeRecord(
                "uvicorn.access",
                logging.INFO,
                __file__,
                0,
                '%s - "%s %s HTTP/%s" %d',
                ("127.0.0.1:1234", method, path, "1.1", 200),
                None,
            )
            for log_filter in access_logger.filters:
                log_filter.filter(record)
            return uvicorn_logging.AccessFormatter().format(record)

        shared_line = render_access_line("GET", f"/api/html_notes/shared/{token}")
        health_line = render_access_line("GET", "/health")

        assert token not in shared_line
        assert "/api/html_notes/shared/[token]" in shared_line
        assert '"GET /api/html_notes/shared/[token] HTTP/1.1" 200' in shared_line
        assert '"GET /health HTTP/1.1" 200' in health_line
    finally:
        access_logger.filters[:] = original_filters
