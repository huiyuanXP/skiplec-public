"""Start recording enrichment for an owned Markdown note."""

import os

from pydantic import Field

from app.core.errors import capture_error
from app.document_parsing.enrichment_job import ALREADY_ENRICHED, already_enriched
from app.document_parsing.execution import dispatch_note_enrichment
from app.document_parsing.helpers import check_negative_balance, validate_user_model_access
from app.document_parsing.run_liveness import settle_lost_run
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.kernel import operations as ops
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.llm.model_source import agent_provider_id
from app.note_generation.chaptered.regenerate import saved_writer_model
from app.note_generation.enrichment.pipeline import TranscriptMissing, load_enrich_sources
from app.note_generation.step_inputs import resolve_note_folder
from app.notes import note_helpers
from app.persistence.locking import NamedLockTimeout, named_lock
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)
_ALREADY_RUNNING = "An enrichment of this note is already running"


class EnrichNote(ops.OperationInput):
    task_id: str
    model: str | None = None
    language: str | None = Field(default=None, max_length=32)
    provider: str = ""
    recording_task_id: str | None = Field(default=None, max_length=128)
    force: bool = False


def _resolve(request: EnrichNote, caller: ops.OperationCaller) -> str:
    return resolve_note_folder(caller.user, request.task_id)


@ops.operation(
    "note.enrich",
    description=(
        "Enrich an existing Markdown note with its recording transcript. Use the note's task_id "
        "from source.list and set force=true to repeat the same recording. Poll job.get with the job_id."
    ),
    input=EnrichNote,
    output=ops.JobHandle,
    scope="notes:write",
    side_effect="write",
    idempotent=False,
    undo="head",
    mode="job",
    resolve=_resolve,
)
def enrich(request: EnrichNote, call: ops.OperationCall) -> ops.JobHandle:
    user = call.caller.user
    folder = call.target
    short_id = request.task_id
    if not any(
        not name.startswith(".") and note_helpers._is_note_file(name)
        for name in map(os.path.basename, UniversalFileHandler.list_files(folder, "*.md"))
    ):
        raise ops.not_found("This task has no note to enrich")
    try:
        sources = load_enrich_sources(folder, register=False)
    except TranscriptMissing as exc:
        raise ops.conflict(
            "This note has no recording transcript yet. Attach a recording to the task and wait for it "
            "to finish processing, then enrich the note."
        ) from exc
    if already_enriched(folder, sources.transcript_sha256) and not request.force:
        raise ops.conflict(ALREADY_ENRICHED)

    try:
        with named_lock(f"note-regenerate:{user.clerk_user_id}:{short_id}", timeout=5):
            for in_flight in task_manager.get_incomplete_tasks_by_folder(short_id, user.clerk_user_id):
                settle_lost_run(in_flight)
            if task_manager.get_incomplete_tasks_by_folder(
                short_id, user.clerk_user_id, task_types=[TaskType.NOTE_ENRICHMENT]
            ):
                raise ops.conflict(_ALREADY_RUNNING)
            agent_provider = agent_provider_id(request.provider) is not None
            if agent_provider:
                model = (request.model or "").strip()
                if not model:
                    raise ops.OperationError(
                        "invalid_input", 422, f"Choose a model for Agent Provider '{request.provider}'."
                    )
            else:
                model = request.model or saved_writer_model(folder)
            provider = resolve_endpoint_for_dispatch(user.clerk_user_id, request.provider, model)
            validate_user_model_access(user.effective_role, model, "note_generation", provider)
            check_negative_balance(user.clerk_user_id)
            task = task_manager.create_task(
                task_type=TaskType.NOTE_ENRICHMENT,
                model=model,
                original_filename=f"Note enrichment for {short_id}",
                clerk_user_id=user.clerk_user_id,
                short_id=short_id,
                result={
                    "workflow": {
                        "task_folder": short_id,
                        "model": model,
                        "language": request.language,
                        "provider": provider,
                        "recording_task_id": request.recording_task_id,
                        "force": request.force,
                    }
                },
            )
    except NamedLockTimeout as exc:
        raise ops.conflict(_ALREADY_RUNNING) from exc

    try:
        dispatch_note_enrichment(task_id=task.id)
    except Exception as exc:
        capture_error(exc, context="note-enrichment-dispatch")
        task_manager.update_task_status(task.id, TaskStatus.FAILED, error_message=str(exc)[:500])
        raise ops.OperationError("failed", 500, "Failed to start note enrichment") from exc
    logger.info(f"Note enrichment queued for folder: {folder}, model: {model}, task: {task.id}")
    return ops.JobHandle(job_id=task.id, status="pending")
