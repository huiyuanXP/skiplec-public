import json

import httpx
import pytest
from skiplec_sdk import OperationClient, OperationError

from app.document_parsing.task_service import TaskType, task_manager
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID


def test_job_get(unified_authenticated_client):
    job = task_manager.create_task(
        task_type=TaskType.SLIDES,
        model="gpt-4",
        original_filename="slides.pdf",
        clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
    )
    view = OperationClient(unified_authenticated_client).call("job.get", {"job_id": job.id})
    assert view["task_id"] == job.id
    assert view["original_filename"] == "slides.pdf"
    assert isinstance(view["created_at"], str)


@pytest.mark.parametrize(
    ("name", "payload", "status", "code"),
    [
        ("job.get", {"job_id": "missing"}, 404, "not_found"),
        ("job.get", {}, 422, "invalid_input"),
        ("missing.operation", {}, 404, "unknown_operation"),
    ],
)
def test_server_errors(unified_authenticated_client, name, payload, status, code):
    with pytest.raises(OperationError) as caught:
        OperationClient(unified_authenticated_client).call(name, payload)
    error = caught.value
    assert (error.operation, error.status, error.code) == (name, status, code)
    assert str(error) == error.detail
    if code == "invalid_input":
        assert error.details[0]["loc"] == ["job_id"]
        assert error.details[0]["type"] == "missing"


def test_job_uses_start():
    def respond(request):
        assert request.method == "POST"
        assert request.url.path == "/custom/operations/job.start"
        assert json.loads(request.content) == {"operation": "note.enrich", "input": {"task_id": "123"}}
        return httpx.Response(200, json={"job_id": "42", "status": "pending"})

    with httpx.Client(base_url="https://test", transport=httpx.MockTransport(respond)) as http:
        result = OperationClient(http, "/custom/").call("note.enrich", {"task_id": "123"})
        assert result == {"job_id": "42", "status": "pending"}


def test_job_error_keeps_operation_and_retry_after():
    body = {"status": 503, "code": "busy", "detail": {"message": "稍后重试"}, "retry_after": "3"}
    transport = httpx.MockTransport(lambda request: httpx.Response(503, json=body))
    with httpx.Client(base_url="https://test", transport=transport) as http, pytest.raises(OperationError) as caught:
        OperationClient(http).call("note.enrich", {"task_id": "123"})
    assert caught.value.operation == "note.enrich"
    assert caught.value.code == "busy"
    assert caught.value.detail == body["detail"]
    assert str(caught.value) == "稍后重试"
    assert caught.value.retry_after == "3"


@pytest.mark.parametrize(
    ("status", "code"), [(502, "unavailable"), (503, "unavailable"), (504, "unavailable"), (500, "failed")]
)
def test_proxy_error(status, code):
    transport = httpx.MockTransport(
        lambda request: httpx.Response(status, text="<html/>", headers={"Retry-After": "2"})
    )
    with httpx.Client(base_url="https://test", transport=transport) as http, pytest.raises(OperationError) as caught:
        OperationClient(http).call("job.get", {"job_id": "123"})
    assert caught.value.status == status
    assert caught.value.code == code
    assert caught.value.retry_after == "2"


def test_network_error_propagates():
    def timeout(request):
        raise httpx.ReadTimeout("timed out", request=request)

    with (
        httpx.Client(base_url="https://test", transport=httpx.MockTransport(timeout)) as http,
        pytest.raises(httpx.ReadTimeout),
    ):
        OperationClient(http).call("job.get", {"job_id": "123"})
