import json
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from sqlmodel import Session

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID


@pytest.fixture
def create_task():
    created: list[str] = []

    def make(task_type: TaskType = TaskType.SLIDES):
        task = task_manager.create_task(
            task_type=task_type,
            model="gpt-4o-mini",
            original_filename="slides.pdf",
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            short_id="task-folder",
        )
        created.append(task.id)
        return task

    yield make
    with Session(engine) as session:
        for task_id in created:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
        session.commit()


def _make_task(
    task_id: str,
    *,
    task_type: TaskType,
    status: TaskStatus,
    clerk_user_id: str = "clerk_testuser",
    short_id: str = "task-folder",
    model: str = "gpt-4o-mini",
    original_filename: str = "input.dat",
    result: dict | None = None,
):
    return SimpleNamespace(
        id=task_id,
        type=task_type,
        status=status,
        clerk_user_id=clerk_user_id,
        short_id=short_id,
        model=model,
        original_filename=original_filename,
        result=result or {},
        progress=0,
    )


def _use_oneoff_ecs(monkeypatch, run_task):
    from app.document_parsing import execution

    monkeypatch.setattr(execution.settings, "PARSE_EXECUTION_BACKEND", "ecs_oneoff", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_ONEOFF_CLUSTER", "cluster-1", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_ONEOFF_SUBNETS", "subnet-a,subnet-b", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_ONEOFF_SECURITY_GROUPS", "sg-123", raising=False)
    monkeypatch.setattr(
        execution.settings, "PARSE_ONEOFF_DATABASE_URL", "postgresql://public-db/railway", raising=False
    )
    monkeypatch.setattr(execution.settings, "PARSE_ONEOFF_DEFAULT_TASK_DEFINITION", "oneoff-default:1", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_ONEOFF_DEFAULT_CONTAINER_NAME", "worker-default", raising=False)
    monkeypatch.setattr(execution.settings, "AWS_REGION", "us-east-2", raising=False)
    monkeypatch.setattr(execution.settings, "ENV", "test", raising=False)
    monkeypatch.setattr(execution.settings, "S3_BUCKET_NAME", "bucket-1", raising=False)
    monkeypatch.setattr(execution.settings, "MISTRAL_API_KEY", "stt-key", raising=False)
    monkeypatch.setattr(execution.settings, "USER_PARSING_MODELS", '[{"id":"model-1","price":1}]', raising=False)
    monkeypatch.setenv("REDIS_URL", "redis://redis.internal:6379")
    ecs_client = MagicMock()
    ecs_client.run_task.side_effect = run_task
    monkeypatch.setattr(execution.boto3, "client", lambda service_name, region_name=None: ecs_client)
    return ecs_client


def _run_slides_dispatch(task_id: str) -> None:
    from app.document_parsing import execution
    from app.document_parsing.task_specs import SlidesSpec

    execution.dispatch_slides_task(
        task_id=task_id,
        file_keys=["users/testuser/tasks/task-folder/slides.pdf"],
        model="gpt-4o-mini",
        original_filenames=["slides.pdf"],
        username="testuser",
        task_folder="task-folder",
        provider="builtin",
        spec=SlidesSpec(),
    )


def test_dispatch_slides_to_ecs_oneoff_records_task_arn(monkeypatch, create_task):

    task = create_task()
    captured: dict = {}

    def run_task(**kwargs):
        environment = {
            item["name"]: item["value"] for item in kwargs["overrides"]["containerOverrides"][0]["environment"]
        }
        captured["environment"] = environment
        captured["stored_at_launch"] = task_manager.get_task(task.id).result["execution"]
        return {
            "tasks": [{"taskArn": "arn:aws:ecs:us-east-2:123456789012:task/oneoff-123"}],
            "failures": [],
        }

    ecs_client = _use_oneoff_ecs(monkeypatch, run_task)
    _run_slides_dispatch(task.id)

    ecs_client.run_task.assert_called_once()
    run_task_kwargs = ecs_client.run_task.call_args.kwargs
    assert run_task_kwargs["cluster"] == "cluster-1"
    assert run_task_kwargs["taskDefinition"] == "oneoff-default:1"
    environment = captured["environment"]
    assert environment["SKIPLEC_ONEOFF_KIND"] == "slides"
    assert environment["SKIPLEC_ONEOFF_TASK_ID"] == task.id
    assert environment["DATABASE_URL"] == "postgresql://public-db/railway"
    assert environment["ENV"] == "test"
    assert environment["AWS_REGION"] == "us-east-2"
    assert environment["S3_BUCKET_NAME"] == "bucket-1"
    assert environment["MISTRAL_API_KEY"] == "stt-key"
    assert environment["USER_PARSING_MODELS"] == '[{"id":"model-1","price":1}]'
    assert environment["REDIS_URL"] == "redis://redis.internal:6379"
    assert "OPENAI_API_KEY" not in environment
    assert "OPENAI_BASE_URL" not in environment
    stored_at_launch = captured["stored_at_launch"]
    assert stored_at_launch["backend"] == "ecs_oneoff"
    assert stored_at_launch["run_id"] and environment["SKIPLEC_ONEOFF_RUN_ID"] == stored_at_launch["run_id"]

    stored_execution = task_manager.get_task(task.id).result["execution"]
    assert stored_execution["backend"] == "ecs_oneoff"
    assert stored_execution["run_id"] == stored_at_launch["run_id"]
    assert stored_execution["ecs_task_arn"].endswith("oneoff-123")
    assert stored_execution["kind"] == "slides"


def test_oneoff_arn_writeback_is_rejected_when_a_retry_superseded_the_launch(monkeypatch, create_task):

    task = create_task()
    ecs_client = _use_oneoff_ecs(monkeypatch, lambda **kwargs: None)

    def run_task(**kwargs):
        task_manager.update_task_status(
            task.id, task.status, result={"execution": {"backend": "celery", "run_id": "retry-run"}}
        )
        return {
            "tasks": [{"taskArn": "arn:aws:ecs:us-east-2:123456789012:task/oneoff-999"}],
            "failures": [],
        }

    ecs_client.run_task.side_effect = run_task
    _run_slides_dispatch(task.id)

    stored_execution = task_manager.get_task(task.id).result["execution"]
    assert stored_execution == {"backend": "celery", "run_id": "retry-run"}


def test_reconcile_prerequisite_completion_dispatches_pending_note(monkeypatch):
    from app.document_parsing import execution

    workflow = {
        "task_folder": "task-folder",
        "slides_task_id": "slides-task",
        "recording_task_id": "recording-task",
        "note_task_id": "note-task",
        "language": "English",
        "provider": "builtin",
    }
    slides_task = _make_task(
        "slides-task",
        task_type=TaskType.SLIDES,
        status=TaskStatus.COMPLETED,
        result={"workflow": {**workflow, "provider": "retry-byo"}},
    )
    recording_task = _make_task(
        "recording-task",
        task_type=TaskType.RECORDING,
        status=TaskStatus.COMPLETED,
        result={"workflow": workflow},
    )
    note_task = _make_task(
        "note-task",
        task_type=TaskType.NOTE_GENERATION,
        status=TaskStatus.PENDING,
        model="gpt-5.1",
        result={"workflow": workflow},
    )

    tasks = {
        "slides-task": slides_task,
        "recording-task": recording_task,
        "note-task": note_task,
    }
    monkeypatch.setattr(execution.task_manager, "get_task", lambda task_id: tasks.get(task_id))

    transition_task = MagicMock(return_value=True)
    monkeypatch.setattr(execution.task_manager, "transition_task", transition_task)
    dispatch_note_generation = MagicMock()
    monkeypatch.setattr(execution, "dispatch_note_generation", dispatch_note_generation)

    monkeypatch.setattr(execution, "get_username_by_clerk_id", lambda _: "testuser")
    execution.reconcile_workflow_after_prerequisite_change("slides-task")

    transition_task.assert_called_once_with(
        "note-task",
        TaskStatus.PENDING,
        TaskStatus.PROCESSING,
        progress=1,
        current_step="queued_for_note_generation",
    )
    dispatch_note_generation.assert_called_once_with(
        slides_task_id="slides-task",
        recording_task_id="recording-task",
        task_folder="task-folder",
        model="gpt-5.1",
        username="testuser",
        language="English",
        note_task_id="note-task",
        provider="builtin",
        mode=None,
        chapter_model="",
        chapter_provider="",
    )


def test_reconcile_prerequisite_failure_marks_note_failed(monkeypatch):
    from app.document_parsing import execution

    workflow = {
        "task_folder": "task-folder",
        "slides_task_id": "slides-task",
        "recording_task_id": "recording-task",
        "note_task_id": "note-task",
    }
    slides_task = _make_task(
        "slides-task",
        task_type=TaskType.SLIDES,
        status=TaskStatus.FAILED,
        result={"workflow": workflow},
    )
    recording_task = _make_task(
        "recording-task",
        task_type=TaskType.RECORDING,
        status=TaskStatus.PROCESSING,
        result={"workflow": workflow},
    )
    note_task = _make_task(
        "note-task",
        task_type=TaskType.NOTE_GENERATION,
        status=TaskStatus.PENDING,
        result={"workflow": workflow},
    )

    tasks = {
        "slides-task": slides_task,
        "recording-task": recording_task,
        "note-task": note_task,
    }
    monkeypatch.setattr(execution.task_manager, "get_task", lambda task_id: tasks.get(task_id))

    update_task_status = MagicMock()
    monkeypatch.setattr(execution.task_manager, "update_task_status", update_task_status)
    dispatch_note_generation = MagicMock()
    monkeypatch.setattr(execution, "dispatch_note_generation", dispatch_note_generation)

    execution.reconcile_workflow_after_prerequisite_change("slides-task")

    update_task_status.assert_called_once()
    assert update_task_status.call_args.args[:2] == ("note-task", TaskStatus.FAILED)
    assert "Slides task failed" in update_task_status.call_args.kwargs["error_message"]
    dispatch_note_generation.assert_not_called()


@pytest.mark.parametrize("kind,task_type,worker", [
    ("slides", TaskType.SLIDES, "celery_process_slides_task"),
    ("recording", TaskType.RECORDING, "celery_process_recording_task"),
    ("note", TaskType.NOTE_GENERATION, "celery_generate_notes_task"),
])
def test_oneoff_retry_loads_the_new_provider_and_model(monkeypatch, kind, task_type, worker):
    from app.auth.dependencies import CurrentUser
    from app.document_parsing import oneoff_runner, task_routes

    task = _make_task("retry", task_type=task_type, status=TaskStatus.FAILED, result={
        "workflow": {"provider": "old", "note_model": "old-model", "slides_task_id": "s", "recording_task_id": "r"},
        "inputs": {"keys": ["slide.pdf"], "file_key": "lecture.mp4"},
    })
    monkeypatch.setattr(task_routes.task_manager, "get_task", lambda tid, **kwargs: task if tid == task.id else None)

    def fake_transition(task_id, from_status, to_status, *, progress=None, result=None, model=None):
        if task_id != task.id or task.status != from_status:
            return False
        task.result = {**(task.result or {}), **(result or {})}
        task.model = model or task.model
        task.status = to_status
        task.progress = progress if progress is not None else task.progress
        return True

    monkeypatch.setattr(task_routes.task_manager, "transition_task", fake_transition)
    monkeypatch.setattr(task_routes.trash, "ensure_live_task", lambda *args: None)
    monkeypatch.setattr(task_routes, "resolve_endpoint_for_dispatch", lambda uid, provider, model, **kwargs: provider)
    monkeypatch.setattr(
        "app.document_parsing.helpers.resolve_endpoint_for_dispatch",
        lambda uid, provider, model, **kwargs: provider,
    )
    monkeypatch.setattr(oneoff_runner, "_require_username", lambda uid: "testuser")
    for dispatch in ("dispatch_slides_task", "dispatch_recording_task", "dispatch_note_generation"):
        monkeypatch.setattr(task_routes, dispatch, MagicMock())
    run = MagicMock()
    monkeypatch.setattr(getattr(oneoff_runner, worker), "run", run)
    user = CurrentUser(clerk_user_id=task.clerk_user_id, username="testuser", role="user")
    task_routes.retry_task(task.id, model="gpt-6-luna", provider="mine", current_user=user)
    oneoff_runner.run_oneoff_task(task.id, kind)
    assert (run.call_args.kwargs["provider"], run.call_args.kwargs["model"]) == ("mine", "gpt-6-luna")


def test_note_step_sends_the_registered_celery_task(monkeypatch, create_task):
    from app.document_parsing import celery_tasks, execution
    from app.document_parsing.task_config import get_task_routes

    monkeypatch.setattr(execution.settings, "NOTE_EXECUTION_BACKEND", "celery")
    monkeypatch.setenv("REDIS_URL", "redis://redis.internal:6379")
    celery_app = MagicMock()
    monkeypatch.setattr(execution, "_get_celery_app", lambda: celery_app)
    task = create_task(TaskType.NOTE_STEP)

    execution.dispatch_note_step(task_id=task.id)

    run_id = task_manager.get_task(task.id).result["execution"]["run_id"]
    celery_app.send_task.assert_called_once_with("run_note_step", args=[task.id], kwargs=None, task_id=run_id)
    assert celery_tasks.celery_run_note_step_task.name == "run_note_step"
    assert get_task_routes()["run_note_step"] == {"queue": "default_queue"}


def test_note_step_requires_a_broker_for_celery(monkeypatch):
    from app.document_parsing import execution

    monkeypatch.setattr(execution.settings, "NOTE_EXECUTION_BACKEND", "celery")
    monkeypatch.delenv("REDIS_URL", raising=False)
    with pytest.raises(RuntimeError, match="REDIS_URL"):
        execution.dispatch_note_step(task_id="step")


def test_note_step_uses_the_note_backend_for_ecs(monkeypatch, create_task):
    from app.document_parsing import execution

    client = _use_oneoff_ecs(monkeypatch, lambda **kwargs: {"tasks": [{"taskArn": "arn:step"}]})
    monkeypatch.setattr(execution.settings, "PARSE_EXECUTION_BACKEND", "celery")
    monkeypatch.setattr(execution.settings, "NOTE_EXECUTION_BACKEND", "ecs_oneoff")
    task = create_task(TaskType.NOTE_STEP)

    execution.dispatch_note_step(task_id=task.id)

    container = client.run_task.call_args.kwargs["overrides"]["containerOverrides"][0]
    env = {item["name"]: item["value"] for item in container["environment"]}
    assert env["SKIPLEC_ONEOFF_KIND"] == "note_step"
    assert env["SKIPLEC_ONEOFF_TASK_ID"] == task.id
    assert env["SKIPLEC_ONEOFF_RUN_ID"] == task_manager.get_task(task.id).result["execution"]["run_id"]


@pytest.mark.parametrize("cpu_fn, expected_fn", [("cpu-fn", "io-fn"), ("", "pdf-fn")])
def test_note_step_invokes_the_worker_lambda(monkeypatch, create_task, cpu_fn, expected_fn):
    from app.document_parsing import execution

    monkeypatch.setattr(execution.settings, "PARSE_EXECUTION_BACKEND", "celery")
    monkeypatch.setattr(execution.settings, "NOTE_EXECUTION_BACKEND", "lambda")
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_CPU_FUNCTION_NAME", cpu_fn)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_IO_FUNCTION_NAME", "io-fn")
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_PDF_FUNCTION_NAME", "pdf-fn")
    client = MagicMock()
    client.invoke.return_value = {"StatusCode": 202}
    monkeypatch.setattr(execution.boto3, "client", lambda service_name, region_name=None: client)
    task = create_task(TaskType.NOTE_STEP)

    execution.dispatch_note_step(task_id=task.id)

    run_id = task_manager.get_task(task.id).result["execution"]["run_id"]
    invocation = client.invoke.call_args.kwargs
    assert invocation["FunctionName"] == expected_fn
    assert json.loads(invocation["Payload"]) == {"task_id": task.id, "kind": "note_step", "run_id": run_id}


def test_oneoff_note_step_runs_the_job_only_while_active(monkeypatch, create_task):
    from app.document_parsing import oneoff_runner

    task = create_task(TaskType.NOTE_STEP)
    run = MagicMock()
    monkeypatch.setitem(sys.modules, "app.note_generation.step_jobs", SimpleNamespace(run_note_step=run))
    oneoff_runner.run_oneoff_task(task.id, "note_step")
    run.assert_called_once_with(task.id)

    task_manager.update_task_status(task.id, TaskStatus.CANCELLED)
    oneoff_runner.run_oneoff_task(task.id, "note_step")
    run.assert_called_once_with(task.id)


def test_oneoff_note_step_rejects_an_enrichment_task(create_task):
    from app.document_parsing import oneoff_runner

    task = create_task(TaskType.NOTE_ENRICHMENT)
    with pytest.raises(RuntimeError, match="not a note step task"):
        oneoff_runner.run_oneoff_task(task.id, "note_step")


def test_dispatch_paper_parse_task_sends_celery_task(monkeypatch):
    from app.document_parsing import execution

    monkeypatch.setattr(execution, "_parse_execution_backend", lambda: "celery")
    monkeypatch.setattr(execution, "_celery_broker_configured", lambda: True)
    start_run = MagicMock(return_value="run-1")
    monkeypatch.setattr(execution, "start_run", start_run)
    celery_app = MagicMock()
    monkeypatch.setattr(execution, "_get_celery_app", lambda: celery_app)

    execution.dispatch_paper_parse_task(task_id="paper-task-1")

    start_run.assert_called_once_with("celery", "paper-task-1")
    celery_app.send_task.assert_called_once_with("paper_parse", args=["paper-task-1"], kwargs=None, task_id="run-1")


def test_paper_parse_lambda_routing_uses_io_lambda_or_pdf_fallback(monkeypatch):
    from app.document_parsing import execution

    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_CPU_FUNCTION_NAME", "cpu-fn", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_IO_FUNCTION_NAME", "io-fn", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_PDF_FUNCTION_NAME", "pdf-fn", raising=False)
    assert execution._resolve_lambda_function_name("paper_parse") == "io-fn"

    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_CPU_FUNCTION_NAME", "", raising=False)
    assert execution._resolve_lambda_function_name("paper_parse") == "pdf-fn"


def test_lambda_dispatch_records_the_run_id_before_invoking_and_sends_it(monkeypatch, create_task):
    from app.document_parsing import execution

    monkeypatch.setattr(execution.settings, "PARSE_EXECUTION_BACKEND", "lambda", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_CPU_FUNCTION_NAME", "", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_IO_FUNCTION_NAME", "", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_PDF_FUNCTION_NAME", "pdf-fn", raising=False)
    monkeypatch.setattr(execution.settings, "AWS_REGION", "us-east-2", raising=False)
    task = create_task(TaskType.PAPER_PARSE)
    client = MagicMock()
    seen: list[tuple[dict, dict]] = []

    def invoke(**kwargs):
        stored = task_manager.get_task(task.id).result["execution"]
        seen.append((stored, json.loads(kwargs["Payload"])))
        return {"StatusCode": 202}

    client.invoke.side_effect = invoke
    monkeypatch.setattr(execution.boto3, "client", lambda service_name, region_name=None: client)

    execution.dispatch_paper_parse_task(task_id=task.id)

    stored_at_invoke, payload = seen[0]
    assert stored_at_invoke["backend"] == "lambda"
    assert stored_at_invoke["kind"] == "paper_parse"
    assert payload == {"task_id": task.id, "kind": "paper_parse", "run_id": stored_at_invoke["run_id"]}
    stored = task_manager.get_task(task.id).result["execution"]
    assert stored == {
        "backend": "lambda",
        "run_id": payload["run_id"],
        "lambda_function": "pdf-fn",
        "kind": "paper_parse",
    }


def test_reconcile_skips_dispatch_when_another_caller_already_claimed_the_note(monkeypatch):
    from app.document_parsing import execution

    workflow = {
        "task_folder": "task-folder",
        "slides_task_id": "slides-task",
        "recording_task_id": "recording-task",
        "note_task_id": "note-task",
    }
    tasks = {
        "slides-task": _make_task(
            "slides-task", task_type=TaskType.SLIDES, status=TaskStatus.COMPLETED, result={"workflow": workflow}
        ),
        "recording-task": _make_task(
            "recording-task", task_type=TaskType.RECORDING, status=TaskStatus.COMPLETED, result={"workflow": workflow}
        ),
        "note-task": _make_task(
            "note-task", task_type=TaskType.NOTE_GENERATION, status=TaskStatus.PENDING, result={"workflow": workflow}
        ),
    }
    monkeypatch.setattr(execution.task_manager, "get_task", lambda task_id: tasks.get(task_id))
    monkeypatch.setattr(execution.task_manager, "transition_task", MagicMock(return_value=False))
    monkeypatch.setattr(execution, "get_username_by_clerk_id", lambda _: "testuser")
    dispatch_note_generation = MagicMock()
    monkeypatch.setattr(execution, "dispatch_note_generation", dispatch_note_generation)

    execution.reconcile_workflow_after_prerequisite_change("slides-task")

    dispatch_note_generation.assert_not_called()


def test_two_prerequisites_finishing_together_dispatch_one_note_generation(monkeypatch, create_task):
    from app.document_parsing import execution

    slides = create_task(TaskType.SLIDES)
    recording = create_task(TaskType.RECORDING)
    note = create_task(TaskType.NOTE_GENERATION)
    workflow = {
        "task_folder": "task-folder",
        "slides_task_id": slides.id,
        "recording_task_id": recording.id,
        "note_task_id": note.id,
    }
    for task in (slides, recording, note):
        task_manager.update_task_status(task.id, task.status, result={"workflow": workflow})
    task_manager.update_task_status(slides.id, TaskStatus.COMPLETED, progress=100)
    task_manager.update_task_status(recording.id, TaskStatus.COMPLETED, progress=100)

    reached = threading.Barrier(2, timeout=20)

    def wait_for_both(_clerk_user_id):
        reached.wait()
        return "testuser"

    monkeypatch.setattr(execution, "get_username_by_clerk_id", wait_for_both)
    dispatch_note_generation = MagicMock()
    monkeypatch.setattr(execution, "dispatch_note_generation", dispatch_note_generation)

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lambda _: execution.reconcile_workflow_after_prerequisite_change(slides.id), range(2)))

    dispatch_note_generation.assert_called_once()
    stored = task_manager.get_task(note.id)
    assert stored.status == TaskStatus.PROCESSING
    assert stored.progress == 1
    assert stored.current_step == "queued_for_note_generation"


def test_source_step_uses_video_queue_and_oneoff_worker(monkeypatch, create_task):
    from app.document_parsing import celery_tasks, execution, oneoff_runner, source_jobs
    from app.document_parsing.task_config import get_task_routes

    monkeypatch.setattr(execution.settings, "PARSE_EXECUTION_BACKEND", "celery")
    monkeypatch.setattr(execution.settings, "NOTE_EXECUTION_BACKEND", "lambda")
    monkeypatch.setenv("REDIS_URL", "redis://redis.internal:6379")
    celery_app = MagicMock()
    monkeypatch.setattr(execution, "_get_celery_app", lambda: celery_app)
    task = create_task(TaskType.NOTE_STEP)
    execution.dispatch_source_step(task_id=task.id)
    run_id = task_manager.get_task(task.id).result["execution"]["run_id"]
    celery_app.send_task.assert_called_once_with("run_source_step", args=[task.id], kwargs=None, task_id=run_id)
    assert celery_tasks.celery_run_source_step_task.name == "run_source_step"
    assert get_task_routes()["run_source_step"] == {"queue": "video_queue"}

    run = MagicMock()
    monkeypatch.setattr(source_jobs, "run_source_step", run)
    oneoff_runner.run_oneoff_task(task.id, "source_step")
    run.assert_called_once_with(task.id)
    task_manager.update_task_status(task.id, TaskStatus.CANCELLED)
    oneoff_runner.run_oneoff_task(task.id, "source_step")
    run.assert_called_once()


def test_source_step_uses_video_container(monkeypatch, create_task):
    from app.document_parsing import execution

    client = _use_oneoff_ecs(monkeypatch, lambda **kwargs: {"tasks": [{"taskArn": "arn:step"}]})
    monkeypatch.setattr(execution.settings, "PARSE_ONEOFF_VIDEO_TASK_DEFINITION", "oneoff-video:1")
    monkeypatch.setattr(execution.settings, "PARSE_ONEOFF_VIDEO_CONTAINER_NAME", "worker-video")
    task = create_task(TaskType.NOTE_STEP)
    execution.dispatch_source_step(task_id=task.id)
    options = client.run_task.call_args.kwargs
    assert options["taskDefinition"] == "oneoff-video:1"
    assert options["overrides"]["containerOverrides"][0]["name"] == "worker-video"
    assert task_manager.get_task(task.id).result["execution"]["kind"] == "source_step"


@pytest.mark.parametrize("cpu_fn, expected", [("cpu-fn", "cpu-fn"), ("", "video-fn")])
def test_source_step_lambda(monkeypatch, create_task, cpu_fn, expected):
    from app.document_parsing import execution

    monkeypatch.setattr(execution.settings, "PARSE_EXECUTION_BACKEND", "lambda")
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_CPU_FUNCTION_NAME", cpu_fn)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_IO_FUNCTION_NAME", "io-fn")
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_VIDEO_FUNCTION_NAME", "video-fn")
    client = MagicMock()
    client.invoke.return_value = {"StatusCode": 202}
    monkeypatch.setattr(execution.boto3, "client", lambda service_name, region_name=None: client)
    task = create_task(TaskType.NOTE_STEP)
    execution.dispatch_source_step(task_id=task.id)
    run_id = task_manager.get_task(task.id).result["execution"]["run_id"]
    invocation = client.invoke.call_args.kwargs
    assert invocation["FunctionName"] == expected
    assert json.loads(invocation["Payload"]) == {"task_id": task.id, "kind": "source_step", "run_id": run_id}
