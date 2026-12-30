"""Job operations share task visibility, dispatch and checkpoint identity with REST."""

from dataclasses import replace
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock
from uuid import uuid4

import pytest
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from sqlmodel import Session

from app.auth.access_tokens import issue_run_token, verify
from app.auth.dependencies import CurrentUser
from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import execution, job_operations
from app.document_parsing.helpers import format_task_response
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.kernel import operations
from app.kernel.artifacts import current_write_context, get_artifact_store, workspace_for_task_folder, write_context
from app.kernel.operations import (
    JobHandle,
    OperationCall,
    OperationCaller,
    OperationError,
    OperationInput,
    conflict,
    execute_operation,
    operation,
    own_account,
)
from app.notes.trash_store import get_trash_store
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID

OWNER = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")
CALLER = OperationCaller.session(OWNER)


def _create_task(filename="slides.pdf"):
    return task_manager.create_task(
        task_type=TaskType.SLIDES,
        model="gpt-4",
        original_filename=filename,
        clerk_user_id=OWNER.clerk_user_id,
        short_id=uuid4().hex,
    )


@pytest.mark.parametrize(
    ("status", "cache"),
    [
        (TaskStatus.PROCESSING, "no-cache"),
        (TaskStatus.TIMED_OUT, "no-cache"),
        (TaskStatus.COMPLETED, "public, max-age=300"),
        (TaskStatus.FAILED, "public, max-age=300"),
        (TaskStatus.CANCELLED, "public, max-age=300"),
    ],
)
def test_task_route_preserves_response_bytes_and_cache_policy(unified_authenticated_client, status, cache):
    task = _create_task()
    assert task_manager.update_task_status(task.id, status, progress=75, result={"summary": "课件"})
    stored = task_manager.get_task(task.id)
    response = unified_authenticated_client.get(f"/api/file_parser/task/{task.id}")
    assert response.status_code == 200, response.text
    assert response.content == JSONResponse(jsonable_encoder(format_task_response(stored))).body
    assert response.headers["Cache-Control"] == cache


def test_cancel_finished_job_returns_only_message(unified_authenticated_client):
    task = _create_task()
    assert task_manager.update_task_status(task.id, TaskStatus.COMPLETED)
    response = unified_authenticated_client.post(f"/api/file_parser/task/{task.id}/cancel")
    assert response.status_code == 200, response.text
    assert response.json() == {"message": "Task is not in a cancellable state. Current status: TaskStatus.COMPLETED"}


@pytest.mark.parametrize("name", ["job.get", "job.cancel", "job.retry_images"])
def test_missing_foreign_and_trashed_jobs_are_hidden(name):
    task = _create_task()
    other = OperationCaller.session(CurrentUser(username="other", clerk_user_id="clerk_other", role="user"))

    def assert_hidden(job_id, caller):
        with pytest.raises(OperationError) as error:
            extra = {"image_keys": ["page_001"], "model": "gpt-4"} if name == "job.retry_images" else {}
            execute_operation(name, {"job_id": job_id, **extra}, caller)
        assert (error.value.status_code, error.value.detail) == (404, "Task not found")

    assert_hidden(str(uuid4()), CALLER)
    assert_hidden(task.id, other)
    assert task_manager.get_task(task.id).status == TaskStatus.PENDING
    assert get_trash_store().trash(OWNER.clerk_user_id, "note", task.short_id)
    assert_hidden(task.id, CALLER)


def test_read_scope_only_allows_polling():
    task = _create_task()
    reader = OperationCaller(OWNER, frozenset({"jobs:read"}))
    payload = {"job_id": task.id}
    with pytest.raises(OperationError) as error:
        execute_operation("job.cancel", payload, reader)
    assert error.value.status_code == 403
    assert execute_operation("job.get", payload, reader).status == TaskStatus.PENDING


@pytest.mark.parametrize("directory", ["PaperReader", "tasks"])
def test_run_token_job_get_separates_paper_and_note_with_same_id(directory):
    short_id = uuid4().hex
    jobs = {
        folder: task_manager.create_task(kind, "model", "test", OWNER.clerk_user_id, short_id=short_id)
        for folder, kind in (("PaperReader", TaskType.PAPER_PARSE), ("tasks", TaskType.NOTE))
    }
    task = jobs[directory]
    execution.start_run("lambda", task.id)
    issued = issue_run_token(
        OWNER, workspace=f"users/{OWNER.username}/{directory}/{short_id}", run_id=task.id, ttl=timedelta(hours=1)
    )
    caller = verify(issued.token)
    assert caller is not None
    assert execute_operation("job.get", {"job_id": task.id}, caller).task_id == task.id
    other = jobs["tasks" if directory == "PaperReader" else "PaperReader"]
    with pytest.raises(OperationError) as error:
        execute_operation("job.get", {"job_id": other.id}, caller)
    assert error.value.status_code == 403


def test_job_without_document_type_has_no_workspace():
    task = task_manager.create_task(TaskType.ACCOUNT_EXPORT, "model", "test", OWNER.clerk_user_id, short_id="one")
    caller = replace(CALLER, workspaces=frozenset({f"users/{OWNER.username}/tasks/one"}))
    with pytest.raises(OperationError) as error:
        execute_operation("job.get", {"job_id": task.id}, caller)
    assert error.value.status_code == 403


def test_image_retry_requires_source_write_and_a_failed_key(unified_authenticated_client):
    task = _create_task()
    assert task_manager.update_task_status(
        task.id, TaskStatus.COMPLETED, result={"failed_images": [{"page_key": "page_002"}]}
    )
    payload = {"image_keys": ["page_001"], "model": "gpt-4"}
    reader = OperationCaller(OWNER, frozenset({"jobs:read", "sources:read"}))
    with pytest.raises(OperationError) as error:
        execute_operation("job.retry_images", {"job_id": task.id, **payload}, reader)
    assert (error.value.status_code, error.value.detail) == (403, "Missing scope: sources:write")

    response = unified_authenticated_client.post(f"/api/file_parser/task/{task.id}/retry-images", json=payload)
    assert response.status_code == 400
    assert response.json() == {"detail": "Image keys not in failed list: ['page_001']"}
    assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED


def _lost_relation_search(age: timedelta) -> str:
    task = task_manager.create_task(
        task_type=TaskType.RELATION_EXTRACTION,
        model="gpt-4",
        original_filename="memory",
        clerk_user_id=OWNER.clerk_user_id,
    )
    with Session(engine) as session:
        row = session.get(TaskJob, task.id)
        assert row is not None
        row.status = TaskStatus.PROCESSING
        row.updated_at = datetime.now(timezone.utc) - age
        session.commit()
    return task.id


@pytest.mark.parametrize("entry", ["direct", "route"])
def test_job_get_reconciles_lost_relation_search_for_every_caller(unified_authenticated_client, entry):
    task_id = _lost_relation_search(timedelta(hours=1))
    reader = OperationCaller(OWNER, frozenset({"jobs:read"}))
    if entry == "direct":
        job = execute_operation("job.get", {"job_id": task_id}, reader)
        assert job.status == TaskStatus.TIMED_OUT
        assert job.error_message == "The search stopped responding. Try again."
    else:
        response = unified_authenticated_client.get(f"/api/file_parser/task/{task_id}")
        assert response.status_code == 200, response.text
        assert response.headers["Cache-Control"] == "no-cache"
        assert response.json()["status"] == "timed_out"
        assert response.json()["error_message"] == "The search stopped responding. Try again."
    assert task_manager.get_task(task_id).status == TaskStatus.TIMED_OUT


def test_job_get_leaves_running_relation_search_unchanged():
    task_id = _lost_relation_search(timedelta(minutes=5))
    before = task_manager.get_task(task_id)
    assert before.status == TaskStatus.PROCESSING
    reader = OperationCaller(OWNER, frozenset({"jobs:read"}))
    job = execute_operation("job.get", {"job_id": task_id}, reader)
    assert job.status == TaskStatus.PROCESSING
    current = task_manager.get_task(task_id)
    assert current.status == TaskStatus.PROCESSING
    assert current.updated_at == before.updated_at


class ParseSlides(OperationInput):
    filename: str


@pytest.fixture
def sample_job(monkeypatch):
    monkeypatch.setattr(operations, "_registry", operations._registry.copy())
    dispatch = Mock(wraps=execution.start_run)
    task = None

    @operation(
        "sample.parse",
        description="Parse one slide deck.",
        input=ParseSlides,
        output=JobHandle,
        scope="slides:run",
        side_effect="write",
        idempotent=False,
        undo="none",
        mode="job",
        resolve=own_account,
    )
    def parse(request: ParseSlides, call: OperationCall) -> JobHandle:
        nonlocal task
        if task is None:
            task = _create_task(request.filename)
        if not task_manager.transition_task(task.id, TaskStatus.PENDING, TaskStatus.PROCESSING):
            raise conflict("Job already claimed")
        dispatch("lambda", task.id)
        return JobHandle(job_id=task.id, status=TaskStatus.PROCESSING.value)

    return dispatch


START = {"operation": "sample.parse", "input": {"filename": "lecture.pdf"}}


def test_job_lifecycle_keeps_start_context_for_worker(sample_job, tmp_path, monkeypatch):
    caller = replace(CALLER, writer_type="run", writer_id="agent", run_id="run-1")
    launch = Mock(wraps=job_operations.start_job)
    monkeypatch.setattr(job_operations, "start_job", launch)
    handle = execute_operation("job.start", START, caller)
    start_context = launch.call_args.args[2].write
    assert current_write_context() is None
    assert handle.status == "processing"
    sample_job.assert_called_once_with("lambda", handle.job_id)

    payload = {"job_id": handle.job_id}
    job = execute_operation("job.get", payload, caller)
    assert job.task_id == handle.job_id
    assert job.status == TaskStatus.PROCESSING
    assert job.original_filename == "lecture.pdf"

    task = task_manager.get_task(handle.job_id)
    assert execution.job_write_context(task) == start_context
    workspace = workspace_for_task_folder(str(tmp_path))
    store = get_artifact_store()
    with write_context(execution.job_write_context(task)):
        store.put_json(workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": "slide"}})
    (record,) = store.list_workspace_checkpoints(workspace)
    assert (record.writer_type, record.writer_id, record.run_id) == ("run", "agent", "run-1")
    assert record.group_id == start_context.group_id

    result = execute_operation("job.cancel", payload, caller)
    assert result.cancelled == ["lambda_task"]
    assert execute_operation("job.get", payload, caller).status == TaskStatus.CANCELLED


def test_second_claim_conflicts_without_dispatch(sample_job):
    handle = execute_operation("job.start", START, CALLER)
    with pytest.raises(OperationError) as error:
        execute_operation("job.start", START, CALLER)
    assert (error.value.code, error.value.status_code) == ("conflict", 409)
    sample_job.assert_called_once_with("lambda", handle.job_id)


def test_dispatch_without_context_preserves_previous_operation(sample_job):
    assert execution.job_write_context(_create_task()) is None
    handle = execute_operation("job.start", START, CALLER)
    before = task_manager.get_task(handle.job_id)
    run_id = execution.start_run("lambda", handle.job_id)
    after = task_manager.get_task(handle.job_id)
    assert before.result["execution"]["run_id"] != after.result["execution"]["run_id"] == run_id
    assert after.result["operation"] == before.result["operation"]


@pytest.mark.parametrize(("name", "status"), [("job.get", 400), ("sample.missing", 404)])
def test_start_requires_registered_job(name, status):
    with pytest.raises(OperationError) as error:
        execute_operation("job.start", {"operation": name}, CALLER)
    assert error.value.status_code == status


def _age_celery_task(task_id: str, run_id: str, age: timedelta) -> None:
    task_manager.update_task_status(
        task_id, TaskStatus.PROCESSING, progress=40, result={"execution": {"backend": "celery", "run_id": run_id}}
    )
    with Session(engine) as session:
        row = session.get(TaskJob, task_id)
        assert row is not None
        row.updated_at = datetime.now(timezone.utc) - age
        session.add(row)
        session.commit()


def test_job_get_settles_a_lost_celery_task_immediately(unified_authenticated_client, monkeypatch):
    from app.document_parsing import run_liveness
    from tests.document_parsing.test_run_liveness import FakeRedis

    task = _create_task()
    _age_celery_task(task.id, "job-lost-run", timedelta(minutes=5))
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    monkeypatch.setattr(run_liveness, "_postgres_started_at", lambda: datetime.now(timezone.utc) - timedelta(hours=1))
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)

    response = unified_authenticated_client.get(f"/api/file_parser/task/{task.id}")

    assert response.status_code == 200, response.text
    assert response.json()["status"] == "timed_out"
    assert response.json()["error_message"] == run_liveness.LOST_RUN_MESSAGE
    assert task_manager.get_task(task.id).status == TaskStatus.TIMED_OUT
