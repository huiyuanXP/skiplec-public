from __future__ import annotations

import os
import signal
import sys

from app.core.config import settings
from app.document_parsing.celery_tasks import (
    celery_account_export_task,
    celery_enrich_note_task,
    celery_extract_relations_task,
    celery_extract_terms_task,
    celery_generate_cheatsheet_task,
    celery_generate_notes_task,
    celery_paper_parse_task,
    celery_process_recording_task,
    celery_process_slides_task,
    celery_run_note_step_task,
    celery_run_plugin_task,
    celery_run_source_step_task,
)
from app.document_parsing.helpers import (
    get_username_by_clerk_id,
    saved_note_chapter,
    saved_note_mode,
)
from app.document_parsing.task_service import TaskStatus, TaskType, hold_run, task_manager
from app.document_parsing.task_specs import RecordingSpec, SlidesSpec
from app.shared.logger import get_logger

logger = get_logger(__name__)

TASK_TIMEOUT_SECONDS = int(settings.ONEOFF_TASK_TIMEOUT_SECONDS)


class _OneOffTaskTimeout(BaseException):
    """Signal-handler escape for paper_parse; reconciled after the parse locks unwind."""


def _make_timeout_handler(task_id: str, kind: str):
    def _handler(signum, frame):
        logger.error(
            "Task %s (%s) timed out after %ss — marking as timed_out",
            task_id,
            kind,
            TASK_TIMEOUT_SECONDS,
        )
        if kind == "paper_parse":
            raise _OneOffTaskTimeout()
        task_manager.update_task_status(
            task_id,
            TaskStatus.TIMED_OUT,
            error_message="Task timed out",
        )
        sys.exit(1)

    return _handler


def _require_task(task_id: str):
    task = task_manager.get_task(task_id)
    if not task:
        raise RuntimeError(f"Task not found: {task_id}")
    return task


def _require_username(clerk_user_id: str) -> str:
    username = get_username_by_clerk_id(clerk_user_id)
    if not username:
        raise RuntimeError(f"Username not found for clerk user {clerk_user_id}")
    return username


def _task_workflow(task) -> dict:
    return task.result.get("workflow", {}) if isinstance(task.result, dict) else {}


def _task_inputs(task) -> dict:
    return task.result.get("inputs", {}) if isinstance(task.result, dict) else {}


def run_oneoff_task(task_id: str, kind: str, stop_after_cpu: bool = False) -> None:
    """Execute a one-off processing task (ECS oneoff container or Lambda).

    Args:
        task_id: Task identifier.
        kind: "slides" | "recording" | "note" | "note_enrich" | "note_step" | "cheatsheet" | "relation_extraction"
            | "term_extraction" | "plugin" | "account_export" | "paper_parse" | "source_step".
        stop_after_cpu: If True, the underlying slides/recording processor will exit
            after the CPU phase (PDF -> PNG or frame extraction + MP3 conversion).
            Used by the two-stage Lambda pipeline where the CPU Lambda invokes this
            with the flag set, then triggers a separate I/O Lambda to finish.
            Ignored for every kind except "slides" and "recording".
    """
    task = task_manager.get_task(task_id, strict=True)
    if not task:
        if kind == "paper_parse":
            logger.info("Paper parse task %s no longer exists; skipping", task_id)
            return
        raise RuntimeError(f"Task not found: {task_id}")
    if kind == "plugin":
        if task.type != TaskType.PLUGIN:
            raise RuntimeError(f"Task {task_id} is not a plugin task")
        from app.plugin_host import host

        host.start(monitor=False)
        celery_run_plugin_task.run(task_id)
        return

    workflow = _task_workflow(task)
    inputs = _task_inputs(task)
    username = _require_username(task.clerk_user_id)
    task_folder = workflow.get("task_folder") or task.short_id or task.id
    provider = workflow.get("provider", "")

    if kind == "slides":
        if task.type != TaskType.SLIDES:
            raise RuntimeError(f"Task {task_id} is not a slides task")
        file_keys = inputs.get("keys") or []
        if not file_keys and not inputs.get("images_only"):
            raise RuntimeError(f"Slides task {task_id} is missing input keys")
        original_filenames = task.original_filename.split(", ") if task.original_filename else []
        celery_process_slides_task.run(
            task_id=task_id,
            file_keys=file_keys,
            model=task.model,
            original_filenames=original_filenames,
            username=username,
            task_folder=task_folder,
            provider=provider,
            slides_spec=SlidesSpec.from_task_result(task.result).to_dict(),
            stop_after_cpu=stop_after_cpu,
        )
        return

    if kind == "recording":
        if task.type != TaskType.RECORDING:
            raise RuntimeError(f"Task {task_id} is not a recording task")
        file_key = inputs.get("file_key")
        if not file_key:
            raise RuntimeError(f"Recording task {task_id} is missing input key")
        celery_process_recording_task.run(
            task_id=task_id,
            file_key=file_key,
            model=task.model,
            original_filename=task.original_filename,
            subtitle_key=inputs.get("subtitle_key"),
            username=username,
            task_folder=task_folder,
            provider=provider,
            recording_spec=RecordingSpec.from_task_result(task.result).to_dict(),
            stop_after_cpu=stop_after_cpu,
        )
        return

    if kind == "note":
        if task.type != TaskType.NOTE_GENERATION:
            raise RuntimeError(f"Task {task_id} is not a note task")
        slides_task_id = workflow.get("slides_task_id")
        recording_task_id = workflow.get("recording_task_id")
        if not slides_task_id or not recording_task_id:
            raise RuntimeError(f"Note task {task_id} is missing workflow prerequisites")
        note_result = task.result if isinstance(task.result, dict) else {}
        chapter_model, chapter_provider = saved_note_chapter(note_result)
        celery_generate_notes_task.run(
            slides_task_id=slides_task_id,
            recording_task_id=recording_task_id,
            task_folder=task_folder,
            model=workflow.get("note_model") or task.model,
            username=username,
            language=workflow.get("language", "中文"),
            note_task_id=task_id,
            provider=workflow.get("note_provider") or provider,
            mode=saved_note_mode(note_result) or workflow.get("mode"),
            chapter_model=chapter_model,
            chapter_provider=chapter_provider,
        )
        return

    if kind == "note_enrich":
        if task.type != TaskType.NOTE_ENRICHMENT:
            raise RuntimeError(f"Task {task_id} is not a note enrichment task")
        celery_enrich_note_task.run(task_id)
        return

    if kind in ("note_step", "source_step"):
        if task.type != TaskType.NOTE_STEP:
            raise RuntimeError(f"Task {task_id} is not a note step task")
        worker = celery_run_source_step_task if kind == "source_step" else celery_run_note_step_task
        worker.run(task_id)
        return

    if kind == "cheatsheet":
        if task.type != TaskType.CHEATSHEET_GENERATION:
            raise RuntimeError(f"Task {task_id} is not a cheat sheet task")
        celery_generate_cheatsheet_task.run(task_id)
        return

    if kind == "relation_extraction":
        if task.type != TaskType.RELATION_EXTRACTION:
            raise RuntimeError(f"Task {task_id} is not a relation search task")
        celery_extract_relations_task.run(task_id)
        return

    if kind == "term_extraction":
        if task.type != TaskType.TERM_EXTRACTION:
            raise RuntimeError(f"Task {task_id} is not a term extraction task")
        celery_extract_terms_task.run(task_id)
        return

    if kind == "account_export":
        if task.type != TaskType.ACCOUNT_EXPORT:
            raise RuntimeError(f"Task {task_id} is not an account export task")
        celery_account_export_task.run(task_id)
        return

    if kind == "paper_parse":
        if task.type != TaskType.PAPER_PARSE:
            raise RuntimeError(f"Task {task_id} is not a paper parse task")
        celery_paper_parse_task.run(task_id)
        return

    raise RuntimeError(f"Unsupported one-off task kind: {kind}")


def main() -> None:
    task_id = os.getenv("SKIPLEC_ONEOFF_TASK_ID", "").strip()
    kind = os.getenv("SKIPLEC_ONEOFF_KIND", "").strip().lower()
    if not task_id or not kind:
        raise RuntimeError("SKIPLEC_ONEOFF_TASK_ID and SKIPLEC_ONEOFF_KIND are required")
    run_id = os.getenv("SKIPLEC_ONEOFF_RUN_ID", "").strip()

    with hold_run([task_id], run_id or None):
        signal.signal(signal.SIGALRM, _make_timeout_handler(task_id, kind))
        signal.alarm(TASK_TIMEOUT_SECONDS)
        logger.info(
            "Starting one-off runner for task %s (%s), run_id=%s timeout=%ss",
            task_id,
            kind,
            run_id or "-",
            TASK_TIMEOUT_SECONDS,
        )
        timed_out = False
        try:
            run_oneoff_task(task_id, kind)
        except _OneOffTaskTimeout:
            timed_out = True
        finally:
            signal.alarm(0)
        if timed_out:
            from app.paper_reader.parse_job import timeout_paper_parse_task

            try:
                timeout_paper_parse_task(task_id)
            except Exception:
                logger.exception("Failed to mark paper parse task %s timed out", task_id)
            sys.exit(1)
        logger.info("Finished one-off runner for task %s (%s)", task_id, kind)


if __name__ == "__main__":
    main()
    sys.exit(0)
