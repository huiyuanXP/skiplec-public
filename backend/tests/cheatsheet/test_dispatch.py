"""Cheat-sheet generation runs through each runtime's note-job path.

The facade `dispatch_cheatsheet_generation` picks Celery, an ECS one-off container or a Lambda
invoke like `dispatch_note_enrichment`; every route ends in `run_cheatsheet_generation`.
"""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest

from app.cheatsheet import tasks
from app.cheatsheet.service import Scope, ScopeType
from app.document_parsing import celery_tasks, execution, oneoff_runner
from app.document_parsing.task_config import QueueType, task_registry
from app.document_parsing.task_service import TaskType, task_manager


def test_celery_runtime_sends_generate_cheatsheet_after_recording_its_run():
    order: list[str] = []
    app = MagicMock()
    app.send_task.side_effect = lambda *a, **k: order.append("send")

    def record_run(*args, **kwargs):
        order.append("record")
        return "run-1"

    with (
        patch.object(execution, "_note_execution_backend", return_value="celery"),
        patch.object(execution, "_celery_broker_configured", return_value=True),
        patch.object(execution, "start_run", side_effect=record_run) as start_run,
        patch.object(execution, "_get_celery_app", return_value=app),
    ):
        execution.dispatch_cheatsheet_generation(task_id="sheet-1")

    start_run.assert_called_once_with("celery", "sheet-1")
    app.send_task.assert_called_once_with("generate_cheatsheet", args=["sheet-1"], kwargs=None, task_id="run-1")
    assert order == ["record", "send"]


def test_celery_runtime_without_a_broker_fails_loudly():
    with (
        patch.object(execution, "_note_execution_backend", return_value="celery"),
        patch.object(execution, "_celery_broker_configured", return_value=False),
        pytest.raises(RuntimeError, match="REDIS_URL"),
    ):
        execution.dispatch_cheatsheet_generation(task_id="sheet-1")


def test_ecs_oneoff_runtime_starts_a_cheatsheet_container():
    with (
        patch.object(execution, "_note_execution_backend", return_value="ecs_oneoff"),
        patch.object(execution, "_run_oneoff_task") as run,
    ):
        execution.dispatch_cheatsheet_generation(task_id="sheet-1")

    run.assert_called_once_with("sheet-1", "cheatsheet")


def test_lambda_runtime_invokes_the_worker_lambda_with_the_cheatsheet_kind():
    with (
        patch.object(execution, "_note_execution_backend", return_value="lambda"),
        patch.object(execution, "_invoke_lambda") as invoke,
    ):
        execution.dispatch_cheatsheet_generation(task_id="sheet-1")

    invoke.assert_called_once_with("sheet-1", "cheatsheet")


def test_lambda_kind_routes_to_the_io_lambda_in_two_stage_mode_and_the_pdf_lambda_otherwise(monkeypatch):
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_CPU_FUNCTION_NAME", "cpu-fn", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_IO_FUNCTION_NAME", "io-fn", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_PDF_FUNCTION_NAME", "pdf-fn", raising=False)
    assert execution._resolve_lambda_function_name("cheatsheet") == "io-fn"

    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_CPU_FUNCTION_NAME", "", raising=False)
    assert execution._resolve_lambda_function_name("cheatsheet") == "pdf-fn"


def test_the_lambda_invoke_payload_carries_the_task_id_kind_and_run_id(monkeypatch):
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_CPU_FUNCTION_NAME", "cpu-fn", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_IO_FUNCTION_NAME", "io-fn", raising=False)
    client = MagicMock()
    client.invoke.return_value = {"StatusCode": 202}
    with (
        patch.object(execution.boto3, "client", return_value=client),
        patch.object(execution, "start_run", return_value="run-1") as start_run,
    ):
        execution._invoke_lambda("sheet-1", "cheatsheet")

    start_run.assert_called_once_with("lambda", "sheet-1", lambda_function="io-fn", kind="cheatsheet")
    kwargs = client.invoke.call_args.kwargs
    assert kwargs["FunctionName"] == "io-fn" and kwargs["InvocationType"] == "Event"
    assert kwargs["Payload"] == b'{"task_id": "sheet-1", "kind": "cheatsheet", "run_id": "run-1"}'


def test_the_celery_task_runs_the_job_and_is_routed_to_the_default_queue():
    with patch("app.cheatsheet.job.run_cheatsheet_generation") as run, patch.object(celery_tasks, "_raise_if_cancelled"):
        celery_tasks.celery_generate_cheatsheet_task.run("sheet-1")

    run.assert_called_once_with("sheet-1")
    config = task_registry.get_config("generate_cheatsheet")
    assert config is not None and config.queue is QueueType.DEFAULT


def test_the_celery_task_fails_the_task_row_when_the_job_raises():
    with (
        patch("app.cheatsheet.job.run_cheatsheet_generation", side_effect=RuntimeError("worker crashed")),
        patch.object(celery_tasks, "_raise_if_cancelled"),
        patch.object(celery_tasks, "_fail_unfinished") as fail,
    ):
        celery_tasks.celery_generate_cheatsheet_task.run("sheet-1")

    fail.assert_called_once_with(["sheet-1"], "worker crashed")


def test_the_oneoff_runner_hands_a_cheatsheet_task_to_the_celery_body(learner, monkeypatch):
    monkeypatch.setattr(tasks, "dispatch_cheatsheet_generation", lambda *, task_id: None)
    learner.put_note("task-one", "# Memory\n\nThe TLB.\n")
    task_id = tasks.start_generation(
        learner.clerk_user_id, Scope(ScopeType.NOTE, "task-one"), model="gpt-6-luna", provider="builtin"
    ).task_id
    with patch.object(oneoff_runner.celery_generate_cheatsheet_task, "run") as run:
        oneoff_runner.run_oneoff_task(task_id, "cheatsheet")

    run.assert_called_once_with(task_id)


def test_the_oneoff_runner_refuses_a_task_of_another_type(learner):
    other = task_manager.create_task(
        task_type=TaskType.NOTE_ENRICHMENT, model="m", original_filename="x", clerk_user_id=learner.clerk_user_id
    )

    with pytest.raises(RuntimeError, match="not a cheat sheet task"):
        oneoff_runner.run_oneoff_task(other.id, "cheatsheet")
