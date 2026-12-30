"""Serialize recording enrichment and save against the note version observed under the paid stage lock."""

import asyncio
import hashlib
import json
import os
from dataclasses import dataclass, replace
from datetime import datetime, timezone

from app.core.errors import capture_error
from app.document_parsing.execution import job_write_context
from app.document_parsing.helpers import (
    AUDIO_EXTENSIONS,
    VIDEO_EXTENSIONS,
    get_username_by_clerk_id,
)
from app.document_parsing.task_service import Task, TaskStatus, TaskType, task_manager
from app.kernel.artifacts import (
    current_write_context,
    get_artifact_store,
    workspace_for_task_folder,
    write_context,
)
from app.kernel.recipe_runner import RecipeRun, RunOptions, recipe_run
from app.note_generation.chaptered.writer import GenerationCancelled
from app.note_generation.enrichment.pipeline import (
    EnrichInputs,
    EnrichManifest,
    EnrichmentFailed,
    NoteMissing,
    enrich_note,
    enrichment_progress,
    load_enrich_inputs,
    manifest_path,
    record_original,
    write_manifest,
)
from app.notes import note_store
from app.notes.note_store import NoteFileChanged, NoteVersionConflict
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder

logger = get_logger(__name__)
ALREADY_ENRICHED = "This note was already enriched with this recording. Enrich again with force=true."


def already_enriched(folder: str, fingerprint: str) -> bool:
    previous = UniversalFileHandler.read_current_file(os.path.join(folder, "note_parts", "enrich.json"))
    try:
        run = json.loads(previous) if previous else {}
    except ValueError:
        return False
    return isinstance(run, dict) and run.get("status") == "completed" and run.get("transcript_sha256") == fingerprint


class NoteChangedDuringEnrichment(RuntimeError):
    """The note was saved or renamed while the job ran; the enriched version is discarded."""


def recording_files(task_folder: str) -> list[str]:
    """Audio and video files directly in the task folder."""
    names = {os.path.basename(p) for p in UniversalFileHandler.list_files(task_folder)}
    return sorted(n for n in names if os.path.splitext(n)[1].lower() in AUDIO_EXTENSIONS | VIDEO_EXTENSIONS)


def run_note_enrichment(task_id: str) -> None:
    task = task_manager.get_task(task_id)
    if not task or task.type != TaskType.NOTE_ENRICHMENT:
        raise RuntimeError(f"Task {task_id} is not a note enrichment task")
    if task.status in (TaskStatus.COMPLETED, TaskStatus.CANCELLED, TaskStatus.FAILED, TaskStatus.TIMED_OUT):
        return
    workflow = (task.result or {}).get("workflow") or {}
    short_id = workflow.get("task_folder") or task.short_id
    username = get_username_by_clerk_id(task.clerk_user_id)
    if not username or not short_id:
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message="Task owner or folder not found")
        return
    try:
        folder = resolve_user_task_folder(username, short_id)
        model = workflow.get("model") or task.model
        endpoint = (workflow.get("provider") or "").strip() or None

        def progress(step: str, done: int, total: int) -> None:
            if task_manager.should_stop(task_id):
                raise asyncio.CancelledError
            current_step, percent = enrichment_progress(step, done, total)
            task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=percent, current_step=current_step)

        options = RunOptions(
            model=model,
            endpoint=endpoint,
            clerk_user_id=task.clerk_user_id,
            task_id=task_id,
            should_stop=lambda: task_manager.should_stop(task_id),
            on_progress=progress,
        )
        with write_context(job_write_context(task)), recipe_run("note.enrich", folder, options) as run:
            _enrich_locked(task, username, short_id, run)
    except asyncio.CancelledError as exc:
        # Celery's guarded runner recognizes generation cancellation at the job boundary.
        raise GenerationCancelled(task_id) from exc
    except EnrichmentFailed as exc:
        logger.warning(f"[ENRICH] Task {task_id} failed: {exc}")
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=str(exc)[:1000])
    except Exception as exc:
        capture_error(exc, context="note-enrichment")
        logger.error(f"[ENRICH] Task {task_id} failed", exc_info=True)
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=str(exc)[:1000])


PENDING_FILE = "enrich.pending.json"


@dataclass(frozen=True)
class PendingEnrichment:
    """Paid result ready to write back, kept until the manifest and task state are recorded."""

    task_id: str
    group_id: str | None
    base_version: int
    saved_version: int
    note_file: str
    note_sha256: str
    markdown: str
    manifest: EnrichManifest


def _pending_path(folder: str) -> str:
    return os.path.join(folder, "note_parts", PENDING_FILE)


def _load_pending(folder: str) -> PendingEnrichment | None:
    raw = UniversalFileHandler.read_current_file(_pending_path(folder))
    if raw is None:
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        logger.warning(f"[ENRICH] Ignoring unreadable pending checkpoint in {folder}")
        return None
    try:
        task_id = data["task_id"]
        if not isinstance(task_id, str) or not task_id:
            raise ValueError
        manifest = EnrichManifest.model_validate(data["manifest"])
        return PendingEnrichment(
            task_id=task_id,
            group_id=data.get("group_id"),
            base_version=int(data["base_version"]),
            saved_version=int(data["saved_version"]),
            note_file=str(data["note_file"]),
            note_sha256=str(data["note_sha256"]),
            markdown=str(data["markdown"]),
            manifest=manifest,
        )
    except (KeyError, TypeError, ValueError):
        logger.warning(f"[ENRICH] Ignoring invalid pending checkpoint in {folder}")
        return None


def _write_pending(
    folder: str,
    task_id: str,
    *,
    group_id: str | None,
    base_version: int,
    saved_version: int,
    note_file: str,
    markdown: str,
    manifest: EnrichManifest,
) -> None:
    payload = {
        "task_id": task_id,
        "group_id": group_id,
        "base_version": base_version,
        "saved_version": saved_version,
        "note_file": note_file,
        "note_sha256": hashlib.sha256(markdown.encode("utf-8")).hexdigest(),
        "markdown": markdown,
        "manifest": manifest.model_dump(mode="json"),
    }
    UniversalFileHandler.write_checkpoint(_pending_path(folder), json.dumps(payload, ensure_ascii=False, indent=2))


def _remove_pending(folder: str) -> None:
    if not UniversalFileHandler.remove(_pending_path(folder)):
        logger.warning(f"[ENRICH] Could not clear the pending checkpoint of {folder}")


def _completed_manifest(folder: str, task_id: str) -> EnrichManifest | None:
    raw = UniversalFileHandler.read_current_file(manifest_path(folder))
    if raw is None:
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(data, dict) or data.get("status") != "completed" or data.get("job_id") != task_id:
        return None
    try:
        return EnrichManifest.model_validate(data)
    except ValueError:
        return None


def _written_back(workspace: str, pending: PendingEnrichment) -> bool:
    """Match this task's save by its operation group, or the recorded output digest."""
    store = get_artifact_store()
    if pending.group_id:
        return any(
            record.artifact_kind == "note.final" and record.artifact_key == "note"
            for record in store.list_group_checkpoints(workspace, pending.group_id)
        )
    return any(
        artifact.producer == "user:enrichment"
        and (artifact.content_ref or {}).get("sha256") == pending.note_sha256
        for artifact in store.history(workspace, "note.final", "note")
    )


def _enrich_locked(task: Task, username: str, short_id: str, run: RecipeRun) -> None:
    task_id, folder = task.id, run.folder
    workflow = (task.result or {}).get("workflow") or {}
    model = run.options.model
    language = workflow.get("language") or None
    workspace = workspace_for_task_folder(folder)
    context = current_write_context()

    def mark_completed(manifest: EnrichManifest, saved_version: int, note_file: str) -> None:
        task_manager.update_task_status(
            task_id,
            TaskStatus.COMPLETED,
            progress=100,
            current_step="completed",
            result={
                "message": "Note enriched with the recording",
                "task_folder": short_id,
                "note_file": note_file,
                "version": saved_version,
                "enrich": {
                    "chapters": [{"title": c.title, "status": c.status} for c in manifest.chapters],
                    "extra": manifest.extra.status if manifest.extra else None,
                    "recording_task_id": workflow.get("recording_task_id"),
                    "recording_files": manifest.recording_files,
                    "model": model,
                    "usage": manifest.usage.model_dump(),
                },
            },
        )
        _remove_pending(folder)

    def check_cancelled() -> None:
        if run.options.should_stop():
            raise asyncio.CancelledError

    def save_markdown(base_version: int, note_file: str, markdown: str) -> int:
        check_cancelled()
        try:
            saved = note_store.save_note(
                username,
                short_id,
                markdown,
                source="enrichment",
                expected_version=base_version,
                file_name=note_file,
                expected_file_name=note_file,
                before_replace=check_cancelled,
                language=language,
            )
        except (NoteVersionConflict, NoteFileChanged) as exc:
            raise NoteChangedDuringEnrichment(
                "The note was edited while it was being enriched; it was left as edited. Run enrichment again."
            ) from exc
        return saved.version

    def finish_pending(pending: PendingEnrichment, saved_version: int) -> None:
        manifest = pending.manifest.model_copy(update={"job_id": task_id})
        write_manifest(folder, manifest)
        mark_completed(manifest, saved_version, pending.note_file)

    def read_note() -> note_store.CurrentNote:
        current = note_store.read_current_note(username, short_id)
        if current is None:
            raise NoteMissing("note.md")
        return current

    pending = _load_pending(folder)
    inputs: EnrichInputs | None = None
    if pending is not None and pending.task_id != task_id:
        if workflow.get("force"):
            pending = None
        else:
            inputs = load_enrich_inputs(folder)
            if pending.manifest.transcript_sha256 != inputs.transcript_sha256:
                pending = None
    completed = _completed_manifest(folder, task_id)
    if completed is not None:
        saved_version = (
            pending.saved_version if pending else note_store.current_note_version(username, short_id)
        )
        mark_completed(completed, saved_version, completed.note_file)
        return
    if pending is not None:
        if _written_back(workspace, pending):
            finish_pending(pending, pending.saved_version)
            return
        current = read_note()
        if current.version == pending.base_version and current.file_name == pending.note_file:
            if pending.task_id != task_id:
                group_id = context.group_id if context else None
                pending = replace(
                    pending,
                    task_id=task_id,
                    group_id=group_id,
                    manifest=pending.manifest.model_copy(update={"job_id": task_id}),
                )
                _write_pending(
                    folder,
                    task_id,
                    group_id=group_id,
                    base_version=pending.base_version,
                    saved_version=pending.saved_version,
                    note_file=pending.note_file,
                    markdown=pending.markdown,
                    manifest=pending.manifest,
                )
            saved_version = save_markdown(pending.base_version, pending.note_file, pending.markdown)
            finish_pending(pending, saved_version)
            return
        if pending.task_id == task_id:
            raise NoteChangedDuringEnrichment(
                "The note was edited while it was being enriched; it was left as edited. Run enrichment again."
            )

    if inputs is None:
        inputs = load_enrich_inputs(folder)
    if not workflow.get("force") and already_enriched(folder, inputs.transcript_sha256):
        raise EnrichmentFailed(ALREADY_ENRICHED)

    run.options.on_progress("starting", 0, 1)
    started = datetime.now(timezone.utc)
    with note_store.note_lock(username, short_id):
        current = read_note()
        base_version, note_file, original = current.version, current.file_name, current.content
        record_original(run, note_file, original, now=started)
    saved_version = base_version + 1

    def save_note(markdown: str) -> None:
        nonlocal saved_version
        saved_version = save_markdown(base_version, note_file, markdown)

    def before_save(markdown: str, manifest: EnrichManifest) -> None:
        _write_pending(
            folder,
            task_id,
            group_id=context.group_id if context else None,
            base_version=base_version,
            saved_version=saved_version,
            note_file=note_file,
            markdown=markdown,
            manifest=manifest,
        )

    try:
        result = enrich_note(
            run,
            note_file,
            original=original,
            inputs=inputs,
            save_note=save_note,
            language=language,
            recording_files=recording_files(folder),
            now=started,
            checkpoint=False,
            before_save=before_save,
        )
    except Exception:
        _remove_pending(folder)
        raise
    mark_completed(result.manifest, saved_version, note_file)
