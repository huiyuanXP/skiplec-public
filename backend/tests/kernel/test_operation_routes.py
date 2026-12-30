"""HTTP contract for calling registered Operations with a session."""

from datetime import UTC, datetime, timedelta, timezone
from unittest.mock import Mock

import pytest

from app.auth.dependencies import CurrentUser
from app.core.config import settings
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.errors import UpstreamTimeoutError
from app.kernel import operation_transport
from app.kernel.operations import OperationCaller, conflict, execute_operation
from app.shared.s3_service.page_reads import active_page_read
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID

OWNER = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")


@pytest.fixture
def job():
    return task_manager.create_task(
        task_type=TaskType.SLIDES, model="gpt-4", original_filename="slides.pdf", clerk_user_id=OWNER.clerk_user_id
    )


def test_job_get_matches_direct_call_with_utc_times(unified_authenticated_client, job):
    payload = {"job_id": job.id}
    result = execute_operation("job.get", payload, OperationCaller.session(OWNER))
    expected = result.model_dump(mode="json")
    response = unified_authenticated_client.post("/api/operations/job.get", json=payload)
    assert response.status_code == 200, response.text
    body = response.json()
    for field in ("created_at", "updated_at"):
        timestamp = datetime.fromisoformat(body.pop(field))
        assert timestamp == datetime.fromisoformat(expected.pop(field)).replace(tzinfo=UTC)
    assert body == expected


def test_nested_times_preserve_existing_offsets(unified_authenticated_client, job, monkeypatch):
    naive = datetime(2026, 1, 2, 3, 4)
    aware = naive.replace(tzinfo=timezone(timedelta(hours=8)))
    job.result = {"times": [naive, aware]}
    monkeypatch.setattr(task_manager, "get_task", lambda job_id: job)
    response = unified_authenticated_client.post("/api/operations/job.get", json={"job_id": job.id})
    assert response.json()["result"]["times"] == ["2026-01-02T03:04:00Z", "2026-01-02T03:04:00+08:00"]


@pytest.mark.parametrize(
    ("name", "payload", "status", "code"),
    [
        ("missing.operation", {}, 404, "unknown_operation"),
        ("note.enrich", {}, 400, "job_required"),
        ("job.get", {}, 422, "invalid_input"),
        ("job.get", {"job_id": "missing"}, 404, "not_found"),
    ],
)
def test_operation_errors(unified_authenticated_client, name, payload, status, code):
    response = unified_authenticated_client.post(f"/api/operations/{name}", json=payload)
    error = response.json()
    assert response.status_code == error["status"] == status
    assert error["code"] == code
    if code == "invalid_input":
        assert error["details"][0]["loc"] == ["job_id"]
        assert error["details"][0]["type"] == "missing"


@pytest.mark.parametrize(
    ("query", "scope_extra", "loc"),
    [
        ("x" * 1001, {}, ["query"]),
        ("", {"unexpected": True}, ["resource_scope", "unexpected"]),
    ],
    ids=["long-query", "extra-scope-field"],
)
def test_document_context_invalid_input_with_default_sources(unified_authenticated_client, query, scope_extra, loc):
    scope = {"kind": "html_note", "task_id": "task-1", "file_name": "note.md", **scope_extra}
    response = unified_authenticated_client.post(
        "/api/operations/source.document_context", json={"resource_scope": scope, "query": query}
    )
    assert response.status_code == 422, response.text
    error = response.json()
    assert error["code"] == "invalid_input"
    assert loc in [issue["loc"] for issue in error["details"]]
    assert all("input" not in issue for issue in error["details"])


def test_write_conflict_outside_read_scope(unified_authenticated_client, monkeypatch):
    def stale_job(job_id):
        assert active_page_read() is None
        raise conflict("Job already claimed")

    monkeypatch.setattr(task_manager, "get_task", stale_job)
    response = unified_authenticated_client.post("/api/operations/job.cancel", json={"job_id": "claimed"})
    assert response.status_code == 409
    assert response.json() == {"code": "conflict", "status": 409, "detail": "Job already claimed"}


def test_other_users_job_is_hidden(authenticated_client, job):
    response = authenticated_client.post("/api/operations/job.cancel", json={"job_id": job.id})
    assert response.status_code == 404
    assert response.json() == {"code": "not_found", "status": 404, "detail": "Task not found"}
    assert task_manager.get_task(job.id).status == TaskStatus.PENDING


def test_authentication_required(client, monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    response = client.post("/api/operations/job.get", json={"job_id": "private"})
    assert response.status_code == 401


@pytest.mark.parametrize("found", [True, False])
def test_read_fault_overrides_result_or_not_found(unified_authenticated_client, job, monkeypatch, found):
    def faulty_read(job_id):
        state = active_page_read()
        state.fault = OSError("storage offline")
        return job if found else None

    monkeypatch.setattr(task_manager, "get_task", faulty_read)
    response = unified_authenticated_client.post("/api/operations/job.get", json={"job_id": job.id})
    assert response.status_code == 503
    assert response.headers["Retry-After"] == "1"
    assert response.json() == {
        "code": "unavailable",
        "status": 503,
        "detail": "Document storage is temporarily unavailable",
        "retry_after": "1",
    }


def test_gateway_error_uses_app_handler(unified_authenticated_client, monkeypatch):
    monkeypatch.setattr(task_manager, "get_task", Mock(side_effect=UpstreamTimeoutError("Provider timed out")))
    response = unified_authenticated_client.post("/api/operations/job.get", json={"job_id": "timeout"})
    assert response.status_code == 504
    assert response.json() == {"code": "upstream_timeout", "status": 504, "detail": "Provider timed out"}


def test_unhandled_error_is_reported_and_redacted(unified_authenticated_client, monkeypatch):
    exc = RuntimeError("private diagnostics")
    capture = Mock()
    monkeypatch.setattr(operation_transport, "capture_error", capture)
    monkeypatch.setattr(task_manager, "get_task", Mock(side_effect=exc))
    response = unified_authenticated_client.post("/api/operations/job.get", json={"job_id": "broken"})
    assert response.status_code == 500
    assert response.json() == {"code": "internal_error", "status": 500, "detail": "Internal error"}
    capture.assert_called_once()
    assert capture.call_args.args == (exc,)
