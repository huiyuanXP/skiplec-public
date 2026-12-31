"""
Background task processors for document parsing operations.

Orchestrates note generation after prerequisite slides and recording tasks,
and re-exports process_slides_task and process_recording_task from their
dedicated modules for backward compatibility.
"""

import asyncio
import os
import shutil
import time
from typing import Any

from app.core.errors import capture_error
from app.document_parsing.helpers import (
    download_artifacts_from_s3,
    get_storage_info_from_tasks,
    needs_s3_download,
    note_generation_mode,
    saved_note_chapter,
    saved_note_mode,
)
from app.document_parsing.task_service import (
    TaskStatus,
    TaskType,
    task_manager,
)
from app.llm.gpt_handler import gpt_handler
from app.llm.model_source import agent_provider_id
from app.note_generation.chaptered.pipeline import (
    finish_generation,
    generate_chaptered_note,
    plan_outline,
)
from app.note_generation.chaptered.writer import GenerationCancelled
from app.note_generation.generate_note import get_lecture_name
from app.note_generation.poml_note_generator import generate_markdown_note_from_task
from app.notes import generated_notes, note_store
from app.shared.logger import get_logger
from app.shared.path_helper import parse_s3_key
from app.shared.user_paths import get_user_app_dir

logger = get_logger(__name__)


async def wait_and_generate_note_task(
    slides_task_id: str,
    recording_task_id: str,
    task_folder: str,
    model: str,
    username: str,
    language: str = "中文",
    note_task_id: str | None = None,
    max_wait_time: int = 3600,
    provider: str = "",
    mode: str | None = None,
    chapter_model: str = "",
    chapter_provider: str = "",
):
    """Wait for slides and recording tasks to complete, then generate notes."""
    from app.document_parsing.helpers import get_user_id_by_username

    clerk_user_id = get_user_id_by_username(username)
    if not clerk_user_id:
        logger.error(f"Cannot generate note: User not found for username={username}")
        return

    try:
        logger.info(f"Waiting for slides task {slides_task_id} and recording task {recording_task_id}")

        # Create or reuse tracking task
        note_task = task_manager.get_task(note_task_id) if note_task_id else None
        if not note_task:
            unique_id = os.path.basename(task_folder)
            selection_result: dict[str, Any] = {
                "note_base_version": note_store.current_note_version(username, unique_id),
                "note_selection": {
                    "model": model,
                    "provider": provider,
                    "mode": note_generation_mode(provider, mode),
                },
            }
            if chapter_model:
                selection_result["chapter_selection"] = {
                    "model": chapter_model,
                    "provider": chapter_provider,
                }
            note_task = task_manager.create_task(
                task_type=TaskType.NOTE_GENERATION,
                model=model,
                original_filename=f"Markdown Note generation for {unique_id}",
                clerk_user_id=clerk_user_id,
                short_id=unique_id,
                result=selection_result,
            )
            note_task_id = note_task.id

        start_time = time.time()

        # Wait for both tasks to complete
        while True:
            if time.time() - start_time > max_wait_time:
                task_manager.update_task_status(
                    note_task_id,
                    TaskStatus.FAILED,
                    error_message="Note generation timed out",
                )
                return

            slides_task = task_manager.get_task(slides_task_id)
            recording_task = task_manager.get_task(recording_task_id)

            if not slides_task or not recording_task:
                logger.error(f"Task not found: slides={slides_task_id}, recording={recording_task_id}")
                return

            if slides_task.status == TaskStatus.FAILED:
                task_manager.update_task_status(note_task_id, TaskStatus.FAILED, error_message="Slides task failed")
                return
            if recording_task.status == TaskStatus.FAILED:
                task_manager.update_task_status(
                    note_task_id,
                    TaskStatus.FAILED,
                    error_message="Recording task failed",
                )
                return
            if slides_task.status == TaskStatus.CANCELLED or recording_task.status == TaskStatus.CANCELLED:
                task_manager.update_task_status(note_task_id, TaskStatus.CANCELLED)
                return
            if slides_task.status == TaskStatus.COMPLETED and recording_task.status == TaskStatus.COMPLETED:
                break

            await asyncio.sleep(5)

        await generate_note_task(
            slides_task_id=slides_task_id,
            recording_task_id=recording_task_id,
            task_folder=task_folder,
            model=model,
            username=username,
            language=language,
            note_task_id=note_task_id,
            provider=provider,
            mode=mode,
            chapter_model=chapter_model,
            chapter_provider=chapter_provider,
        )

    except Exception as e:
        error_msg = str(e)
        logger.error(
            "Combined note generation failed",
            exc_info=True,
            extra={
                "event_domain": "processing",
                "event_action": "combined_note_generate",
                "event_outcome": "failure",
            },
        )
        capture_error(e, context="note-generation-wait")
        task_manager.update_task_status(note_task_id, TaskStatus.FAILED, error_message=error_msg)


def _drop_downloaded_folder(folder: str, *, keep_note_parts: bool) -> None:
    """Remove a downloaded task folder; a later parse of this task would upload its stale files.

    A failed run keeps ``note_parts``: it may hold the only copy of a paid result.
    """
    if not keep_note_parts:
        shutil.rmtree(folder, ignore_errors=True)  # local-ok: cache of the stored task folder
        return
    if not os.path.isdir(folder):  # local-ok: nothing was downloaded
        return
    for entry in os.scandir(folder):
        if entry.name == "note_parts":
            continue
        if entry.is_dir(follow_symlinks=False):
            shutil.rmtree(entry.path, ignore_errors=True)  # local-ok: cache of the stored task folder
        else:
            os.remove(entry.path)  # local-ok: cache of the stored task folder


async def generate_note_task(
    slides_task_id: str,
    recording_task_id: str,
    task_folder: str,
    model: str,
    username: str,
    language: str = "中文",
    note_task_id: str | None = None,
    provider: str = "",
    mode: str | None = None,
    chapter_model: str | None = None,
    chapter_provider: str | None = None,
):
    """Generate notes after prerequisite tasks have already completed.

    ``mode`` ("single" | "chaptered") falls back to ``NOTE_GENERATION_MODE``.
    An existing task stops generation when it is cancelled or superseded by a retry,
    before saving the note and between chapters, keeping paid chapter checkpoints.
    """
    guard_task_id = note_task_id
    downloaded_dir = None
    completed = False
    from app.document_parsing.helpers import get_user_id_by_username

    clerk_user_id = get_user_id_by_username(username)
    if not clerk_user_id:
        logger.error(f"Cannot generate note: User not found for username={username}")
        return

    try:
        note_task = task_manager.get_task(note_task_id) if note_task_id else None
        if note_task and note_task.status == TaskStatus.COMPLETED:
            # A redelivered message would rewrite the whole note and bill it again.
            logger.info("Note generation task %s already completed", note_task_id)
            return
        if not note_task:
            unique_id = os.path.basename(task_folder)
            mode = note_generation_mode(provider, mode)
            selection_result: dict[str, Any] = {
                "note_base_version": note_store.current_note_version(username, unique_id),
                "note_selection": {"model": model, "provider": provider, "mode": mode},
            }
            if chapter_model and chapter_provider:
                selection_result["chapter_selection"] = {
                    "model": chapter_model,
                    "provider": chapter_provider,
                }
            note_task = task_manager.create_task(
                task_type=TaskType.NOTE_GENERATION,
                model=model,
                original_filename=f"Markdown Note generation for {unique_id}",
                clerk_user_id=clerk_user_id,
                short_id=unique_id,
                result=selection_result,
            )
            note_task_id = note_task.id
            guard_task_id = note_task_id

        task_result = getattr(note_task, "result", None)
        if isinstance(task_result, dict):
            if mode is None:
                mode = saved_note_mode(task_result)
            if chapter_model is None or chapter_provider is None:
                saved_model, saved_provider = saved_note_chapter(task_result)
                chapter_model = chapter_model or saved_model
                chapter_provider = chapter_provider or saved_provider
        generation_mode = note_generation_mode(provider, mode)

        slides_task = task_manager.get_task(slides_task_id)
        recording_task = task_manager.get_task(recording_task_id)
        if not slides_task or not recording_task:
            raise RuntimeError(f"Task not found: slides={slides_task_id}, recording={recording_task_id}")

        if slides_task.status == TaskStatus.FAILED:
            task_manager.update_task_status(note_task_id, TaskStatus.FAILED, error_message="Slides task failed")
            return
        if recording_task.status == TaskStatus.FAILED:
            task_manager.update_task_status(note_task_id, TaskStatus.FAILED, error_message="Recording task failed")
            return
        if slides_task.status == TaskStatus.CANCELLED or recording_task.status == TaskStatus.CANCELLED:
            task_manager.update_task_status(note_task_id, TaskStatus.CANCELLED)
            return
        if slides_task.status != TaskStatus.COMPLETED or recording_task.status != TaskStatus.COMPLETED:
            raise RuntimeError("Prerequisite tasks are not completed yet")

        storage_info = get_storage_info_from_tasks(slides_task, recording_task)
        local_task_folder = task_folder

        if needs_s3_download(local_task_folder) and storage_info:
            # Under the data root, so paid chapter checkpoints upload and outlive this worker.
            local_task_folder = os.path.join(get_user_app_dir(username, "tasks"), os.path.basename(task_folder))
            # Absent, or left by a failed run of this task: everything downloaded here is this run's cache.
            held = os.listdir(local_task_folder) if os.path.isdir(local_task_folder) else []  # local-ok: cache
            if set(held) <= {"note_parts"}:
                downloaded_dir = local_task_folder
            download_artifacts_from_s3(storage_info, local_task_folder)

        upload_key = None
        owner: tuple[str, str, str] | None = None
        if storage_info:
            upload_key = f"{storage_info.get('prefix').rstrip('/')}/note.md"
            parsed_owner = parse_s3_key(upload_key)
            if parsed_owner is not None:
                owner = (
                    parsed_owner["username"],
                    parsed_owner["task_folder"],
                    parsed_owner["filename"],
                )
        else:
            folder_owner = note_store._owner_for_folder(local_task_folder)
            if folder_owner is not None:
                owner = (folder_owner[0], folder_owner[1], "note.md")
        stored_base = task_result.get("note_base_version") if isinstance(task_result, dict) else None
        if stored_base is not None:
            base_version = stored_base
        elif owner is not None:
            base_version = note_store.current_note_version(owner[0], owner[1])
        else:
            base_version = 0

        agent_outline = agent_provider_id(provider) is not None
        chapter_outline_model = (chapter_model or "").strip()
        chapter_outline_provider = (chapter_provider or "").strip()
        if generation_mode == "chaptered" and agent_outline:
            if not chapter_outline_model:
                raise RuntimeError(
                    "External Agent Providers generate the outline only; pass chapter_model with a Pi model for the chapter stage."
                )
            chapter_config = gpt_handler.get_endpoint_config(
                clerk_user_id, chapter_outline_provider or None, chapter_outline_model
            )
        else:
            provider_config = gpt_handler.get_endpoint_config(clerk_user_id, provider, model)
        task_manager.update_task_status(note_task_id, TaskStatus.PROCESSING, progress=10)

        def stop_if_over() -> None:
            if guard_task_id and task_manager.should_stop(guard_task_id):
                raise GenerationCancelled(f"Note task {guard_task_id} was cancelled or superseded by a retry")

        should_stop = (lambda: task_manager.should_stop(guard_task_id)) if guard_task_id else None
        generation_id = None
        if generation_mode == "chaptered":
            if agent_outline:
                plan = plan_outline(
                    local_task_folder,
                    model,
                    language=language,
                    lecture_name=get_lecture_name(local_task_folder),
                    clerk_user_id=clerk_user_id,
                    provider=provider,
                    reuse=True,
                    resume=True,
                    should_stop=should_stop,
                    task_id=note_task_id,
                )
                _note_content, _manifest = generate_chaptered_note(
                    local_task_folder,
                    chapter_outline_model,
                    language=language,
                    lecture_name=get_lecture_name(local_task_folder),
                    clerk_user_id=clerk_user_id,
                    provider=chapter_config.endpoint_id,
                    reuse=True,
                    write_note=False,
                    should_stop=should_stop,
                    task_id=note_task_id,
                    plan=plan,
                )
            else:
                _note_content, _manifest = generate_chaptered_note(
                    local_task_folder,
                    model,
                    language=language,
                    lecture_name=get_lecture_name(local_task_folder),
                    clerk_user_id=clerk_user_id,
                    provider=provider_config.endpoint_id,
                    write_note=False,
                    should_stop=should_stop,
                    task_id=note_task_id,
                )
            generation_id = _manifest.generation
        else:
            _note_content = generate_markdown_note_from_task(
                task_folder=local_task_folder,
                model=model,
                language=language,
                max_tokens=100000,
                provider=provider_config.endpoint_id,
                clerk_user_id=clerk_user_id,
                write_note=False,
                task_id=note_task_id,
            )

        stop_if_over()

        note_path = os.path.join(local_task_folder, "note.md")
        kept_current = False

        if storage_info:
            try:
                if owner is None:
                    raise RuntimeError(f"Storage key has no note owner: {upload_key}")
                saved = generated_notes.save_generated_note(
                    owner[0],
                    owner[1],
                    _note_content,
                    base_version=base_version,
                    file_name=owner[2],
                    language=language,
                )
            except Exception as e:
                logger.error(f"Failed to upload Markdown note: {e}", exc_info=True)
                raise RuntimeError("Failed to upload the generated note to storage. Please retry.") from e
            kept_current = saved.kept_current
        elif owner is not None:
            saved = generated_notes.save_generated_note(
                owner[0],
                owner[1],
                _note_content,
                base_version=base_version,
                file_name=owner[2],
                language=language,
            )
            kept_current = saved.kept_current
        else:
            note_store.save_note_in_folder(
                local_task_folder, _note_content, source="generate", file_name="note.md", language=language
            )
        finish_generation(local_task_folder, generation_id, note_task_id)

        result: dict[str, Any] = {
            "message": generated_notes.KEPT_CURRENT_MESSAGE if kept_current else "Markdown Note generated successfully",
            "note_path": upload_key or note_path,
            "md_note_path": upload_key or note_path,
            "task_folder": task_folder,
            "format": "markdown",
            "language": language,
        }
        if kept_current:
            result["kept_current"] = True
        if storage_info:
            result["storage"] = storage_info
        if upload_key:
            result["note_s3_key"] = upload_key

        task_manager.update_task_status(note_task_id, TaskStatus.COMPLETED, progress=100, result=result)
        completed = True
    finally:
        if downloaded_dir:
            _drop_downloaded_folder(downloaded_dir, keep_note_parts=not completed)


# Re-export for backward compatibility - importers can still do:
#   from app.document_parsing.processors import process_slides_task, process_recording_task
from app.document_parsing.recording_processor import (
    process_recording_task,  # noqa: E402, F401
)
from app.document_parsing.slides_processor import (
    process_slides_task,  # noqa: E402, F401
)
