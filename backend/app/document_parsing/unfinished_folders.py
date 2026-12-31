"""Recover note work from the user's storage folders, even without task history."""
from collections.abc import Callable, Iterable
from functools import cache
from pathlib import Path
from typing import Any

from app.document_parsing.helpers import format_task_response, saved_note_chapter, saved_note_mode
from app.document_parsing.task_service import ACTIVE_STATUSES, Task, TaskStatus, TaskType
from app.kernel.artifacts import ARTIFACTS_DIR
from app.llm.model_source import agent_provider_id
from app.notes.note_helpers import _is_auxiliary_note_file, _is_note_file, _use_object_storage
from app.shared.document_ownership import PAPER_READER_METADATA_FILE, paper_document_ids
from app.shared.path_helper import StorageReadError, UniversalFileHandler, get_app_path
from app.shared.user_paths import get_user_app_path, is_task_folder_name, task_storage_prefixes

# Files PaperReader keeps next to a paper in the tasks namespace.
PAPER_READER_SIDECAR_FILES = frozenset({"paper_reader_translations.json", "paper_reader_lens_workspace.json"})


def _has_note_content(files: set[str]) -> bool:
    """A root note file or its generated ``note_with_images.md`` sidecar counts as finished content."""
    return any(
        "/" not in name and (_is_note_file(name) or _is_auxiliary_note_file(name))
        for name in files
    )


def has_finished_note(files: set[str] | None) -> bool:
    return files is not None and _has_note_content(files)


def _is_note_work(
    username: str, folder: str, files: set[str], related: list[Task], library_paper_ids: Callable[[], set[str]]
) -> bool:
    """Whether an unfinished folder belongs to a note; papers belong to PaperReader."""
    # A retired workflow has no step left to resume, whatever source files it kept.
    if related and all(task.type == TaskType.RETIRED for task in related):
        return False
    # Artifact history is kept for notes and papers alike, so it does not tell them apart.
    if any(name not in PAPER_READER_SIDECAR_FILES and not name.startswith(f"{ARTIFACTS_DIR}/") for name in files):
        return bool(related) or _source_artifact_kinds(username, folder) != {"source.textbook"}
    if files & PAPER_READER_SIDECAR_FILES:
        return False
    if all(task.type == TaskType.PAPER_PARSE for task in related):  # includes a folder without records
        return False
    return folder not in library_paper_ids()


def task_folder_inventory(
    username: str, *, bucket_name: str | None = None, region_name: str | None = None, include_note_history: bool = False
) -> dict[str, set[str]]:
    """List only this user's task namespace; never follow local directory links."""
    folders: dict[str, set[str]] = {}
    if bucket_name or _use_object_storage():
        from app.shared.s3_service import S3Service

        storage = S3Service(bucket_name=bucket_name, region_name=region_name) if bucket_name else S3Service()
        for prefix in task_storage_prefixes(username):
            for item in storage.list_files_strict(prefix=prefix):
                key = item.get("name", "")
                if not key.startswith(prefix):
                    continue
                folder, separator, filename = key[len(prefix):].partition("/")
                if separator and is_task_folder_name(folder):
                    folders.setdefault(folder, set()).add(filename)
        return folders

    from app.notes.note_history import LEGACY_HISTORY_DIR

    roots = [Path(get_user_app_path(username, "tasks"))]
    if include_note_history:
        roots.extend(Path(get_app_path(prefix)) for prefix in task_storage_prefixes(username)[1:])
    # The installation may place its whole data root behind a link. Only links below it can leave the account.
    data_root = Path(get_app_path())
    for root in roots:
        if root.is_relative_to(data_root):
            root = data_root.resolve() / root.relative_to(data_root)
        # A root exists once something is stored in it. Once discovered, every directory
        # must be readable before the inventory can establish a unique owner.
        try:
            root.lstat()
        except FileNotFoundError:
            continue
        if root.is_symlink() or root.resolve(strict=True) != root:
            continue
        for name, directory in UniversalFileHandler.list_local_entries_strict(str(root)):
            if not directory or not is_task_folder_name(name):
                continue
            folder = root / name
            files = folders.setdefault(name, set())
            for child, is_dir in UniversalFileHandler.list_local_entries_strict(str(folder)):
                files.add(f"{child}/" if is_dir else child)
                if include_note_history and is_dir and child == LEGACY_HISTORY_DIR:
                    files.update(
                        f"{LEGACY_HISTORY_DIR}/{filename}"
                        for filename, nested in UniversalFileHandler.list_local_entries_strict(str(folder / child))
                        if not nested
                    )
    return folders


def _source_artifact_kinds(username: str, folder: str) -> set[str]:
    """Source artifacts recorded for a task folder whose task row did not survive."""
    from app.kernel.artifacts import get_artifact_store, workspace_for_path

    workspace = workspace_for_path(str(Path(get_user_app_path(username, "tasks")) / folder))
    return {
        artifact.kind
        for artifact in get_artifact_store().list_artifacts([workspace])
        if artifact.kind.startswith("source.")
    }


def _note_provider(recorded: Any, note_model: str, parsing_model: str, parsing_provider: str) -> str:
    """Keep a recorded note provider; legacy records reuse the parsing provider only for the parsing model."""
    if isinstance(recorded, str) and recorded:
        return recorded
    return parsing_provider if note_model and note_model == parsing_model else ""


def _chapter_selection(
    note_mode: str, note_provider: str, record: dict[str, Any] | None
) -> tuple[str, str]:
    """The chapter Endpoint of an external Agent chaptered note, or empty strings when none applies."""
    if note_mode != "chaptered" or agent_provider_id(note_provider) is None:
        return "", ""
    model, provider = saved_note_chapter(record)
    return (model, provider) if model and provider else ("", "")


def _note_selection(
    related: list[Task], note_task: Task | None, parsing_model: str, parsing_provider: str
) -> tuple[str, str, str, str, str]:
    """The note selection with its writing mode and chapter source, or the legacy fallback."""
    result = note_task.result if note_task and isinstance(note_task.result, dict) else {}
    selection = result.get("note_selection")
    if isinstance(selection, dict) and selection.get("model"):
        note_model = str(selection["model"])
        note_provider = _note_provider(selection.get("provider"), note_model, parsing_model, parsing_provider)
        note_mode = saved_note_mode(result) or ""
        chapter_model, chapter_provider = _chapter_selection(note_mode, note_provider, result)
        return note_model, note_provider, note_mode, chapter_model, chapter_provider
    note_workflow = next(
        (
            task.result["workflow"]
            for task in related
            if isinstance(task.result, dict)
            and isinstance(task.result.get("workflow"), dict)
            and task.result["workflow"].get("note_model")
        ),
        None,
    )
    if note_workflow is not None:
        note_model = str(note_workflow["note_model"])
        note_provider = _note_provider(
            note_workflow.get("note_provider"), note_model, parsing_model, parsing_provider
        )
        workflow_mode = note_workflow.get("mode") if isinstance(note_workflow.get("mode"), str) else ""
        note_mode = saved_note_mode(result) or workflow_mode.strip()
        chapter_model, chapter_provider = _chapter_selection(note_mode, note_provider, result)
        if not chapter_model:
            chapter_model, chapter_provider = _chapter_selection(
                note_mode, note_provider, {"workflow": note_workflow}
            )
        return note_model, note_provider, note_mode, chapter_model, chapter_provider
    note_model = note_task.model if note_task else parsing_model
    note_provider = _note_provider(None, note_model, parsing_model, parsing_provider)
    note_mode = saved_note_mode(result) or ""
    chapter_model, chapter_provider = _chapter_selection(note_mode, note_provider, result)
    return note_model, note_provider, note_mode, chapter_model, chapter_provider


def _latest_note_work_is_failed_enrichment(related: list[Task]) -> bool:
    """Keep a failed enrichment recoverable after it wrote no note, even when the folder has one.

    The card retries the enrichment from the transcript it already paid for; only a newer
    generation or enrichment ends that recovery offer.
    """
    latest = next(
        (task for task in related if task.type in (TaskType.NOTE_GENERATION, TaskType.NOTE_ENRICHMENT)),
        None,
    )
    return (
        latest is not None
        and latest.type is TaskType.NOTE_ENRICHMENT
        and latest.status in (TaskStatus.FAILED, TaskStatus.TIMED_OUT)
    )


def _is_enrichment_recording(task: Task) -> bool:
    """A recording uploaded onto a finished note; it waits for the enrichment step to follow it."""
    workflow = task.result.get("workflow") if isinstance(task.result, dict) else None
    return task.type is TaskType.RECORDING and isinstance(workflow, dict) and bool(workflow.get("enriches_note"))


def _pending_enrichment_recording(related: list[Task]) -> Task | None:
    """The newest added recording whose enrichment has not started.

    One enrichment covers only the recording present when it started, so a later recording
    waits for its own enrichment. A cancelled recording has no transcript left to enrich from.
    """
    enrichment_recordings: list[str | None] = []
    for task in related:
        if task.type is TaskType.NOTE_GENERATION:
            return None
        if task.type is TaskType.NOTE_ENRICHMENT:
            workflow = task.result.get("workflow") if isinstance(task.result, dict) else None
            recorded = workflow.get("recording_task_id") if isinstance(workflow, dict) else None
            enrichment_recordings.append(recorded if isinstance(recorded, str) else None)
            continue
        if _is_enrichment_recording(task):
            if task.status is TaskStatus.CANCELLED:
                return None
            if any(not recorded or recorded == task.id for recorded in enrichment_recordings):
                return None
            return task
    return None


def _already_enriched(username: str, folder: str) -> bool:
    """Whether the enrichment step would refuse this folder's transcript as already used."""
    from app.document_parsing.enrichment_job import already_enriched
    from app.note_generation.enrichment.pipeline import TranscriptMissing, load_enrich_sources

    path = str(Path(get_user_app_path(username, "tasks")) / folder)
    try:
        return already_enriched(path, load_enrich_sources(path, register=False).transcript_sha256)
    except (TranscriptMissing, StorageReadError):
        # The recording stays listed; continuing the enrichment reports why the transcript cannot be read.
        return False


def _pending_enrichment_payload(recording: Task | None) -> dict[str, Any] | None:
    if recording is None:
        return None
    workflow = recording.result.get("workflow") if isinstance(recording.result, dict) else None
    provider = workflow.get("provider") if isinstance(workflow, dict) else ""
    return {
        "recording_task_id": recording.id,
        "model": recording.model,
        "provider": provider or "",
    }


def unfinished_folders(username: str, tasks: dict[str, Task], *, trashed_ids: Iterable[str]) -> list[dict]:
    grouped: dict[str, list[Task]] = {}
    for task in tasks.values():
        workflow: dict[str, Any] = (task.result or {}).get("workflow") or {}
        folder = workflow.get("task_folder") or task.short_id
        if folder:
            grouped.setdefault(folder, []).append(task)
    folders: list[dict[str, Any]] = []
    active = ACTIVE_STATUSES
    trashed = set(trashed_ids)
    # Queried only when a folder needs it, then shared by the rest of this listing.
    library_paper_ids = cache(lambda: paper_document_ids(username))
    for folder, files in task_folder_inventory(username).items():
        if folder.startswith(".") or folder in trashed or PAPER_READER_METADATA_FILE in files:
            continue
        related = sorted(grouped.get(folder, []), key=lambda task: task.created_at, reverse=True)
        failed_enrichment = _latest_note_work_is_failed_enrichment(related)
        has_content = _has_note_content(files)
        pending_recording = _pending_enrichment_recording(related) if has_content else None
        if (
            pending_recording is not None
            and pending_recording.status is TaskStatus.COMPLETED
            and _already_enriched(username, folder)
        ):
            pending_recording = None
        if has_content and not failed_enrichment and pending_recording is None:
            continue
        if not _is_note_work(username, folder, files, related, library_paper_ids):
            continue
        latest: dict[TaskType, Task] = {}
        for task in related:
            latest.setdefault(task.type, task)
        parsing = [task for kind, task in latest.items() if kind in (TaskType.SLIDES, TaskType.RECORDING)]
        workflow = next(((task.result or {}).get("workflow") or {} for task in related
                         if (task.result or {}).get("workflow")), {})
        latest_parsing_workflow = ((parsing[0].result or {}).get("workflow") or {}) if parsing else {}
        newest = related[0] if related else None
        model = parsing[0].model if parsing else (newest.model if newest else "")
        provider = latest_parsing_workflow.get("provider") or workflow.get("provider") or ""
        note_task = latest.get(TaskType.NOTE_GENERATION)
        note_model, note_provider, note_mode, chapter_model, chapter_provider = _note_selection(
            related, note_task, model, provider
        )
        folders.append({
            "task_folder": folder,
            "title": next((task.display_name for task in related if task.display_name), None)
                     or next((task.original_filename for task in parsing if task.original_filename), folder),
            "created_at": newest.created_at.isoformat() if newest else None,
            "tasks": [format_task_response(task) for task in related],
            "can_generate": bool(parsing) and all(task.status == TaskStatus.COMPLETED for task in parsing)
                            and not (note_task and note_task.status in active)
                            and not failed_enrichment
                            and pending_recording is None,
            "model": model,
            "provider": provider,
            "note_model": note_model,
            "note_provider": note_provider,
            "note_mode": note_mode,
            "chapter_model": chapter_model,
            "chapter_provider": chapter_provider,
            "pending_enrichment": _pending_enrichment_payload(pending_recording),
        })
    folders.sort(key=lambda folder: folder["created_at"] or "", reverse=True)
    return folders
