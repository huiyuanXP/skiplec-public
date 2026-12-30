"""Relation search runs through each runtime's note-job path, ending in `run_relation_extraction`."""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest

from app.document_parsing import celery_tasks, execution, oneoff_runner
from app.document_parsing.task_config import QueueType, task_registry
from app.document_parsing.task_service import TaskType, task_manager


def test_celery_runtime_sends_extract_relations_after_recording_its_run():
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
        execution.dispatch_relation_extraction(task_id="search-1")

    start_run.assert_called_once_with("celery", "search-1")
    app.send_task.assert_called_once_with("extract_relations", args=["search-1"], kwargs=None, task_id="run-1")
    assert order == ["record", "send"]


def test_celery_runtime_without_a_broker_fails_loudly():
    with (
        patch.object(execution, "_note_execution_backend", return_value="celery"),
        patch.object(execution, "_celery_broker_configured", return_value=False),
        pytest.raises(RuntimeError, match="REDIS_URL"),
    ):
        execution.dispatch_relation_extraction(task_id="search-1")


@pytest.mark.parametrize(("backend", "starter"), [("ecs_oneoff", "_run_oneoff_task"), ("lambda", "_invoke_lambda")])
def test_container_and_lambda_runtimes_start_the_relation_kind(backend, starter):
    with (
        patch.object(execution, "_note_execution_backend", return_value=backend),
        patch.object(execution, starter) as start,
    ):
        execution.dispatch_relation_extraction(task_id="search-1")

    start.assert_called_once_with("search-1", "relation_extraction")


def test_the_lambda_kind_routes_to_the_io_lambda_in_two_stage_mode_and_the_pdf_lambda_otherwise(monkeypatch):
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_CPU_FUNCTION_NAME", "cpu-fn", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_IO_FUNCTION_NAME", "io-fn", raising=False)
    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_PDF_FUNCTION_NAME", "pdf-fn", raising=False)
    assert execution._resolve_lambda_function_name("relation_extraction") == "io-fn"

    monkeypatch.setattr(execution.settings, "PARSE_LAMBDA_CPU_FUNCTION_NAME", "", raising=False)
    assert execution._resolve_lambda_function_name("relation_extraction") == "pdf-fn"


def test_the_celery_task_runs_the_job_and_is_routed_to_the_default_queue():
    with (
        patch("app.knowledge_map.relation_job.run_relation_extraction") as run,
        patch.object(celery_tasks, "_raise_if_cancelled"),
    ):
        celery_tasks.celery_extract_relations_task.run("search-1")

    run.assert_called_once_with("search-1")
    config = task_registry.get_config("extract_relations")
    assert config is not None and config.queue is QueueType.DEFAULT


def test_the_celery_task_fails_the_task_row_when_the_job_raises():
    with (
        patch("app.knowledge_map.relation_job.run_relation_extraction", side_effect=RuntimeError("worker crashed")),
        patch.object(celery_tasks, "_raise_if_cancelled"),
        patch.object(celery_tasks, "_fail_unfinished") as fail,
    ):
        celery_tasks.celery_extract_relations_task.run("search-1")

    fail.assert_called_once_with(["search-1"], "worker crashed")


def test_the_oneoff_runner_hands_the_task_to_the_celery_body(learner):
    task = task_manager.create_task(
        task_type=TaskType.RELATION_EXTRACTION, model="m", original_filename="x", clerk_user_id=learner.clerk_user_id
    )
    with patch.object(oneoff_runner.celery_extract_relations_task, "run") as run:
        oneoff_runner.run_oneoff_task(task.id, "relation_extraction")

    run.assert_called_once_with(task.id)


def test_the_oneoff_runner_refuses_a_task_of_another_type(learner):
    other = task_manager.create_task(
        task_type=TaskType.NOTE_ENRICHMENT, model="m", original_filename="x", clerk_user_id=learner.clerk_user_id
    )

    with pytest.raises(RuntimeError, match="not a relation search task"):
        oneoff_runner.run_oneoff_task(other.id, "relation_extraction")
