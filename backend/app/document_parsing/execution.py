from __future__ import annotations

import dataclasses
import json
import os
import uuid

import boto3

from app.core.config import settings
from app.document_parsing.helpers import (
    get_username_by_clerk_id,
    saved_note_chapter,
    saved_note_mode,
)
from app.document_parsing.task_service import Task, TaskStatus, hold_run, task_manager
from app.document_parsing.task_specs import RecordingSpec, SlidesSpec
from app.kernel.artifacts import OpContext, current_write_context
from app.shared.logger import get_logger

logger = get_logger(__name__)
_VIDEO_KINDS = {"recording", "source_step"}

# Lazy celery import: only imported when PARSE_EXECUTION_BACKEND=celery.
# This allows the Railway API to start without Redis when using the lambda backend.
_celery_app = None


def _get_celery_app():
    global _celery_app
    if _celery_app is None:
        from app.core.celery_app import celery_app as _ca

        _celery_app = _ca
    return _celery_app


def _celery_broker_configured() -> bool:
    return bool(os.getenv("REDIS_URL", "").strip())


_FORWARDED_ONEOFF_ENV_VARS: tuple[str, ...] = (
    "ENV",
    "REDIS_URL",
    "SECRET_KEY",
    "AUTH_ALGORITHM",
    "ACCESS_TOKEN_EXPIRE_MINUTES",
    "AWS_REGION",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "S3_ENDPOINT_URL",
    "S3_PRESIGN_ENDPOINT_URL",
    "S3_BUCKET_NAME",
    "OPENROUTER_APP_URL",
    "OPENROUTER_APP_TITLE",
    "MISTRAL_API_KEY",
    "MISTRAL_BASE_URL",
    "MISTRAL_STT_MODEL",
    "MISTRAL_STT_FALLBACK_MODEL",
    "USER_NOTE_GENERATION_MODELS",
    "USER_PARSING_MODELS",
    "MINERU_API_TOKEN",
    "MINERU_API_BASE_URL",
    "MINERU_REQUEST_TIMEOUT_SECONDS",
    "MINERU_POLL_TIMEOUT_SECONDS",
    "MINERU_POLL_INITIAL_INTERVAL_SECONDS",
    "MINERU_POLL_MAX_INTERVAL_SECONDS",
    "GATEWAY_PRICE_MARKUP",
    "CLERK_JWKS_URL",
    "CLERK_ISSUER",
    "SENTRY_DSN",
)


def _csv_to_list(raw_value: str) -> list[str]:
    return [item.strip() for item in raw_value.split(",") if item.strip()]


def _parse_execution_backend() -> str:
    return (settings.PARSE_EXECUTION_BACKEND or "celery").strip().lower()


def _note_execution_backend() -> str:
    raw_value = (settings.NOTE_EXECUTION_BACKEND or "").strip().lower()
    return raw_value or _parse_execution_backend()


def new_execution(backend: str, **metadata) -> dict:
    return {"backend": backend, "run_id": str(uuid.uuid4()), **metadata}


def start_run(backend: str, *task_ids: str, **metadata) -> str:
    """Record a new run on every task before its runtime starts it.

    The record is written ahead of the dispatch call so it cannot race the
    worker's own status writes, and startup recovery leaves every task with an
    execution record to its runtime. Each dispatch gets a fresh `run_id`, which
    also identifies the Celery message; a retry therefore never reuses a revoked
    message ID. Returns the run_id.
    """
    run = new_execution(backend, **metadata)
    result = {"execution": run}
    context = current_write_context()
    if context is not None:
        result["operation"] = dataclasses.asdict(context)
    for task_id in task_ids:
        task = task_manager.get_task(task_id)
        if not task:
            continue
        task_manager.update_task_status(task_id, task.status, result=result)
    return run["run_id"]


def job_write_context(task: Task) -> OpContext | None:
    """Restore the initiating operation's writer and group for worker artifact writes."""
    context = (task.result or {}).get("operation")
    return OpContext(**context) if context is not None else None


def _send_celery(name: str, *task_ids: str, args=None, kwargs=None) -> str:
    """Send one Celery message identified by the run_id recorded on its tasks."""
    run_id = start_run("celery", *task_ids)
    _get_celery_app().send_task(name, args=args, kwargs=kwargs, task_id=run_id)
    return run_id


def _stringify_env_value(value: object | None) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        return value if value else None
    return str(value)


def _oneoff_database_url() -> str:
    return (
        settings.PARSE_ONEOFF_DATABASE_URL.strip()
        or os.getenv("DATABASE_PUBLIC_URL", "").strip()
        or settings.DATABASE_URL.strip()
    )


def _oneoff_container_environment(task_id: str, kind: str, run_id: str) -> list[dict[str, str]]:
    values: dict[str, str] = {
        "SKIPLEC_ONEOFF_KIND": kind,
        "SKIPLEC_ONEOFF_TASK_ID": task_id,
        "SKIPLEC_ONEOFF_RUN_ID": run_id,
        "DATABASE_URL": _oneoff_database_url(),
    }

    for name in _FORWARDED_ONEOFF_ENV_VARS:
        raw_value = getattr(settings, name, None)
        if raw_value in (None, ""):
            raw_value = os.getenv(name)
        value = _stringify_env_value(raw_value)
        if value:
            values[name] = value

    return [{"name": name, "value": value} for name, value in values.items()]


def _run_oneoff_task(task_id: str, kind: str) -> None:
    cluster = settings.PARSE_ONEOFF_CLUSTER.strip()
    task_definition = (
        settings.PARSE_ONEOFF_VIDEO_TASK_DEFINITION.strip()
        if kind in _VIDEO_KINDS
        else settings.PARSE_ONEOFF_DEFAULT_TASK_DEFINITION.strip()
    )
    container_name = (
        settings.PARSE_ONEOFF_VIDEO_CONTAINER_NAME.strip()
        if kind in _VIDEO_KINDS
        else settings.PARSE_ONEOFF_DEFAULT_CONTAINER_NAME.strip()
    )
    subnets = _csv_to_list(settings.PARSE_ONEOFF_SUBNETS)
    security_groups = _csv_to_list(settings.PARSE_ONEOFF_SECURITY_GROUPS)

    missing_fields = [
        name
        for name, value in (
            ("PARSE_ONEOFF_CLUSTER", cluster),
            ("PARSE_ONEOFF_SUBNETS", ",".join(subnets)),
            ("PARSE_ONEOFF_DEFAULT/VIDEO_TASK_DEFINITION", task_definition),
            ("PARSE_ONEOFF_DEFAULT/VIDEO_CONTAINER_NAME", container_name),
        )
        if not value
    ]
    if missing_fields:
        raise RuntimeError(f"Missing one-off ECS configuration: {', '.join(missing_fields)}")

    run_id = start_run("ecs_oneoff", task_id, kind=kind)
    ecs_client = boto3.client("ecs", region_name=settings.AWS_REGION)
    response = ecs_client.run_task(
        cluster=cluster,
        taskDefinition=task_definition,
        launchType="FARGATE",
        networkConfiguration={
            "awsvpcConfiguration": {
                "subnets": subnets,
                "securityGroups": security_groups,
                "assignPublicIp": (settings.PARSE_ONEOFF_ASSIGN_PUBLIC_IP or "ENABLED").upper(),
            }
        },
        overrides={
            "containerOverrides": [
                {
                    "name": container_name,
                    "environment": _oneoff_container_environment(task_id, kind, run_id),
                }
            ]
        },
    )

    failures = response.get("failures", [])
    if failures:
        details = ", ".join(item.get("reason", "unknown failure") for item in failures)
        raise RuntimeError(f"ECS RunTask failed: {details}")

    tasks = response.get("tasks", [])
    if not tasks:
        raise RuntimeError("ECS RunTask returned no tasks")

    task_arn = tasks[0]["taskArn"]
    with hold_run([task_id], run_id):
        task = task_manager.get_task(task_id)
        if task:
            execution = {"backend": "ecs_oneoff", "run_id": run_id, "ecs_task_arn": task_arn, "kind": kind}
            task_manager.update_task_status(task_id, task.status, result={"execution": execution})
    logger.info("Launched one-off ECS task %s for %s (%s)", task_arn, task_id, kind)


def _resolve_lambda_function_name(kind: str) -> str:
    """Resolve the Lambda function to invoke for a given task kind.

    Two-stage pipeline (preferred, when PARSE_LAMBDA_CPU_FUNCTION_NAME is set):
      - source_step        -> CPU lambda for the whole job
      - slides, recording  -> CPU lambda (it will asynchronously chain to the I/O lambda)
      - note, note_enrich, note_step, cheatsheet, relation_extraction, term_extraction, plugin, account_export, paper_parse -> I/O lambda directly

    Legacy single-stage pipeline (fallback, when CPU lambda env var is empty):
      - slides, note, note_enrich, note_step, cheatsheet, relation_extraction, term_extraction, plugin, account_export, paper_parse -> PDF lambda
      - recording, source_step -> video lambda

    This fallback exists so that setting/clearing PARSE_LAMBDA_CPU_FUNCTION_NAME on
    Railway is the sole switch for activating the two-stage architecture, with a
    trivial one-env-var rollback path back to the single-stage lambdas.
    """
    cpu_fn = settings.PARSE_LAMBDA_CPU_FUNCTION_NAME.strip()
    io_fn = settings.PARSE_LAMBDA_IO_FUNCTION_NAME.strip()
    if cpu_fn and io_fn:
        # Two-stage mode
        if kind in (
            "note",
            "note_enrich",
            "note_step",
            "cheatsheet",
            "relation_extraction",
            "term_extraction",
            "plugin",
            "account_export",
            "paper_parse",
        ):
            return io_fn
        return cpu_fn

    # Legacy single-stage fallback
    if kind in _VIDEO_KINDS:
        return settings.PARSE_LAMBDA_VIDEO_FUNCTION_NAME.strip()
    return settings.PARSE_LAMBDA_PDF_FUNCTION_NAME.strip()


def _invoke_lambda(task_id: str, kind: str) -> None:
    fn = _resolve_lambda_function_name(kind)
    if not fn:
        raise RuntimeError(f"Lambda function name not configured for kind={kind}")
    run_id = start_run("lambda", task_id, lambda_function=fn, kind=kind)
    lambda_client = boto3.client("lambda", region_name=settings.AWS_REGION)
    response = lambda_client.invoke(
        FunctionName=fn,
        InvocationType="Event",
        Payload=json.dumps({"task_id": task_id, "kind": kind, "run_id": run_id}).encode(),
    )
    status = response["StatusCode"]
    if status != 202:
        raise RuntimeError(f"Lambda invoke returned unexpected status {status}")
    logger.info("Invoked Lambda %s for task %s (%s)", fn, task_id, kind)


def dispatch_slides_task(
    *,
    task_id: str,
    file_keys: list[str],
    model: str,
    original_filenames: list[str],
    username: str,
    task_folder: str,
    provider: str,
    spec: SlidesSpec,
) -> None:
    backend = _parse_execution_backend()
    if backend == "ecs_oneoff":
        _run_oneoff_task(task_id, "slides")
        return
    if backend == "lambda":
        _invoke_lambda(task_id, "slides")
        return

    if not _celery_broker_configured():
        raise RuntimeError("REDIS_URL is not configured for Celery parse backend")

    _send_celery(
        "process_slides",
        task_id,
        kwargs={
            "task_id": task_id,
            "file_keys": file_keys,
            "model": model,
            "original_filenames": original_filenames,
            "username": username,
            "task_folder": task_folder,
            "provider": provider,
            "slides_spec": spec.to_dict(),
        },
    )


def dispatch_recording_task(
    *,
    task_id: str,
    file_key: str,
    model: str,
    original_filename: str,
    subtitle_key: str | None,
    username: str,
    task_folder: str,
    provider: str,
    spec: RecordingSpec,
) -> None:
    backend = _parse_execution_backend()
    if backend == "ecs_oneoff":
        _run_oneoff_task(task_id, "recording")
        return
    if backend == "lambda":
        _invoke_lambda(task_id, "recording")
        return

    if not _celery_broker_configured():
        raise RuntimeError("REDIS_URL is not configured for Celery parse backend")

    _send_celery(
        "process_recording",
        task_id,
        kwargs={
            "task_id": task_id,
            "file_key": file_key,
            "model": model,
            "original_filename": original_filename,
            "subtitle_key": subtitle_key,
            "username": username,
            "task_folder": task_folder,
            "provider": provider,
            "recording_spec": spec.to_dict(),
        },
    )


def dispatch_note_generation(
    *,
    slides_task_id: str,
    recording_task_id: str,
    task_folder: str,
    model: str,
    username: str | None,
    language: str,
    note_task_id: str,
    provider: str,
    mode: str | None = None,
    chapter_model: str = "",
    chapter_provider: str = "",
) -> None:
    note_backend = _note_execution_backend()
    if note_backend == "ecs_oneoff":
        _run_oneoff_task(note_task_id, "note")
        return
    if note_backend == "lambda":
        _invoke_lambda(note_task_id, "note")
        return

    if not username:
        raise RuntimeError("username is required for Celery note generation")

    _send_celery(
        "generate_notes",
        note_task_id,
        kwargs={
            "slides_task_id": slides_task_id,
            "recording_task_id": recording_task_id,
            "task_folder": task_folder,
            "model": model,
            "username": username,
            "language": language,
            "note_task_id": note_task_id,
            "provider": provider,
            "mode": mode,
            "chapter_model": chapter_model,
            "chapter_provider": chapter_provider,
        },
    )


def dispatch_note_enrichment(*, task_id: str) -> None:
    """Start the ``note_enrichment`` job; its inputs live in the task's ``result.workflow``."""
    note_backend = _note_execution_backend()
    if note_backend == "ecs_oneoff":
        _run_oneoff_task(task_id, "note_enrich")
        return
    if note_backend == "lambda":
        _invoke_lambda(task_id, "note_enrich")
        return
    if not _celery_broker_configured():
        raise RuntimeError("REDIS_URL is not configured for Celery note enrichment")
    _send_celery("enrich_note", task_id, args=[task_id])


def _dispatch_step(task_id: str, kind: str, backend: str) -> None:
    if backend == "ecs_oneoff":
        _run_oneoff_task(task_id, kind)
    elif backend == "lambda":
        _invoke_lambda(task_id, kind)
    elif _celery_broker_configured():
        _send_celery(f"run_{kind}", task_id, args=[task_id])
    else:
        raise RuntimeError(f"REDIS_URL is not configured for Celery {kind.replace('_', ' ')}")


def dispatch_note_step(*, task_id: str) -> None:
    _dispatch_step(task_id, "note_step", _note_execution_backend())


def dispatch_source_step(*, task_id: str) -> None:
    _dispatch_step(task_id, "source_step", _parse_execution_backend())


def dispatch_cheatsheet_generation(*, task_id: str) -> None:
    """Start the ``cheatsheet_generation`` job; its inputs live in the task's ``result.workflow``."""
    note_backend = _note_execution_backend()
    if note_backend == "ecs_oneoff":
        _run_oneoff_task(task_id, "cheatsheet")
        return
    if note_backend == "lambda":
        _invoke_lambda(task_id, "cheatsheet")
        return
    if not _celery_broker_configured():
        raise RuntimeError("REDIS_URL is not configured for Celery cheat sheet generation")
    _send_celery("generate_cheatsheet", task_id, args=[task_id])


def dispatch_relation_extraction(*, task_id: str) -> None:
    """Start the ``relation_extraction`` job; its inputs live in the task's ``result.workflow``."""
    note_backend = _note_execution_backend()
    if note_backend == "ecs_oneoff":
        _run_oneoff_task(task_id, "relation_extraction")
        return
    if note_backend == "lambda":
        _invoke_lambda(task_id, "relation_extraction")
        return
    if not _celery_broker_configured():
        raise RuntimeError("REDIS_URL is not configured for Celery relation search")
    _send_celery("extract_relations", task_id, args=[task_id])


def dispatch_term_extraction(*, task_id: str) -> None:
    """Start the ``term_extraction`` job; its inputs live in the task's ``result.workflow``."""
    note_backend = _note_execution_backend()
    if note_backend == "ecs_oneoff":
        _run_oneoff_task(task_id, "term_extraction")
        return
    if note_backend == "lambda":
        _invoke_lambda(task_id, "term_extraction")
        return
    if not _celery_broker_configured():
        raise RuntimeError("REDIS_URL is not configured for Celery term extraction")
    _send_celery("extract_terms", task_id, args=[task_id])


def dispatch_plugin_task(*, task_id: str) -> None:
    """Dispatch a plugin tool or recipe with its inputs stored in the task workflow."""
    backend = _note_execution_backend()
    if backend == "ecs_oneoff":
        _run_oneoff_task(task_id, "plugin")
        return
    if backend == "lambda":
        _invoke_lambda(task_id, "plugin")
        return
    if not _celery_broker_configured():
        raise RuntimeError("REDIS_URL is not configured for Celery plugin tasks")
    _send_celery("run_plugin_task", task_id, args=[task_id])


def dispatch_account_export(*, task_id: str) -> None:
    """Start the ``account_export`` job through the runtime task facade."""
    note_backend = _note_execution_backend()
    if note_backend == "ecs_oneoff":
        _run_oneoff_task(task_id, "account_export")
        return
    if note_backend == "lambda":
        _invoke_lambda(task_id, "account_export")
        return
    if not _celery_broker_configured():
        raise RuntimeError("REDIS_URL is not configured for Celery account export")
    _send_celery("export_account_data", task_id, args=[task_id])


def dispatch_paper_parse_task(*, task_id: str) -> None:
    """Start the ``paper_parse`` job through the runtime task facade."""
    backend = _parse_execution_backend()
    if backend == "ecs_oneoff":
        _run_oneoff_task(task_id, "paper_parse")
        return
    if backend == "lambda":
        _invoke_lambda(task_id, "paper_parse")
        return
    if not _celery_broker_configured():
        raise RuntimeError("REDIS_URL is not configured for Celery paper parsing")
    _send_celery("paper_parse", task_id, args=[task_id])


def dispatch_combined_workflow(
    *,
    slides_task_id: str,
    recording_task_id: str,
    note_task_id: str,
    slides_file_keys: list[str],
    recording_file_key: str,
    subtitle_key: str | None,
    model: str,
    username: str,
    language: str,
    task_folder: str,
    provider: str,
    slides_model: str | None,
    recording_model: str | None,
    note_model: str | None,
    slides_spec: SlidesSpec,
    recording_spec: RecordingSpec,
    note_provider: str | None = None,
    mode: str | None = None,
    chapter_model: str = "",
    chapter_provider: str = "",
) -> None:
    effective_slides_model = slides_model or model
    effective_recording_model = recording_model or model
    effective_note_model = note_model or model
    effective_note_provider = note_provider or provider

    if _parse_execution_backend() in ("ecs_oneoff", "lambda"):
        dispatch_slides_task(
            task_id=slides_task_id,
            file_keys=slides_file_keys,
            model=effective_slides_model,
            original_filenames=[key.split("/")[-1] for key in slides_file_keys],
            username=username,
            task_folder=task_folder,
            provider=provider,
            spec=slides_spec,
        )
        dispatch_recording_task(
            task_id=recording_task_id,
            file_key=recording_file_key,
            model=effective_recording_model,
            original_filename=recording_file_key.split("/")[-1],
            subtitle_key=subtitle_key,
            username=username,
            task_folder=task_folder,
            provider=provider,
            spec=recording_spec,
        )
        start_run(_note_execution_backend(), note_task_id, kind="note")
        return

    _send_celery(
        "process_slides_and_recording",
        slides_task_id,
        recording_task_id,
        note_task_id,
        kwargs={
            "slides_task_id": slides_task_id,
            "recording_task_id": recording_task_id,
            "note_task_id": note_task_id,
            "slides_file_keys": slides_file_keys,
            "recording_file_key": recording_file_key,
            "subtitle_key": subtitle_key,
            "model": model,
            "username": username,
            "language": language,
            "task_folder": task_folder,
            "provider": provider,
            "note_provider": effective_note_provider,
            "slides_model": effective_slides_model,
            "recording_model": effective_recording_model,
            "note_model": effective_note_model,
            "mode": mode,
            "chapter_model": chapter_model,
            "chapter_provider": chapter_provider,
            "slides_spec": slides_spec.to_dict(),
            "recording_spec": recording_spec.to_dict(),
        },
    )


def _update_note_terminal_state(note_task: Task, status: TaskStatus, error_message: str | None = None) -> None:
    if note_task.status == status and status != TaskStatus.FAILED:
        return
    task_manager.update_task_status(
        note_task.id,
        status,
        error_message=error_message,
    )


def reconcile_workflow_after_prerequisite_change(task_id: str) -> None:
    task = task_manager.get_task(task_id)
    if not task:
        return

    workflow = (task.result or {}).get("workflow") if isinstance(task.result, dict) else None
    if not isinstance(workflow, dict):
        return

    note_task_id = workflow.get("note_task_id")
    slides_task_id = workflow.get("slides_task_id")
    recording_task_id = workflow.get("recording_task_id")
    if not all([note_task_id, slides_task_id, recording_task_id]):
        return

    slides_task = task_manager.get_task(slides_task_id)
    recording_task = task_manager.get_task(recording_task_id)
    note_task = task_manager.get_task(note_task_id)
    if not slides_task or not recording_task or not note_task:
        return

    if note_task.status in (TaskStatus.COMPLETED, TaskStatus.CANCELLED):
        return

    if slides_task.status == TaskStatus.FAILED:
        _update_note_terminal_state(note_task, TaskStatus.FAILED, "Slides task failed")
        return

    if recording_task.status == TaskStatus.FAILED:
        _update_note_terminal_state(note_task, TaskStatus.FAILED, "Recording task failed")
        return

    if slides_task.status == TaskStatus.CANCELLED or recording_task.status == TaskStatus.CANCELLED:
        _update_note_terminal_state(note_task, TaskStatus.CANCELLED)
        return

    if slides_task.status != TaskStatus.COMPLETED or recording_task.status != TaskStatus.COMPLETED:
        return

    if note_task.status not in (TaskStatus.PENDING, TaskStatus.FAILED):
        return

    # A retried prerequisite may have its own provider. The note owns its generation settings.
    note_workflow = (note_task.result or {}).get("workflow")
    if isinstance(note_workflow, dict):
        workflow = note_workflow
    username = get_username_by_clerk_id(note_task.clerk_user_id)
    # Both prerequisites finishing concurrently must dispatch note generation once.
    if not task_manager.transition_task(
        note_task.id,
        note_task.status,
        TaskStatus.PROCESSING,
        progress=1,
        current_step="queued_for_note_generation",
    ):
        return
    note_result = note_task.result if isinstance(note_task.result, dict) else {}
    saved_chapter_model, saved_chapter_provider = saved_note_chapter(note_result)
    if not saved_chapter_model:
        saved_chapter_model = (workflow.get("chapter_model") or "").strip()
        saved_chapter_provider = (workflow.get("chapter_provider") or "").strip()
    note_mode = saved_note_mode(note_result) or saved_note_mode({"workflow": workflow})
    note_provider = workflow.get("note_provider") or workflow.get("provider", "")
    try:
        dispatch_note_generation(
            slides_task_id=slides_task_id,
            recording_task_id=recording_task_id,
            task_folder=workflow.get("task_folder") or note_task.short_id or note_task.id,
            model=workflow.get("note_model") or note_task.model,
            username=username,
            language=workflow.get("language", "中文"),
            note_task_id=note_task.id,
            provider=note_provider,
            mode=note_mode,
            chapter_model=saved_chapter_model,
            chapter_provider=saved_chapter_provider,
        )
    except Exception as exc:
        task_manager.update_task_status(
            note_task.id,
            TaskStatus.FAILED,
            error_message=f"Auto-trigger failed: {str(exc)[:200]}",
        )
        logger.error("Failed to dispatch note generation for %s: %s", note_task.id, exc)


def stop_dispatched_task(task: Task) -> str | None:
    execution = (task.result or {}).get("execution") if isinstance(task.result, dict) else None
    if isinstance(execution, dict):
        backend = execution.get("backend")
        if backend == "ecs_oneoff":
            task_arn = execution.get("ecs_task_arn")
            cluster = settings.PARSE_ONEOFF_CLUSTER.strip()
            if task_arn and cluster:
                ecs_client = boto3.client("ecs", region_name=settings.AWS_REGION)
                ecs_client.stop_task(cluster=cluster, task=task_arn, reason="User requested cancellation")
            return "ecs_task"
        if backend == "lambda":
            # Lambda invocations cannot be stopped once fired. The caller persists
            # CANCELLED; the Lambda's later status writes are rejected by
            # update_task_status and its worker stops at the next cancel check.
            return "lambda_task"
        if backend == "celery":
            run_id = execution.get("run_id")
            if run_id:
                _get_celery_app().control.revoke(run_id, terminate=False)
                return "celery_task"
    return None
