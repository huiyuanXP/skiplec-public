"""Stepwise note regeneration: run only the selected pipeline steps and reuse the rest.

Source steps (slides, transcript, screenshots) run as dispatched parse tasks through the
runtime execution facade, each in a hidden staging folder, and their artifacts replace the
note's copies only after the task completes without a stop request. Note steps (outline, chapters,
repair, or the single-mode note) run on this streaming path and share the chaptered
pipeline's outline and merge/finalize/run.json helpers. Kept steps run nothing and cost
nothing; ``note.md`` is written only after every selected step succeeds, and a failed or
stopped note step restores ``note_parts`` so the previous outline and chapters stay
consistent with the previous note. Paid outline, chapter and repair results stay in the
draft folder under ``{task_folder}/.regenerate/`` until a run succeeds, so retrying the
same steps reuses them without calling a model.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shutil
import tempfile
import threading
import time
import uuid
from collections.abc import Callable, Mapping
from contextlib import ExitStack
from dataclasses import dataclass
from functools import partial
from typing import Any

from app.document_parsing.description_carryover import carry_slide_descriptions
from app.document_parsing.execution import (
    dispatch_recording_task,
    dispatch_slides_task,
    stop_dispatched_task,
)
from app.document_parsing.sidenote_handler import record_recording_page_analysis, record_slide_page_analysis
from app.document_parsing.task_service import TERMINAL_STATUSES, Task, TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import RecordingSpec
from app.document_parsing.transcript_pipeline import (
    TRANSCRIPTION_META,
    TRANSCRIPTION_TXT,
    TRANSCRIPTION_VTT,
    _record_transcript,
)
from app.gateway.billing import balance_refusal
from app.kernel.artifact_legacy import (
    record_frame_files,
    record_frame_lists,
    record_slide_pages,
    retire_artifact_head,
)
from app.kernel.artifacts import (
    Artifact,
    best_effort_record,
    delete_artifact_workspaces,
    get_artifact_store,
    restore_artifact_head,
    stale_artifacts,
    supersede_artifact_head,
    workspace_for_task_folder,
)
from app.kernel.pending_outputs import discard_outputs, settle_outputs
from app.kernel.projection_locks import folder_projection_lock
from app.kernel.recipe_runner import RecipeRun, RunDeadlineExceeded, RunOptions
from app.kernel.recipe_runner import StepFailed as RecipeStepFailed
from app.note_generation.chaptered.merge import finalize_single_note
from app.note_generation.chaptered.models import Chapter, ChapterResult, Usage
from app.note_generation.chaptered.pipeline import (
    chapter_results,
    finish_chaptered_note,
    note_run,
    outline_event,
    stage_timings,
)
from app.note_generation.chaptered.recipe import (
    ChaptersFailed,
    NoteInputs,
    NoteObserver,
    RepairCheckpoint,
    RepairScope,
)
from app.note_generation.chaptered.source_index import (
    build_source_index,
    load_source_texts_with_aliases,
)
from app.note_generation.chaptered.writer import (
    GenerationCancelled,
    parts_dir,
    prune_chapter_parts,
)
from app.note_generation.generate_note import get_lecture_name
from app.note_generation.poml_note_generator import generate_markdown_note_stream
from app.note_generation.stepwise import draft
from app.note_generation.stepwise.plan import (
    NOTE_STEP_KINDS,
    STEP_SOURCE_KINDS,
    RegeneratePlan,
    RegenerateStep,
    RegenerationContext,
)
from app.note_generation.topic import load_topic
from app.notes import source_materials_state
from app.persistence.locking import retry_on_named_lock_timeout
from app.persistence.outage import is_database_outage, settle
from app.shared.logger import get_logger
from app.shared.path_helper import (
    StorageReadError,
    UniversalFileHandler,
)
from app.shared.pdf_manifest import PdfManifestDamaged, manifest_names, parse_pdf_manifest
from app.shared.task_folders import STEPWISE_STAGING_DIR
from app.transcription.chunks import clear_saved_chunks

logger = get_logger(__name__)

CONCURRENCY = 4
EFFORT = "medium"
_SOURCE_POLL_SECONDS = 1.0
_SOURCE_TIMEOUT_SECONDS = float(os.getenv("STEPWISE_SOURCE_TIMEOUT_SECONDS", "780"))
_RUN_TIMEOUT_SECONDS = float(os.getenv("STEPWISE_RUN_TIMEOUT_SECONDS", "840"))
_SOURCE_IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg")
_TRANSCRIPT_FILES = (TRANSCRIPTION_VTT, TRANSCRIPTION_TXT)


@dataclass(frozen=True)
class _RunBudget:
    """One deadline for all source and note steps in a regeneration run."""

    deadline: float
    seconds: float

    @classmethod
    def start(cls) -> _RunBudget:
        return cls(time.monotonic() + _RUN_TIMEOUT_SECONDS, _RUN_TIMEOUT_SECONDS)

    def expired(self) -> bool:
        return time.monotonic() >= self.deadline

    def message(self, label: str) -> str:
        return f"Regeneration exceeded the {self.seconds:g}s run budget while {label}"


class StepFailed(RuntimeError):
    """A selected step failed; ``step_id`` / ``step_title`` name it for the stream error."""

    def __init__(self, step_id: str, step_title: str, message: str):
        super().__init__(message)
        self.step_id = step_id
        self.step_title = step_title
        self.message = message


@dataclass
class StepwiseResult:
    """What a run produced: ``updated`` is True when the note markdown changed.

    The caller must commit after saving the note or roll back on failure or disconnect.
    A chaptered run holds the recipe lock until that decision so its snapshots remain valid.
    """

    updated: bool
    markdown: str | None
    tokens: int
    commit: Callable[[], None] | None = None
    rollback: Callable[[], None] | None = None


def _error_text(exc: BaseException) -> str:
    text = str(exc).strip()
    return (text or type(exc).__name__)[:2000]


def _usage_total_tokens(chunk: str) -> int:
    usage = json.loads(chunk.removeprefix("[USAGE]:"))
    if isinstance(usage, dict):
        if usage.get("total_tokens") is not None:
            total = int(usage["total_tokens"])
        else:
            total = int(usage.get("prompt_tokens") or 0) + int(usage.get("completion_tokens") or 0)
    else:
        total = int(usage)
    if total < 0:
        raise ValueError("stream usage token count cannot be negative")
    return total


def _chapter_paths(task_folder: str, chapter_id: int) -> tuple[str, str]:
    base = os.path.join(parts_dir(task_folder), f"ch_{chapter_id:02d}")
    return f"{base}.md", f"{base}.meta.json"


def _clear_directory(directory: str) -> None:
    for relative in list(UniversalFileHandler.list_tree(directory)):
        UniversalFileHandler.remove(os.path.join(directory, relative))


def _store_bytes(path: str, data: bytes) -> None:
    if not UniversalFileHandler.write_bytes(path, data, require_s3_sync=True):
        raise RuntimeError(f"Could not store {os.path.basename(path)}")


@dataclass(frozen=True)
class _FileSnapshot:
    """Saved bytes of small files under one directory so a failed step restores them."""

    directory: str
    files: dict[str, bytes | None]

    def restore(self, *, prune: bool = False) -> None:
        if prune:
            for relative in list(UniversalFileHandler.list_tree(self.directory)):
                if relative not in self.files:
                    UniversalFileHandler.remove(os.path.join(self.directory, relative))
        for relative, data in self.files.items():
            path = os.path.join(self.directory, relative)
            if data is None:
                UniversalFileHandler.remove(path)
            else:
                _store_bytes(path, data)


def _snapshot_files(directory: str, relative_paths: list[str]) -> _FileSnapshot:
    return _FileSnapshot(
        directory,
        {
            relative: UniversalFileHandler.read_bytes(os.path.join(directory, relative), strict=True)
            for relative in relative_paths
        },
    )


_NOTE_PART_HEAD_KINDS = ("note.source_index", "note.outline", "note.chapter", "note.repair")


@dataclass(frozen=True)
class _NoteHeadSnapshot:
    """Note-part artifact heads present before a run, per kind that could be listed."""

    heads: dict[tuple[str, str], Artifact]
    kinds: frozenset[str]


def _snapshot_note_heads(folder: str) -> _NoteHeadSnapshot:
    try:
        workspace = workspace_for_task_folder(folder)
        store = get_artifact_store()
    except Exception:
        logger.warning(
            "Could not open the artifact index to snapshot note heads for %s", folder, exc_info=True
        )
        return _NoteHeadSnapshot(heads={}, kinds=frozenset())
    heads: dict[tuple[str, str], Artifact] = {}
    listed: set[str] = set()
    for kind in _NOTE_PART_HEAD_KINDS:
        try:
            kind_heads = store.list_heads(workspace, kind=kind)
        except Exception:
            logger.warning("Could not snapshot %s heads for %s", kind, folder, exc_info=True)
            continue
        for head in kind_heads:
            heads[(kind, head.key)] = head
        listed.add(kind)
    return _NoteHeadSnapshot(heads=heads, kinds=frozenset(listed))


def _head_matches_snapshot(head: Artifact, previous: Artifact) -> bool:
    if head.id == previous.id:
        return True
    head_sha = (head.content_ref or {}).get("sha256")
    previous_sha = (previous.content_ref or {}).get("sha256")
    return (
        isinstance(head_sha, str)
        and head_sha == previous_sha
        and head.input_lineage == previous.input_lineage
    )


def _restore_note_heads(folder: str, snapshot: _NoteHeadSnapshot) -> None:
    if not snapshot.kinds:
        return
    try:
        workspace = workspace_for_task_folder(folder)
        store = get_artifact_store()
    except Exception as exc:
        if is_database_outage(exc):
            raise
        logger.warning(
            "Could not open the artifact index to restore note heads for %s", folder, exc_info=True
        )
        return
    for kind in _NOTE_PART_HEAD_KINDS:
        if kind not in snapshot.kinds:
            continue
        try:
            current = {head.key: head for head in store.list_heads(workspace, kind=kind)}
        except Exception as exc:
            if is_database_outage(exc):
                raise
            logger.warning("Could not read %s heads for %s during rollback", kind, folder, exc_info=True)
            continue
        before = {
            key: head for (head_kind, key), head in snapshot.heads.items() if head_kind == kind
        }
        for key, previous in before.items():
            head = current.get(key)
            if head is not None and _head_matches_snapshot(head, previous):
                continue
            try:
                restore_artifact_head(folder, previous)
            except Exception as exc:
                if is_database_outage(exc):
                    raise
                logger.warning("Could not restore %s/%s head for %s", kind, key, folder, exc_info=True)
        for key in current:
            if key in before:
                continue
            try:
                supersede_artifact_head(folder, kind, key)
            except Exception as exc:
                if is_database_outage(exc):
                    raise
                logger.warning("Could not retire %s/%s head for %s", kind, key, folder, exc_info=True)


def _backup_directory(directory: str) -> str | None:
    """Copy a media directory's stored files to a temporary folder so a failed step restores it."""
    if not UniversalFileHandler.has_any_files(directory):
        return None
    backup = tempfile.mkdtemp(prefix="skiplec-stepwise-")
    for relative in UniversalFileHandler.list_tree(directory):
        data = UniversalFileHandler.read_bytes(os.path.join(directory, relative), strict=True)
        if data is None:
            continue
        target = os.path.join(backup, relative)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "wb") as handle:
            handle.write(data)
    return backup


def _restore_directory(directory: str, backup: str | None) -> None:
    for relative in list(UniversalFileHandler.list_tree(directory)):
        UniversalFileHandler.remove(os.path.join(directory, relative))
    if backup is None:
        return
    for root, _dirs, files in os.walk(backup):
        for name in files:
            source = os.path.join(root, name)
            relative = os.path.relpath(source, backup)
            with open(source, "rb") as handle:
                _store_bytes(os.path.join(directory, relative), handle.read())


def _discard_backup(backup: str | None) -> None:
    if backup is not None:
        shutil.rmtree(backup, ignore_errors=True)


def _copy_tree(
    source_dir: str, target_dir: str, *, should_stop: Callable[[], bool]
) -> dict[str, str]:
    """Hash images during the copy because their heads are registered after the analysis."""
    images: dict[str, str] = {}
    for relative in UniversalFileHandler.list_tree(source_dir):
        if should_stop():
            raise GenerationCancelled("regeneration stream closed")
        data = UniversalFileHandler.read_bytes(os.path.join(source_dir, relative))
        if data is None:
            raise RuntimeError(f"Staged file is unreadable: {relative}")
        _store_bytes(os.path.join(target_dir, relative), data)
        if os.path.basename(relative) == relative and relative.lower().endswith(_SOURCE_IMAGE_EXTENSIONS):
            images[relative] = hashlib.sha256(data).hexdigest()
    return images


def _staging_path(task_folder: str, source_task_id: str) -> str:
    return os.path.join(task_folder, STEPWISE_STAGING_DIR, source_task_id)


def _staging_relative(short_id: str, source_task_id: str) -> str:
    return f"{short_id}/{STEPWISE_STAGING_DIR}/{source_task_id}"


def _cleanup_staging(staging_path: str) -> None:
    try:
        for relative in list(UniversalFileHandler.list_tree(staging_path)):
            UniversalFileHandler.remove(os.path.join(staging_path, relative))
    except Exception as exc:
        logger.warning("Could not remove source staging files under %s: %s", staging_path, exc)
    shutil.rmtree(staging_path, ignore_errors=True)


def _stage_slide_images(folder: str, staging_path: str) -> None:
    source_dir = os.path.join(folder, "slides_img")
    images = [
        path
        for path in UniversalFileHandler.list_files(source_dir, strict=True)
        if os.path.splitext(path)[1].lower() in _SOURCE_IMAGE_EXTENSIONS
    ]
    if not images:
        raise RuntimeError("This note has no slide images to describe again")
    for image_path in images:
        data = UniversalFileHandler.read_bytes(image_path)
        if data is None:
            raise RuntimeError(f"Could not read slide image {os.path.basename(image_path)}")
        target = os.path.join(staging_path, "slides_img", os.path.basename(image_path))
        if not UniversalFileHandler.write_bytes(target, data, require_s3_sync=True):
            raise RuntimeError(f"Could not stage slide image {os.path.basename(image_path)}")


def _copy_page_checkpoints(
    folder: str,
    staging_path: str,
    *,
    kind: str,
    name: str,
    slide_files: list[str] | None = None,
) -> None:
    """Seed stale analysis with published descriptions for the picture agent to verify."""
    stale = (kind, "all_pages") in stale_artifacts(folder, kind)
    if slide_files is not None:
        carry_slide_descriptions(folder, slide_files, staging_path=staging_path, stale=stale)
        return
    if not stale:
        return
    source_dir = os.path.join(folder, name)
    for image_path in UniversalFileHandler.list_files(source_dir, draft.IMAGE_PATTERNS[name], strict=True):
        checkpoint = f"{os.path.splitext(os.path.basename(image_path))[0]}.json"
        data = UniversalFileHandler.read_bytes(os.path.join(source_dir, checkpoint), strict=True)
        if data is None:
            continue
        target = os.path.join(staging_path, name, checkpoint)
        if not UniversalFileHandler.write_bytes(target, data, require_s3_sync=True):
            raise RuntimeError(f"Could not stage page checkpoint {checkpoint}")


def _mark_source_failed(source_task_id: str, message: str) -> None:
    def mark_failed() -> None:
        task = task_manager.get_task(source_task_id, strict=True)
        if task is not None and task.status not in TERMINAL_STATUSES:
            task_manager.update_task_status(source_task_id, TaskStatus.FAILED, error_message=message[:1000])

    settle(mark_failed, f"fail source task {source_task_id}")


def _cancel_source_task(source_task_id: str) -> None:
    """Stop a source task; during a database outage the cancellation lands once the database answers."""
    settle(partial(_stop_source_task, source_task_id), f"cancel source task {source_task_id}")


def _stop_source_task(source_task_id: str) -> None:
    task = task_manager.get_task(source_task_id, strict=True)
    if task is None or task.status in TERMINAL_STATUSES:
        return
    try:
        stop_dispatched_task(task)
    except Exception as exc:
        logger.warning("Could not stop source task %s: %s", source_task_id, exc)
    task_manager.update_task_status(source_task_id, TaskStatus.CANCELLED)


def _wait_source_task(
    source_task_id: str,
    *,
    label: str,
    progress: Any,
    should_stop: Callable[[], bool],
    budget: _RunBudget | None = None,
) -> Task:
    source_deadline = time.monotonic() + _SOURCE_TIMEOUT_SECONDS
    deadline = source_deadline if budget is None else min(source_deadline, budget.deadline)
    budget_capped = budget is not None and budget.deadline <= source_deadline
    while True:
        if should_stop():
            _cancel_source_task(source_task_id)
            raise GenerationCancelled("regeneration stream closed")
        try:
            task = task_manager.get_task(source_task_id, strict=True)
        except Exception as exc:
            if not is_database_outage(exc):
                raise
            logger.warning(
                "Could not poll %s task %s during a database outage: %s",
                label,
                source_task_id,
                exc,
            )
        else:
            if task is None:
                raise RuntimeError(f"{label} task disappeared")
            progress(task.progress or 0)
            if task.status == TaskStatus.COMPLETED:
                return task
            if task.status in TERMINAL_STATUSES:
                if task.status == TaskStatus.CANCELLED:
                    raise RuntimeError(f"{label} task was cancelled")
                raise RuntimeError(task.error_message or f"{label} task ended as {task.status.value}")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            _cancel_source_task(source_task_id)
            if budget_capped and budget is not None:
                raise RuntimeError(budget.message(f"waiting for {label}"))
            raise RuntimeError(f"{label} timed out")
        time.sleep(min(_SOURCE_POLL_SECONDS, remaining))


@dataclass(frozen=True)
class _PageOutput:
    pages: dict[str, Any]
    images: dict[str, str]

    def slide_pages(self) -> dict[str, str]:
        return {os.path.splitext(name)[0]: sha for name, sha in self.images.items() if name.startswith("page_")}

    def selected_frames(self) -> dict[str, str]:
        return {name: sha for name, sha in self.images.items() if os.path.splitext(name)[0] in self.pages}


def _commit_dir(
    folder: str,
    staging_path: str,
    should_stop: Callable[[], bool],
    *,
    name: str,
    empty_message: str,
    missing_pages_message: str,
    after_swap: Callable[[_PageOutput], object],
) -> _PageOutput:
    staged_dir = os.path.join(staging_path, name)
    if not UniversalFileHandler.has_any_files(staged_dir):
        raise RuntimeError(empty_message)
    target_dir = os.path.join(folder, name)
    backup = _backup_directory(target_dir)
    try:
        if should_stop():
            raise GenerationCancelled("regeneration stream closed")
        _clear_directory(target_dir)
        images = _copy_tree(staged_dir, target_dir, should_stop=should_stop)
        if should_stop():
            raise GenerationCancelled("regeneration stream closed")
        path = os.path.join(target_dir, "all_pages.json")
        raw = UniversalFileHandler.read_file(path, strict=True)
        if raw is None:
            raise StorageReadError(missing_pages_message)
        try:
            pages = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise StorageReadError(f"Could not parse {name}/all_pages.json") from exc
        if not isinstance(pages, dict):
            raise StorageReadError(f"Expected an object in {name}/all_pages.json")
        output = _PageOutput(pages, images)
        after_swap(output)
    except BaseException:
        try:
            _restore_directory(target_dir, backup)
        except BaseException:
            logger.exception("Could not restore %s from backup %s", target_dir, backup)
            raise
        _discard_backup(backup)
        raise
    _discard_backup(backup)
    return output


def _head_keys(folder: str, kind: str) -> set[str]:
    workspace = workspace_for_task_folder(folder)
    heads = best_effort_record(
        f"{kind}.list", lambda: get_artifact_store().list_heads(workspace, kind=kind), task_folder=folder
    )
    return {head.key for head in heads or []}


def _snapshot_manifest(folder: str, sources: list[tuple[str, str]]) -> _FileSnapshot:
    """Manifest sync removes derived PDF copies before the analysis can be registered."""
    snapshot = _snapshot_files(folder, ["pdf_manifest.json"])
    raw = snapshot.files["pdf_manifest.json"]
    try:
        _, copies, _ = manifest_names(parse_pdf_manifest(raw))
    except PdfManifestDamaged:
        return snapshot
    if copies:
        current = {name.lower() for name, _ in sources}
        removed = [name for name in copies - current if source_materials_state._PDF_HASH_COPY.fullmatch(name)]
        snapshot.files.update(_snapshot_files(folder, removed).files)
    return snapshot


def _register_slides_commit(folder: str, group_id: str, output: _PageOutput) -> None:
    old_page_keys = _head_keys(folder, "slides.pages")
    best_effort_record(
        "slides.pages",
        lambda: record_slide_pages(folder, group_id=group_id, stepwise_regeneration=True),
        task_folder=folder,
    )
    for key in sorted(old_page_keys - output.slide_pages().keys()):
        best_effort_record(
            "slides.pages.retire",
            partial(
                retire_artifact_head,
                folder,
                "slides.pages",
                key,
                producer="recipe:slides",
                group_id=group_id,
                stepwise_regeneration=True,
            ),
            task_folder=folder,
        )


def _register_frames_commit(
    folder: str, similarity_threshold: int | None, group_id: str, output: _PageOutput
) -> None:
    old_frame_keys = _head_keys(folder, "recording.frame")
    all_names = sorted(output.images)
    frame_paths = [os.path.join(folder, "frames", name) for name in all_names]
    selected_names = sorted(output.selected_frames())
    params_hash = f"similarity_threshold:{similarity_threshold}" if similarity_threshold is not None else None
    best_effort_record(
        "recording.frames",
        lambda: record_frame_lists(
            folder,
            all_names,
            selected_names,
            producer="recipe:recording",
            params_hash=params_hash,
            group_id=group_id,
            stepwise_regeneration=True,
        ),
        task_folder=folder,
    )
    best_effort_record(
        "recording.frame",
        lambda: record_frame_files(
            folder,
            frame_paths,
            selected_names=selected_names,
            producer="recipe:recording",
            group_id=group_id,
            stepwise_regeneration=True,
        ),
        task_folder=folder,
    )
    for key in sorted(old_frame_keys - set(selected_names)):
        best_effort_record(
            "recording.frame.retire",
            partial(
                retire_artifact_head,
                folder,
                "recording.frame",
                key,
                producer="recipe:recording",
                group_id=group_id,
                stepwise_regeneration=True,
            ),
            task_folder=folder,
        )


def _commit_transcript(
    folder: str, staging_path: str, should_stop: Callable[[], bool], group_id: str
) -> None:
    staged = [
        name for name in _TRANSCRIPT_FILES if UniversalFileHandler.exists(os.path.join(staging_path, name))
    ]
    if not staged:
        raise RuntimeError("Transcription produced no transcript file")
    target_names = [*_TRANSCRIPT_FILES, TRANSCRIPTION_META]
    staged_names = list(staged)
    if UniversalFileHandler.exists(os.path.join(staging_path, TRANSCRIPTION_META)):
        staged_names.append(TRANSCRIPTION_META)
    target_paths = [os.path.join(folder, name) for name in staged]
    snapshot = _snapshot_files(folder, target_names)
    try:
        if should_stop():
            raise GenerationCancelled("regeneration stream closed")
        for name in target_names:
            UniversalFileHandler.remove(os.path.join(folder, name))
        for name in staged_names:
            data = UniversalFileHandler.read_bytes(os.path.join(staging_path, name))
            if data is None:
                raise RuntimeError(f"Staged transcript file is unreadable: {name}")
            _store_bytes(os.path.join(folder, name), data)
        if should_stop():
            raise GenerationCancelled("regeneration stream closed")
        for path in target_paths:
            if not UniversalFileHandler.ensure_file(path):
                raise RuntimeError("Transcription produced no transcript file")
        _record_transcript(folder, target_paths[0])
    except BaseException:
        snapshot.restore()
        raise
    clear_saved_chunks(folder)


@dataclass(frozen=True)
class _SourceJob:
    """One dispatched source step's task metadata, staging preparation, dispatch and commit."""

    label: str
    task_type: TaskType
    model: str
    original_filename: str
    provider: str
    inputs: dict[str, Any]
    workflow_fields: dict[str, Any]
    prepare: Callable[[str], None] | None
    dispatch: Callable[[str, str], None]
    commit: Callable[[str, str, Callable[[], bool], str], None]
    image_dir: str | None = None


def _slides_source(ctx: RegenerationContext, *, provider: str, username: str) -> _SourceJob:
    slides = ctx.slides
    if not slides.model:
        raise RuntimeError("No slide parsing model is configured")
    original_filenames = list(slides.original_filenames)
    proc_provider = slides.provider or provider
    file_keys = list(slides.file_keys)
    inputs: dict[str, Any] = {"keys": file_keys}
    prepare: Callable[[str], None] | None = None
    if not file_keys:
        inputs["images_only"] = True

        def stage_slides(staging_path: str) -> None:
            _stage_slide_images(ctx.task_folder, staging_path)

        prepare = stage_slides
    else:

        def stage_slide_checkpoints(staging_path: str) -> None:
            _copy_page_checkpoints(
                ctx.task_folder,
                staging_path,
                kind="slides.page_analysis",
                name="slides_img",
                slide_files=slides.files,
            )

        prepare = stage_slide_checkpoints
    model = slides.model
    spec = slides.spec
    manifest_sources: list[tuple[str, str]] = []
    for index, path in enumerate(slides.files):
        if not path.lower().endswith(".pdf"):
            continue
        original = original_filenames[index] if index < len(original_filenames) else os.path.basename(path)
        manifest_sources.append((os.path.basename(path), original))
    if not manifest_sources:
        for index, key in enumerate(file_keys):
            name = key.rsplit("/", 1)[-1]
            if not name.lower().endswith(".pdf"):
                continue
            original = original_filenames[index] if index < len(original_filenames) else name
            manifest_sources.append((name, original))

    def dispatch(task_id: str, staging_rel: str) -> None:
        dispatch_slides_task(
            task_id=task_id,
            file_keys=file_keys,
            model=model,
            original_filenames=original_filenames,
            username=username,
            task_folder=staging_rel,
            provider=proc_provider,
            spec=spec,
        )

    def commit(folder: str, staging_path: str, should_stop: Callable[[], bool], group_id: str) -> None:
        def register_analysis(output: _PageOutput) -> None:
            snapshot = _snapshot_manifest(folder, manifest_sources) if file_keys else None
            if file_keys:
                source_materials_state.sync_pdf_manifest(folder, manifest_sources)
            try:
                record_slide_page_analysis(folder, output.pages, group_id=group_id, images=output.slide_pages())
            except BaseException:
                if snapshot is not None:
                    snapshot.restore()
                raise

        with retry_on_named_lock_timeout(lambda: folder_projection_lock("slides.page_analysis", folder)):
            output = _commit_dir(
                folder,
                staging_path,
                should_stop,
                name="slides_img",
                empty_message="Slide parsing produced no slide images",
                missing_pages_message="Slide parsing produced no all_pages.json",
                after_swap=register_analysis,
            )
            _register_slides_commit(folder, group_id, output)

    return _SourceJob(
        label="Slide parsing",
        task_type=TaskType.SLIDES,
        model=model,
        original_filename=", ".join(original_filenames) or "Slide images",
        provider=proc_provider,
        inputs=inputs,
        workflow_fields={"slides": spec.to_dict()},
        prepare=prepare,
        dispatch=dispatch,
        commit=commit,
        image_dir="slides_img",
    )


def _transcript_source(ctx: RegenerationContext, *, provider: str, username: str) -> _SourceJob:
    recording = ctx.recording
    media_key = recording.media_key or ""
    if not media_key:
        raise RuntimeError("This note has no recording media to transcribe")
    model = recording.model or ""
    original = os.path.basename(media_key) or "recording"
    proc_provider = recording.provider or provider
    spec = RecordingSpec(
        sources=("transcript",),
        screenshot=recording.spec.screenshot,
        transcription=recording.spec.transcription,
    )

    def dispatch(task_id: str, staging_rel: str) -> None:
        dispatch_recording_task(
            task_id=task_id,
            file_key=media_key,
            model=model,
            original_filename=original,
            subtitle_key=recording.subtitle_key,
            username=username,
            task_folder=staging_rel,
            provider=proc_provider,
            spec=spec,
        )

    return _SourceJob(
        label="Transcription",
        task_type=TaskType.RECORDING,
        model=model,
        original_filename=original,
        provider=proc_provider,
        inputs={
            "file_key": recording.media_key,
            "subtitle_key": recording.subtitle_key,
            "selected_sources": ["transcript"],
        },
        workflow_fields={"recording": spec.to_dict()},
        prepare=None,
        dispatch=dispatch,
        commit=_commit_transcript,
    )


def _screenshots_source(ctx: RegenerationContext, *, provider: str, username: str) -> _SourceJob:
    recording = ctx.recording
    if not recording.spec.screenshot_enabled:
        raise RuntimeError("This note's recording was parsed without screenshots")
    if not recording.model:
        raise RuntimeError("No recording parsing model is configured")
    media_key = recording.media_key or ""
    if not media_key:
        raise RuntimeError("This note has no recording video to sample frames from")
    model = recording.model
    original = os.path.basename(media_key) or "recording"
    proc_provider = recording.provider or provider
    spec = RecordingSpec(sources=("screenshot",), screenshot=recording.spec.screenshot)

    def dispatch(task_id: str, staging_rel: str) -> None:
        dispatch_recording_task(
            task_id=task_id,
            file_key=media_key,
            model=model,
            original_filename=original,
            subtitle_key=None,
            username=username,
            task_folder=staging_rel,
            provider=proc_provider,
            spec=spec,
        )

    def stage_frame_checkpoints(staging_path: str) -> None:
        _copy_page_checkpoints(
            ctx.task_folder,
            staging_path,
            kind="recording.page_analysis",
            name="frames",
        )

    def commit_frames(folder: str, staging_path: str, should_stop: Callable[[], bool], group_id: str) -> None:
        with retry_on_named_lock_timeout(lambda: folder_projection_lock("recording.page_analysis", folder)):
            output = _commit_dir(
                folder,
                staging_path,
                should_stop,
                name="frames",
                empty_message="Screenshot extraction produced no frames",
                missing_pages_message="Screenshot descriptions produced no all_pages.json",
                after_swap=lambda output: record_recording_page_analysis(
                    folder, output.pages, group_id=group_id, images=output.selected_frames()
                ),
            )
            _register_frames_commit(folder, spec.screenshot.similarity_threshold, group_id, output)

    return _SourceJob(
        label="Screenshot extraction",
        task_type=TaskType.RECORDING,
        model=model,
        original_filename=original,
        provider=proc_provider,
        inputs={
            "file_key": recording.media_key,
            "subtitle_key": None,
            "selected_sources": ["screenshot"],
        },
        workflow_fields={"recording": spec.to_dict()},
        prepare=stage_frame_checkpoints,
        dispatch=dispatch,
        commit=commit_frames,
        image_dir="frames",
    )


_SOURCE_JOBS: dict[str, Callable[..., _SourceJob]] = {
    "slides": _slides_source,
    "transcript": _transcript_source,
    "screenshots": _screenshots_source,
}


def _run_dispatched_source(
    ctx: RegenerationContext,
    kind: str,
    *,
    short_id: str,
    provider: str,
    username: str,
    clerk_user_id: str | None,
    progress: Any,
    should_stop: Callable[[], bool],
    resume: bool,
    budget: _RunBudget | None = None,
    on_committed: Callable[[], None] | None = None,
) -> int:
    """Create and dispatch one parse task on the runtime facade, then commit its staged output."""
    folder = ctx.task_folder
    job = _SOURCE_JOBS[kind](ctx, provider=provider, username=username)
    source_task_id = str(uuid.uuid4())
    staging_rel = _staging_relative(short_id, source_task_id)
    staging_path = _staging_path(folder, source_task_id)
    workflow = {
        "task_folder": staging_rel,
        "provider": job.provider,
        "stepwise_source": kind,
        **job.workflow_fields,
    }
    try:
        task_manager.create_task(
            task_type=job.task_type,
            model=job.model,
            original_filename=job.original_filename,
            clerk_user_id=clerk_user_id or "",
            short_id=short_id,
            task_id=source_task_id,
            result={"workflow": workflow, "inputs": job.inputs},
        )
        if not resume and job.image_dir is not None:
            draft.clear(folder, job.image_dir, strict=True)
        if job.prepare is not None:
            job.prepare(staging_path)
        job.dispatch(source_task_id, staging_rel)
        completed = _wait_source_task(
            source_task_id,
            label=job.label,
            progress=progress,
            should_stop=should_stop,
            budget=budget,
        )
        if should_stop():
            raise GenerationCancelled("regeneration stream closed")
        if budget is not None and budget.expired():
            raise RuntimeError(budget.message(f"committing {job.label}"))
        tokens = 0
        if isinstance(completed.result, dict):
            raw_tokens = completed.result.get("total_tokens")
            if isinstance(raw_tokens, int):
                tokens = raw_tokens
        job.commit(folder, staging_path, should_stop, source_task_id)
        if on_committed is not None:
            on_committed()
        if job.image_dir is not None:
            draft.clear(folder, job.image_dir)
        progress(100)
        return tokens
    except BaseException as exc:
        if isinstance(exc, GenerationCancelled):
            _cancel_source_task(source_task_id)
        else:
            _mark_source_failed(source_task_id, _error_text(exc))
        raise
    finally:
        _cleanup_staging(staging_path)
        try:
            delete_artifact_workspaces([workspace_for_task_folder(staging_path)])
        except Exception as exc:
            logger.warning("Could not remove source staging artifacts under %s: %s", staging_path, exc)


def _kept_chapter_result(
    task_folder: str, chapter: Chapter, markdown: str, model: str
) -> ChapterResult:
    raw = UniversalFileHandler.read_current_file(_chapter_paths(task_folder, chapter.id)[1])
    if raw:
        try:
            meta = ChapterResult.model_validate_json(raw)
            return meta.model_copy(update={"usage": Usage()})
        except ValueError:
            pass
    return ChapterResult(
        chapter_id=chapter.id,
        status="done",
        chars=len(markdown),
        model=model,
        input_sha256="kept",
    )


class _StepwiseObserver(NoteObserver):
    """Emit the stepwise stream events from the recipe's observer hooks."""

    def __init__(
        self,
        *,
        task_folder: str,
        emit: Any,
        progress_for: Any,
        repair_title: str,
        repair_regenerated: bool,
    ):
        self.task_folder = task_folder
        self.emit = emit
        self.progress_for = progress_for
        self.repair_title = repair_title
        self.repair_regenerated = repair_regenerated

    def step_start(self, step_id: str, kind: str, title: str) -> None:
        self.emit({"type": "step_start", "step_id": step_id, "kind": kind, "title": title})

    def step_progress(self, step_id: str, progress: int) -> None:
        self.progress_for(step_id)(progress)

    def step_done(
        self,
        step_id: str,
        status: str,
        *,
        tokens: int | None = None,
        detail: str | None = None,
    ) -> None:
        event: dict[str, Any] = {"type": "step_done", "step_id": step_id, "status": status}
        if tokens is not None:
            event["tokens"] = tokens
        if detail is not None:
            event["detail"] = detail
        self.emit(event)

    def chapter_text(self, chapter: Chapter, text: str) -> None:
        self.emit(
            {
                "type": "chapter_text",
                "step_id": f"chapter:{chapter.id}",
                "chapter_id": chapter.id,
                "text": text,
                "chars": len(text),
            }
        )

    def chapter_done(self, chapter: Chapter, markdown: str, result: ChapterResult, reused: bool) -> None:
        self.emit(
            {
                "type": "chapter_done",
                "step_id": f"chapter:{chapter.id}",
                "chapter_id": chapter.id,
                "status": result.status,
                "chars": result.chars,
                "rewrite_rounds": result.rewrite_rounds,
            }
        )
        if result.status != "done":
            return
        draft.record_chapter(self.task_folder, chapter.id)
        self.step_done(
            f"chapter:{chapter.id}",
            "done",
            tokens=0 if reused else result.usage.total_tokens,
            detail="Reused the finished chapter from the previous run" if reused else None,
        )

    def stage(self, name: str) -> None:
        if name == "merge":
            if not self.repair_regenerated:
                self.step_done("repair", "kept")
            self.emit({"type": "stage", "stage": "merge"})
            return
        self.emit({"type": "stage", "stage": "repair"})
        self.step_start("repair", "repair", self.repair_title)
        self.step_progress("repair", 10)


def _run_chaptered(
    ctx: RegenerationContext,
    actions: dict[str, str],
    *,
    model: str,
    language: str,
    provider: str,
    clerk_user_id: str | None,
    task_id: str,
    emit: Any,
    progress_for: Any,
    should_stop: Callable[[], bool],
    source_changed: bool = False,
    budget: _RunBudget | None = None,
) -> StepwiseResult:
    folder = ctx.task_folder
    if ctx.outline is None:
        raise RuntimeError("This note has no outline to regenerate chapter by chapter")
    if should_stop():
        raise GenerationCancelled("regeneration stream closed")

    options = RunOptions(
        model=model,
        effort=EFFORT,
        endpoint=provider or None,
        clerk_user_id=clerk_user_id or "",
        task_id=task_id,
        concurrency=CONCURRENCY,
        retry_wait=2.0,
        should_stop=should_stop,
        deadline=budget.deadline if budget is not None else None,
    )
    parts_directory = parts_dir(folder)
    with ExitStack() as stack:
        run = stack.enter_context(note_run(folder, options))
        parts_snapshot = _snapshot_files(
            parts_directory, list(UniversalFileHandler.list_tree(parts_directory))
        )
        head_snapshot = _snapshot_note_heads(folder)

        def restore() -> None:
            # The Runner joins chapter workers before raising, so no worker registers artifacts afterwards.
            try:
                try:
                    discard_outputs(folder, *_NOTE_PART_HEAD_KINDS)
                finally:
                    parts_snapshot.restore(prune=True)
            finally:
                settle(
                    partial(_restore_note_heads, folder, head_snapshot),
                    f"restore note heads for {folder}",
                )

        try:
            result = _run_chaptered_steps(
                run,
                ctx,
                actions,
                model=model,
                language=language,
                clerk_user_id=clerk_user_id,
                emit=emit,
                progress_for=progress_for,
                source_changed=source_changed,
                budget=budget,
            )
        except BaseException:
            try:
                restore()
            except Exception:
                # The step's own failure is what the user can act on.
                logger.error("Could not restore chapter files under %s", parts_directory, exc_info=True)
            raise

        # The stream owns the final save and can settle the result on another thread.
        pending = stack.pop_all()

    settled = False

    def commit() -> None:
        nonlocal settled
        if settled:
            return
        settled = True
        pending.close()

    def rollback() -> None:
        nonlocal settled
        if settled:
            return
        settled = True
        try:
            restore()
        finally:
            # A waiting request can reuse only a successfully published run.
            error = GenerationCancelled("Stepwise note was not committed")
            pending.__exit__(type(error), error, None)

    result.commit = commit
    result.rollback = rollback
    return result


def _run_chaptered_steps(
    run: RecipeRun,
    ctx: RegenerationContext,
    actions: dict[str, str],
    *,
    model: str,
    language: str,
    clerk_user_id: str | None,
    emit: Any,
    progress_for: Any,
    source_changed: bool = False,
    budget: _RunBudget | None = None,
) -> StepwiseResult:
    folder = ctx.task_folder
    outline = ctx.outline
    assert outline is not None

    steps = {step.id: step for step in ctx.catalog.steps}
    outline_step = steps["outline"]
    repair_step = steps["repair"]
    outline_regenerated = actions.get("outline") == "regenerate"
    repair_regenerated = actions.get("repair") == "regenerate"
    draft_directory = draft.draft_dir(folder)
    observer = _StepwiseObserver(
        task_folder=folder,
        emit=emit,
        progress_for=progress_for,
        repair_title=repair_step.title,
        repair_regenerated=repair_regenerated,
    )
    chapter_titles: dict[int, str] = {}
    kept: dict[int, tuple[str, ChapterResult]] = {}
    selected: list[Chapter] = []
    index = None
    if source_changed:
        try:
            index = build_source_index(folder)
            UniversalFileHandler.write_file(
                os.path.join(parts_dir(folder), "source_index.json"),
                index.model_dump_json(indent=2),
            )
        except Exception:
            index = None
            logger.warning("Could not refresh source_index.json after source regeneration", exc_info=True)

    def load_sources(
        *, want_texts: bool, target: tuple[str, str]
    ) -> tuple[Any, dict[str, str], Mapping[str, str]]:
        nonlocal index
        try:
            texts: dict[str, str] = {}
            aliases: Mapping[str, str] = {}
            if want_texts:
                texts, aliases = load_source_texts_with_aliases(folder)
            if index is None:
                index = build_source_index(folder)
            return index, texts, aliases
        except Exception as exc:
            raise StepFailed(target[0], target[1], _error_text(exc)) from exc

    repair_scope = (
        RepairScope(checkpoint=RepairCheckpoint(os.path.join(draft_directory, "repair")))
        if repair_regenerated
        else None
    )

    def build_inputs(
        index_value: Any, texts: dict[str, str], aliases: Mapping[str, str]
    ) -> NoteInputs:
        return NoteInputs(
            index=index_value,
            texts=texts,
            aliases=aliases,
            language=language,
            lecture_name=get_lecture_name(folder),
            topic=load_topic(folder),
            draft_dir=draft_directory,
            strict=True,
            kept=kept,
            repair=repair_scope,
            observer=observer,
            merge_report={},
        )

    def failure_chapter(key: str, label: str = "") -> tuple[int, str]:
        try:
            chapter_id = int(key.removeprefix("ch_"))
        except ValueError:
            return 0, label or "Chapters"
        return chapter_id, chapter_titles.get(chapter_id) or label or f"Chapter {chapter_id}"

    def map_failure(exc: BaseException, *, default_step: tuple[str, str]) -> StepFailed:
        deadline = isinstance(exc, RunDeadlineExceeded)
        failed_at = run.failed_at
        repair_budget = f"starting {repair_step.title}" if repair_regenerated else ""
        # step name -> (step id, title, budget text while an item runs, budget text after the step)
        step_targets = {
            "chapters": ("chapters", "Chapters", "", "finishing the chapters"),
            "outline": (
                "outline",
                outline_step.title,
                f"running {outline_step.title}",
                f"finishing {outline_step.title}",
            ),
            "repair": (
                repair_step.id,
                repair_step.title,
                f"running {repair_step.title}",
                f"finishing {repair_step.title}",
            ),
            "merge": (*default_step, repair_budget, repair_budget),
        }
        if failed_at is not None:
            step_name, key = failed_at
            if step_name == "chapters" and key:
                chapter_id, title = failure_chapter(key)
                step_id, budget_text = f"chapter:{chapter_id}", f"waiting for {title}"
            else:
                entry = step_targets.get(step_name, (*default_step, "", ""))
                step_id, title = entry[0], entry[1]
                budget_text = entry[2] if key else entry[3]
                if deadline and budget is not None and step_name == "outline" and not key and not outline_regenerated:
                    if selected:
                        first_chapter = selected[0]
                        first_title = chapter_titles.get(first_chapter.id, f"Chapter {first_chapter.id}")
                        return StepFailed(
                            f"chapter:{first_chapter.id}",
                            first_title,
                            budget.message(f"waiting for {first_title}"),
                        )
                    return StepFailed(
                        repair_step.id, repair_step.title, budget.message(f"starting {repair_step.title}")
                    )
            if deadline and budget is not None and budget_text:
                return StepFailed(step_id, title, budget.message(budget_text))
            return StepFailed(step_id, title, _error_text(exc))
        if isinstance(exc, RecipeStepFailed):
            name = "outline" if default_step[0] == "outline" else "repair"
            for outcome in run.outcomes.get(name) or []:
                if outcome.status != "failed":
                    continue
                if isinstance(outcome.cause, BaseException):
                    message = _error_text(outcome.cause)
                else:
                    message = _error_text(RuntimeError(outcome.error or "Outline generation failed"))
                return StepFailed(default_step[0], default_step[1], message)
            return StepFailed(default_step[0], default_step[1], _error_text(exc))
        if deadline and budget is not None:
            last = next(reversed(run.timings), None)
            if last in ("chapters", "outline", "repair"):
                step_id, title, _running, finishing = step_targets[last]
                return StepFailed(step_id, title, budget.message(finishing))
            return StepFailed(default_step[0], default_step[1], budget.message(f"running {default_step[1]}"))
        return StepFailed(default_step[0], default_step[1], _error_text(exc))

    def chapters_failure(exc: ChaptersFailed) -> StepFailed:
        failures: list[tuple[int, str, str, str]] = []
        for failure in exc.failures:
            chapter_id, title = failure_chapter(failure.key, failure.label)
            message = (failure.error or "").strip()[:2000] or "chapter generation failed"
            failures.append((chapter_id, f"chapter:{chapter_id}", title, message))
        if not failures:
            return StepFailed("chapters", "Chapters", _error_text(exc))
        failures.sort(key=lambda item: item[0])
        _chapter_id, step_id, title, message = failures[0]
        if refusal := balance_refusal(clerk_user_id):
            message = refusal.message
        return StepFailed(step_id, title, message)

    def execute_mapped(fn: Any, *, default_step: tuple[str, str]) -> Any:
        try:
            return fn()
        except (GenerationCancelled, asyncio.CancelledError):
            raise
        except ChaptersFailed as exc:
            raise chapters_failure(exc) from exc
        except Exception as exc:
            raise map_failure(exc, default_step=default_step) from exc

    if outline_regenerated:
        observer.step_start("outline", "outline", outline_step.title)
        observer.step_progress("outline", 10)
        index_value, texts, aliases = load_sources(
            want_texts=True, target=("outline", outline_step.title)
        )
        inputs = build_inputs(index_value, texts, aliases)
        outline = execute_mapped(
            lambda: run.execute(inputs, until="outline"),
            default_step=("outline", outline_step.title),
        )
        outline_outcome = run.outcomes["outline"][0]
        prune_chapter_parts(folder, keep=len(outline.chapters))
        observer.step_progress("outline", 100)
        observer.step_done("outline", "done", tokens=outline_outcome.usage.total_tokens)
    else:
        observer.step_done("outline", "kept")
    emit(outline_event(outline))

    if outline_regenerated:
        old_chapter_ids = {
            step.chapter_id
            for step in ctx.catalog.steps
            if step.kind == "chapter" and step.chapter_id is not None
        }
        new_chapter_ids = {chapter.id for chapter in outline.chapters}
        for chapter_id in sorted(old_chapter_ids - new_chapter_ids):
            emit(
                {
                    "type": "step_done",
                    "step_id": f"chapter:{chapter_id}",
                    "status": "skipped",
                    "detail": "Removed by the new outline",
                }
            )

    for chapter in outline.chapters:
        step_id = f"chapter:{chapter.id}"
        step = steps.get(step_id)
        title = step.title if step is not None else f"Chapter {chapter.id}: {chapter.title}"
        chapter_titles[chapter.id] = title
        action = "regenerate" if outline_regenerated else (actions.get(step_id) or "keep")
        if action == "regenerate":
            observer.step_start(step_id, "chapter", title)
            selected.append(chapter)
            continue
        md_path, _meta_path = _chapter_paths(folder, chapter.id)
        markdown = UniversalFileHandler.read_current_file(md_path)
        if not markdown:
            raise StepFailed(step_id, title, "The saved chapter checkpoint is missing; regenerate this chapter.")
        kept[chapter.id] = (markdown, _kept_chapter_result(folder, chapter, markdown, model))
        observer.step_done(step_id, "kept")

    if not outline_regenerated and not selected and not repair_regenerated:
        observer.step_done("repair", "kept")
        return StepwiseResult(updated=False, markdown=None, tokens=0)

    if not outline_regenerated:
        target_step = (
            (f"chapter:{selected[0].id}", chapter_titles[selected[0].id])
            if selected
            else (repair_step.id, repair_step.title)
        )
        index_value, texts, aliases = load_sources(want_texts=bool(selected), target=target_step)
        inputs = build_inputs(index_value, texts, aliases)

    if selected:
        first_chapter = selected[0]
        try:
            run.agent_env()
        except Exception as exc:
            raise StepFailed(
                f"chapter:{first_chapter.id}",
                chapter_titles[first_chapter.id],
                _error_text(exc),
            ) from exc

    default_step = (
        (f"chapter:{selected[0].id}", chapter_titles[selected[0].id])
        if selected
        else (repair_step.id, repair_step.title)
    )
    repaired = execute_mapped(
        lambda: run.execute(inputs, given={"outline": outline}),
        default_step=default_step,
    )
    if repair_regenerated:
        repair_outcome = run.outcomes["repair"][0]
        observer.step_progress("repair", 100)
        observer.step_done("repair", "done", tokens=repair_outcome.usage.total_tokens)

    outcomes = run.outcomes.get("chapters") or []
    results = [
        result.model_copy(update={"usage": Usage()}) if outcome.reused else result
        for result, outcome in zip(
            chapter_results(outline, aliases, run, model), outcomes, strict=True
        )
    ]
    reused_chapters = [
        chapter.id
        for chapter, outcome in zip(outline.chapters, outcomes, strict=True)
        if outcome.reused and chapter.id not in kept
    ]
    wanted_stages = []
    if outline_regenerated:
        wanted_stages.append("outline")
    if selected:
        wanted_stages.append("chapters")
    wanted_stages.append("merge")
    if repair_regenerated:
        wanted_stages.append("repair")
    manifest = finish_chaptered_note(
        folder,
        outline,
        results=results,
        usage=run.usage,
        render=repaired.stats,
        stages=stage_timings(run, wanted_stages),
        merge_report=inputs.merge_report,
        model=model,
        effort=EFFORT,
        language=language,
        concurrency=CONCURRENCY,
        reused_chapters=reused_chapters,
    )
    return StepwiseResult(updated=True, markdown=repaired.markdown, tokens=manifest.usage.total_tokens)


def _run_single_note(
    ctx: RegenerationContext,
    actions: dict[str, str],
    *,
    model: str,
    language: str,
    provider: str,
    clerk_user_id: str | None,
    task_id: str,
    emit: Any,
    progress_for: Any,
    run_step: Any,
    budget: _RunBudget | None = None,
) -> StepwiseResult:
    step = next(step for step in ctx.catalog.steps if step.id == "note")
    if actions.get("note") != "regenerate":
        emit({"type": "step_done", "step_id": "note", "status": "kept"})
        return StepwiseResult(updated=False, markdown=None, tokens=0)

    emit({"type": "step_start", "step_id": "note", "kind": "note", "title": step.title})
    progress = progress_for("note")

    def do_note() -> tuple[str, int]:
        full = ""
        tokens = 0
        progress(5)
        for chunk in generate_markdown_note_stream(
            task_folder=ctx.task_folder,
            model=model,
            language=language,
            max_tokens=128000,
            provider=provider,
            clerk_user_id=clerk_user_id or "",
            deadline=budget.deadline if budget is not None else None,
            task_id=task_id,
        ):
            if chunk.startswith("[USAGE]:"):
                tokens = _usage_total_tokens(chunk)
                continue
            if chunk.startswith("[FINAL]:"):
                full = chunk.removeprefix("[FINAL]:")
                continue
            if budget is not None and budget.expired():
                raise RuntimeError(budget.message("generating the note"))
            if chunk == "[DONE]":
                break
            if chunk.startswith("[ERROR]:"):
                raise RuntimeError(chunk[8:].strip() or "Note generation failed")
            if chunk.startswith(": ping"):
                continue
            full += chunk
            emit({"type": "content", "content": chunk})
        if not full.strip():
            raise RuntimeError("No content generated")
        markdown = finalize_single_note(full, ctx.task_folder)
        progress(100)
        return markdown, tokens

    markdown, tokens = run_step(step, do_note)
    emit({"type": "step_done", "step_id": "note", "status": "done", "tokens": tokens})
    return StepwiseResult(updated=True, markdown=markdown, tokens=tokens)


def run_stepwise_regeneration(
    ctx: RegenerationContext,
    plan: RegeneratePlan,
    *,
    model: str,
    language: str | None = None,
    provider: str = "",
    username: str,
    clerk_user_id: str | None,
    task_id: str,
    on_event: Any = None,
    should_stop: Callable[[], bool] | None = None,
) -> StepwiseResult:
    """Run every ``regenerate`` step of ``plan`` in order, keeping the rest; returns the note result."""
    emit = on_event or (lambda _event: None)
    actions = {choice.id: choice.action.value for choice in plan.steps}
    language = language or ctx.catalog.language
    stop = should_stop or (lambda: False)
    short_id = os.path.basename(ctx.task_folder.rstrip("/"))
    # Previous runs own any pending results until this run takes its rollback snapshot.
    settle_outputs(ctx.task_folder)
    _cleanup_staging(os.path.join(ctx.task_folder, STEPWISE_STAGING_DIR))
    budget = _RunBudget.start()
    previous = draft.load_run(ctx.task_folder)
    note_steps = [step for step in ctx.catalog.steps if step.kind in NOTE_STEP_KINDS]
    source_regenerated = any(
        step.kind in STEP_SOURCE_KINDS and actions.get(step.id) == "regenerate"
        for step in ctx.catalog.steps
    )
    reuse_chapters = (
        previous is not None
        and previous.model == model
        and previous.language == language
        and not source_regenerated
        and all(previous.steps.get(step.id) == actions.get(step.id) for step in note_steps)
    )
    draft_run = draft.DraftRun(
        steps=dict(actions),
        model=model,
        provider=provider,
        language=language,
        chapters=list(previous.chapters) if reuse_chapters and previous is not None else [],
    )
    draft.save_run(ctx.task_folder, draft_run)

    def progress_for(step_id: str):
        lock = threading.Lock()
        last = -1

        def progress(value: int) -> None:
            nonlocal last
            pct = max(0, min(100, int(value)))
            with lock:
                if pct == last:
                    return
                last = pct
            emit({"type": "step_progress", "step_id": step_id, "progress": pct})

        return progress

    def run_step(step: RegenerateStep, fn: Any) -> Any:
        if stop():
            raise GenerationCancelled("regeneration stream closed")
        if budget.expired():
            raise StepFailed(step.id, step.title, budget.message(f"starting {step.title}"))
        try:
            result = fn()
        except StepFailed:
            raise
        except GenerationCancelled:
            raise
        except Exception as exc:
            if budget.expired():
                raise StepFailed(step.id, step.title, budget.message(f"running {step.title}")) from exc
            raise StepFailed(step.id, step.title, _error_text(exc)) from exc
        if budget.expired():
            raise StepFailed(step.id, step.title, budget.message(f"finishing {step.title}"))
        return result

    def mark_source_kept(step_id: str) -> None:
        nonlocal draft_run
        draft_run = draft_run.model_copy(
            update={"steps": {**draft_run.steps, step_id: "keep"}}
        )
        draft.save_run(ctx.task_folder, draft_run)

    any_source_regenerated = False
    for step in ctx.catalog.steps:
        if step.kind not in STEP_SOURCE_KINDS:
            continue
        if actions.get(step.id) != "regenerate":
            emit({"type": "step_done", "step_id": step.id, "status": "kept"})
            continue
        any_source_regenerated = True
        emit({"type": "step_start", "step_id": step.id, "kind": step.kind, "title": step.title})
        progress = progress_for(step.id)

        def do_source(step: RegenerateStep = step, progress=progress):
            progress(1)
            return _run_dispatched_source(
                ctx,
                step.kind,
                short_id=short_id,
                provider=provider,
                username=username,
                clerk_user_id=clerk_user_id,
                progress=progress,
                should_stop=stop,
                resume=previous is not None and previous.steps.get(step.id) == "regenerate",
                budget=budget,
                on_committed=partial(mark_source_kept, step.id),
            )

        tokens = run_step(step, do_source)
        emit({"type": "step_done", "step_id": step.id, "status": "done", "tokens": tokens})

    if ctx.catalog.mode == "chaptered":
        result = _run_chaptered(
            ctx,
            actions,
            model=model,
            language=language,
            provider=provider,
            clerk_user_id=clerk_user_id,
            task_id=task_id,
            emit=emit,
            progress_for=progress_for,
            should_stop=stop,
            source_changed=any_source_regenerated,
            budget=budget,
        )
    else:
        result = _run_single_note(
            ctx,
            actions,
            model=model,
            language=language,
            provider=provider,
            clerk_user_id=clerk_user_id,
            task_id=task_id,
            emit=emit,
            progress_for=progress_for,
            run_step=run_step,
            budget=budget,
        )
    inner_commit = result.commit

    def commit() -> None:
        try:
            best_effort_record("pending.settle", partial(settle_outputs, ctx.task_folder), task_folder=ctx.task_folder)
            draft.clear(ctx.task_folder)
        finally:
            if inner_commit is not None:
                inner_commit()

    result.commit = commit
    return result
