"""
Note generation API endpoints.

Handles manual note generation (sync and streaming) for processed task folders.
"""

import json
import os
import threading
import uuid
from dataclasses import replace
from datetime import timedelta
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, Form, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import ValidationError

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.errors import capture_error
from app.document_parsing.helpers import (
    check_negative_balance,
    read_picture_info_from_folder,
    resolve_chapter_target,
    resolve_note_generation_selection,
    resolve_task_folder_or_raise,
    saved_note_mode,
    saved_writer_selections,
    validate_user_model_access,
)
from app.document_parsing.run_liveness import settle_lost_run
from app.document_parsing.streaming import (
    SyncStreamingResponse,
    generate_chaptered_note_stream_sse,
    generate_note_stream_sse,
    generate_note_stream_v2_sse,
    generate_stepwise_note_stream_sse,
    regenerate_chapter_stream_sse,
    replace_outline_files,
    retry_outline_review_stream_sse,
)
from app.document_parsing.task_service import ACTIVE_STATUSES, TaskStatus, TaskType, task_manager
from app.gateway.capabilities import Capability
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.llm.endpoint_config_service import (
    canonical_endpoint_id,
    endpoint_not_configured_message,
    resolve_endpoint_for_dispatch,
)
from app.llm.gpt_handler import gpt_handler
from app.llm.model_source import agent_provider_id
from app.note_generation.chaptered.models import Outline
from app.note_generation.chaptered.outline import OutlineEditError, normalize_edited_outline
from app.note_generation.chaptered.pipeline import (
    begin_generation,
    finish_generation,
    generate_chaptered_note,
    pause_generation,
    plan_outline,
    plan_reviewed_outline,
    resume_language,
)
from app.note_generation.chaptered.regenerate import (
    ChapterNotFound,
    OutlineMissing,
    load_outline,
    load_outline_fallback,
    resolve_chapter,
    saved_language,
    saved_writer_model,
)
from app.note_generation.chaptered.source_index import build_source_index
from app.note_generation.generate_note import (
    generate_note_from_task,
    get_lecture_name,
    read_transcription_file,
)
from app.note_generation.poml_note_generator import (
    generate_html_note_with_poml,
)
from app.note_generation.stepwise import pipeline as stepwise_pipeline
from app.note_generation.stepwise.plan import (
    NoteMissing,
    OutlineUnreadable,
    PlanValidationError,
    RegeneratePlan,
    RegenerateStepAction,
    RegenerationContext,
    load_regeneration_context,
    validate_plan,
)
from app.note_generation.topic import load_topic
from app.notes import generated_notes, note_store, source_materials, trash
from app.persistence.locking import NamedLockTimeout, named_lock
from app.persistence.outage import settle
from app.shared.document_ownership import paper_document_ids
from app.shared.logger import get_logger
from app.transcription.stt_service import require_transcription

logger = get_logger(__name__)
router = APIRouter(route_class=trash.NoteRoute)
_UNOBSERVED_CHANGED_AT = object()
_STEPWISE_TASK_IDLE_GRACE = timedelta(minutes=5)
_STEPWISE_TASK_TIMED_OUT_MESSAGE = (
    "Regeneration stopped reporting progress and was timed out; submit the plan again to continue"
)
_STEPWISE_TASK_START_FAILED_MESSAGE = "The regeneration could not start; submit the plan again"


def _fail_unstarted_regeneration(task_id: str) -> None:
    try:
        settle(
            lambda: task_manager.update_task_status(
                task_id, TaskStatus.FAILED, error_message=_STEPWISE_TASK_START_FAILED_MESSAGE
            ),
            f"fail task {task_id}",
        )
    except Exception:
        logger.warning("Could not mark task %s failed after it failed to start", task_id, exc_info=True)


def _fail_generation_on_lock_timeout(task_id: str) -> None:
    """Surface a retryable failure when a background save cannot acquire the note lock."""
    task_manager.update_task_status(
        task_id,
        TaskStatus.FAILED,
        error_message="Another save is in progress for this note; retry shortly",
        result={"retryable": True, "retry_after": 1},
    )


def _resolve_live_note_folder(current_user: CurrentUser, task_folder: str) -> str:
    """Resolve a live note folder for the current user, rejecting papers and trashed notes."""
    resolved_folder = resolve_task_folder_or_raise(current_user.username, task_folder)
    short_id = os.path.basename(resolved_folder)
    trash.ensure_live_note(current_user.clerk_user_id, short_id)
    if short_id in paper_document_ids(current_user.username):
        raise HTTPException(status_code=404, detail="Note not found")
    return resolved_folder


def _note_lock_busy_error() -> HTTPException:
    return HTTPException(
        status_code=503,
        detail="Another save is in progress for this note; retry shortly",
        headers={"Retry-After": "1"},
    )


def note_base_version(username: str, unique_id: str) -> int:
    """Version a generation starts from; a busy note lock answers 503 before any task exists."""
    try:
        return note_store.current_note_version(username, unique_id)
    except NamedLockTimeout as exc:
        raise _note_lock_busy_error() from exc


def _read_current_note(username: str, unique_id: str) -> note_store.CurrentNote | None:
    """The saved note body; a busy note lock answers 503 before any model call."""
    try:
        return note_store.read_current_note(username, unique_id)
    except NamedLockTimeout as exc:
        raise _note_lock_busy_error() from exc


def _parse_chapter_headings(raw: str) -> list[str] | None:
    """The editor's top-level H2 texts in order; an empty field means none were sent."""
    text = raw.strip()
    if not text:
        return None
    try:
        parsed = json.loads(text)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="headings must be a JSON array of strings") from exc
    if not isinstance(parsed, list) or not all(isinstance(item, str) for item in parsed):
        raise HTTPException(status_code=422, detail="headings must be a JSON array of strings")
    return parsed


def _resolve_chapter_target(current_user: CurrentUser, chapter_model: str, chapter_provider: str) -> tuple[str, str]:
    """Validate the Endpoint with tool support that writes chapters after an external outline Agent."""
    return resolve_chapter_target(current_user, chapter_model, chapter_provider)


def _require_chapter_endpoint(current_user: CurrentUser, model: str, provider: str | None) -> None:
    """Reject a missing chapter Provider key or base URL with 503 before work starts."""
    config = gpt_handler.get_endpoint_config(current_user.clerk_user_id, provider or None, model)
    if not (config.base_url or "").strip() or not (config.api_key or "").strip():
        raise HTTPException(
            status_code=503,
            detail=endpoint_not_configured_message(config.display_name),
            headers={"Retry-After": "1"},
        )


@router.post("/generate-note")
def generate_note_manually(
    background_tasks: BackgroundTasks,
    task_folder: str = Form(...),
    model: str = Form(...),
    max_tokens: int = Form(128000),
    max_completion_tokens: int = Form(128000),
    provider: str = Form(""),
    mode: str | None = Form(None),
    chapter_model: str = Form(""),
    chapter_provider: str = Form(""),
    current_user: CurrentUser = Depends(get_current_user),
):
    """Manually generate note for a task folder.

    ``mode`` is "single" or "chaptered"; an Endpoint source defaults to ``NOTE_GENERATION_MODE`` and an
    external Agent source defaults to "single". An external Agent chaptered request writes the outline
    on the Agent and the chapters on the tool-capable Endpoint from ``chapter_model`` and
    ``chapter_provider``.
    """
    username = current_user.username
    selection = resolve_note_generation_selection(
        current_user, provider, model, mode, chapter_model, chapter_provider
    )
    provider = selection.provider
    generation_mode = selection.mode
    chapter_config = None
    if selection.chapter_model:
        _require_chapter_endpoint(current_user, selection.chapter_model, selection.chapter_provider)
        chapter_config = gpt_handler.get_endpoint_config(
            current_user.clerk_user_id, selection.chapter_provider, selection.chapter_model
        )
    provider_config = gpt_handler.get_endpoint_config(current_user.clerk_user_id, provider, model)

    # Refuse new work while the balance is negative.
    check_negative_balance(current_user.clerk_user_id)

    resolved_folder = _resolve_live_note_folder(current_user, task_folder)

    logger.info(f"Manual note generation requested for folder: {resolved_folder}")
    logger.info(f"Provider: {provider_config.endpoint_id}, Model: {model}, max_tokens: {max_tokens}")

    unique_id = os.path.basename(resolved_folder)

    # Cancel any previous FAILED note tasks for this folder so they don't
    # persist in get_active_tasks() after the retry succeeds.
    task_manager.cancel_superseded_note_tasks(unique_id, current_user.clerk_user_id)

    base_version = note_base_version(username, unique_id)
    initial_result: dict[str, Any] = {
        "note_selection": {"model": model, "provider": provider, "mode": generation_mode},
        "note_base_version": base_version,
    }
    if selection.chapter_model:
        initial_result["chapter_selection"] = {
            "model": selection.chapter_model,
            "provider": selection.chapter_provider,
        }
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=model,
        original_filename=f"Note generation for {unique_id}",
        clerk_user_id=current_user.clerk_user_id,
        short_id=unique_id,
        result=initial_result,
    )

    def generate_note_task():
        try:
            task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=10)
            logger.info(f"Starting note generation for task {task.id}")

            # The single-call prompt leaves the language to the model, so only chaptered notes have one to check.
            note_language = "中文" if generation_mode == "chaptered" else None
            if generation_mode == "chaptered" and selection.chapter_model:
                lecture_name = get_lecture_name(resolved_folder)
                plan = plan_outline(
                    resolved_folder,
                    model,
                    language=note_language,
                    lecture_name=lecture_name,
                    clerk_user_id=current_user.clerk_user_id,
                    provider=provider,
                    reuse=False,
                    resume=True,
                    should_stop=lambda: task_manager.should_stop(task.id),
                    task_id=task.id,
                )
                note_content, _manifest = generate_chaptered_note(
                    resolved_folder,
                    selection.chapter_model,
                    language=note_language,
                    lecture_name=lecture_name,
                    clerk_user_id=current_user.clerk_user_id,
                    provider=chapter_config.endpoint_id,
                    reuse=False,
                    write_note=False,
                    should_stop=lambda: task_manager.should_stop(task.id),
                    task_id=task.id,
                    plan=plan,
                )
            elif generation_mode == "chaptered":
                note_content, _manifest = generate_chaptered_note(
                    resolved_folder,
                    model,
                    language=note_language,
                    lecture_name=get_lecture_name(resolved_folder),
                    clerk_user_id=current_user.clerk_user_id,
                    provider=provider_config.endpoint_id,
                    reuse=False,
                    write_note=False,
                    should_stop=lambda: task_manager.should_stop(task.id),
                    task_id=task.id,
                )
            else:
                note_content = generate_note_from_task(
                    task_folder=resolved_folder,
                    model=model,
                    max_tokens=max_tokens,
                    max_completion_tokens=max_completion_tokens,
                    provider=provider_config.endpoint_id,
                    clerk_user_id=current_user.clerk_user_id,
                    write_note=False,
                    task_id=task.id,
                )

            if note_content:
                note_path = os.path.join(resolved_folder, "note.md")
                try:
                    saved = generated_notes.save_generated_note(
                        username,
                        unique_id,
                        note_content,
                        base_version=base_version,
                        file_name="note.md",
                        language=note_language,
                    )
                    if generation_mode == "chaptered":
                        finish_generation(resolved_folder, _manifest.generation, task.id)
                    logger.info(
                        "Generated note saved",
                        extra={
                            "event_domain": "storage",
                            "event_action": "note_write",
                            "event_outcome": "success",
                            "fields": {"file_path": note_path},
                        },
                    )
                except NamedLockTimeout:
                    logger.warning(
                        "Generated note save timed out waiting for the note lock",
                        extra={
                            "event_domain": "storage",
                            "event_action": "note_write",
                            "event_outcome": "failure",
                            "fields": {"file_path": note_path},
                        },
                    )
                    _fail_generation_on_lock_timeout(task.id)
                    return
                except Exception:
                    logger.error(
                        "Generated note save failed",
                        exc_info=True,
                        extra={
                            "event_domain": "storage",
                            "event_action": "note_write",
                            "event_outcome": "failure",
                            "fields": {"file_path": note_path},
                        },
                    )
                    task_manager.update_task_status(
                        task.id,
                        TaskStatus.FAILED,
                        error_message="Failed to save note file",
                    )
                    return
                result = {
                    "message": generated_notes.KEPT_CURRENT_MESSAGE if saved.kept_current else "Note generated successfully",
                    "note_path": note_path,
                    "task_folder": resolved_folder,
                }
                if saved.kept_current:
                    result["kept_current"] = True
                task_manager.update_task_status(task.id, TaskStatus.COMPLETED, progress=100, result=result)
                logger.info(f"Note generation completed for task {task.id}")
            else:
                task_manager.update_task_status(
                    task.id,
                    TaskStatus.FAILED,
                    error_message="Note generation returned None",
                )
                logger.error(f"Note generation failed for task {task.id}: returned None")

        except Exception as e:
            capture_error(e, context="note-generation")
            logger.error(
                "Note generation failed",
                exc_info=True,
                extra={
                    "event_domain": "processing",
                    "event_action": "note_generate",
                    "event_outcome": "failure",
                },
            )
            task_manager.update_task_status(task.id, TaskStatus.FAILED, error_message=str(e))

    background_tasks.add_task(generate_note_task)

    return {
        "task_id": task.id,
        "status": "pending",
        "message": f"Note generation started for folder '{unique_id}'",
        "task_folder": resolved_folder,
    }


@router.post("/generate-html-note")
def generate_html_note_manually(
    background_tasks: BackgroundTasks,
    task_folder: str = Form(...),
    model: str = Form(...),
    language: str = Form("中文"),
    max_tokens: int = Form(128000),
    provider: str = Form(""),
    current_user: CurrentUser = Depends(get_current_user),
):
    """Manually generate HTML format note for a task folder using POML templates."""
    username = current_user.username
    provider = resolve_endpoint_for_dispatch(current_user.clerk_user_id, provider, model)
    validate_user_model_access(current_user.effective_role, model, "note_generation", provider)
    provider_config = gpt_handler.get_endpoint_config(current_user.clerk_user_id, provider, model)

    # Refuse new work while the balance is negative.
    check_negative_balance(current_user.clerk_user_id)

    resolved_folder = _resolve_live_note_folder(current_user, task_folder)

    unique_id = os.path.basename(resolved_folder)

    # Cancel any previous FAILED note tasks for this folder so they don't
    # persist in get_active_tasks() after the retry succeeds.
    task_manager.cancel_superseded_note_tasks(unique_id, current_user.clerk_user_id)

    base_version = note_base_version(username, unique_id)
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=model,
        original_filename=f"HTML Note generation for {unique_id}",
        clerk_user_id=current_user.clerk_user_id,
        short_id=unique_id,
        result={
            "note_selection": {"model": model, "provider": provider, "mode": "single"},
            "note_base_version": base_version,
        },
    )

    def generate_html_note_task():
        try:
            task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=10)

            lecture_name = get_lecture_name(resolved_folder)
            subtitle = (
                read_transcription_file(resolved_folder)
                or "no subtitle found, just use other information to generate note"
            )
            picture_info, frames_picture_info = read_picture_info_from_folder(resolved_folder)

            task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=30)

            html_content = generate_html_note_with_poml(
                lecture_name=lecture_name,
                subtitle=subtitle,
                model=model,
                provider=provider_config.endpoint_id,
                clerk_user_id=current_user.clerk_user_id,
                picture_info=picture_info,
                frames_picture_info=frames_picture_info,
                language=language,
                max_tokens=max_tokens,
                task_id=task.id,
                topic=load_topic(resolved_folder),
            )

            task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=90)

            if html_content:
                html_note_path = os.path.join(resolved_folder, "note.html")
                try:
                    saved = generated_notes.save_generated_note(
                        username,
                        unique_id,
                        html_content,
                        base_version=base_version,
                        file_name="note.html",
                        language=language,
                    )
                except NamedLockTimeout:
                    logger.warning(
                        "Generated HTML note save timed out waiting for the note lock",
                        extra={
                            "event_domain": "storage",
                            "event_action": "html_note_write",
                            "event_outcome": "failure",
                            "fields": {"file_path": html_note_path},
                        },
                    )
                    _fail_generation_on_lock_timeout(task.id)
                    return
                except Exception:
                    logger.error(
                        "Generated HTML note save failed",
                        exc_info=True,
                        extra={
                            "event_domain": "storage",
                            "event_action": "html_note_write",
                            "event_outcome": "failure",
                            "fields": {"file_path": html_note_path},
                        },
                    )
                    task_manager.update_task_status(
                        task.id,
                        TaskStatus.FAILED,
                        error_message="Failed to save HTML note file",
                    )
                    return
                result = {
                    "message": generated_notes.KEPT_CURRENT_MESSAGE if saved.kept_current else "HTML Note generated successfully",
                    "note_path": html_note_path,
                    "task_folder": resolved_folder,
                    "format": "html",
                }
                if saved.kept_current:
                    result["kept_current"] = True
                task_manager.update_task_status(task.id, TaskStatus.COMPLETED, progress=100, result=result)
            else:
                task_manager.update_task_status(
                    task.id,
                    TaskStatus.FAILED,
                    error_message="HTML note generation returned None",
                )

        except Exception as e:
            capture_error(e, context="html-note-generation")
            logger.error(
                "HTML note generation failed",
                exc_info=True,
                extra={
                    "event_domain": "processing",
                    "event_action": "html_note_generate",
                    "event_outcome": "failure",
                },
            )
            task_manager.update_task_status(task.id, TaskStatus.FAILED, error_message=str(e))

    background_tasks.add_task(generate_html_note_task)

    return {
        "task_id": task.id,
        "status": "pending",
        "message": f"HTML note generation started for folder '{unique_id}'",
        "task_folder": resolved_folder,
    }


@router.post("/generate-note-stream")
def generate_note_stream(
    task_folder: str = Form(...),
    model: str = Form(...),
    language: str | None = Form(None),
    max_tokens: int = Form(128000, ge=1000, le=200000),
    provider: str = Form(""),
    mode: str | None = Form(None),
    review_outline: bool = Form(False),
    chapter_model: str = Form(""),
    chapter_provider: str = Form(""),
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    Generate markdown note with streaming response.

    Uses Server-Sent Events (SSE) to stream note content as it's generated.
    This allows the frontend to display the note in real-time.

    ``mode`` is "single" or "chaptered"; an Endpoint source defaults to ``NOTE_GENERATION_MODE`` and an
    external Agent source defaults to "single". ``review_outline=true`` (chaptered
    mode only; absent means generate the whole note) stops after the outline: the stream ends with
    ``outline_review`` and the task waits as ``awaiting_outline_review`` until
    ``POST /notes/{task_folder}/outline-review`` submits the reviewed outline. An external Agent source
    (``provider=agent:<id>``) produces the outline in chaptered mode and requires ``chapter_model`` with
    ``chapter_provider`` selecting the Endpoint that writes the chapters; single mode runs directly on
    the Agent source.

    SSE Event Types (both modes):
    - start: Generation started, includes task_id
    - done: Generation complete, includes final note_path and processed content
    - error: Error occurred

    Single mode adds ``content`` (note content chunk). Chaptered mode adds ``outline``,
    ``chapter_text`` (full draft snapshot of one chapter), ``chapter_done`` and ``stage``
    (``merge`` / ``repair``); see ``streaming.generate_chaptered_note_stream_sse``.
    """
    username = current_user.username
    selection = resolve_note_generation_selection(
        current_user, provider, model, mode, chapter_model, chapter_provider
    )
    provider = selection.provider
    generation_mode = selection.mode
    resolved_chapter_model = selection.chapter_model
    resolved_chapter_provider = selection.chapter_provider
    if resolved_chapter_model:
        _require_chapter_endpoint(current_user, resolved_chapter_model, resolved_chapter_provider)

    # Refuse new work while the balance is negative.
    check_negative_balance(current_user.clerk_user_id)

    resolved_folder = _resolve_live_note_folder(current_user, task_folder)

    logger.info(f"Streaming note generation requested for folder: {resolved_folder}")
    logger.info(f"Provider: {provider}, Model: {model}")

    unique_id = os.path.basename(resolved_folder)
    if not language:
        language = resume_language(resolved_folder, current_user.clerk_user_id) if generation_mode == "chaptered" else "中文"

    # Cancel any previous FAILED note tasks for this folder so they don't
    # persist in get_active_tasks() after the retry succeeds.
    task_manager.cancel_superseded_note_tasks(unique_id, current_user.clerk_user_id)

    # Create a task to track progress
    base_version = note_base_version(username, unique_id)
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=model,
        original_filename=f"Streaming Note generation for {unique_id}",
        clerk_user_id=current_user.clerk_user_id,
        short_id=unique_id,
        result={"note_base_version": base_version},
    )
    selections = {
        "note_selection": {"model": model, "provider": provider, "mode": generation_mode}
    }
    if resolved_chapter_model:
        # The knowledge scan follows the source that writes the chapters.
        selections["chapter_selection"] = {"model": resolved_chapter_model, "provider": resolved_chapter_provider}
    task_manager.update_task_status(
        task.id,
        TaskStatus.PROCESSING,
        progress=5,
        result=selections,
    )

    headers = {
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Task-Id": task.id,
        "X-Task-Folder": unique_id,
    }
    if generation_mode == "chaptered":
        events = generate_chaptered_note_stream_sse(
            task_folder=resolved_folder,
            model=model,
            language=language,
            provider=provider,
            task_id=task.id,
            username=username,
            clerk_user_id=current_user.clerk_user_id,
            review_outline=review_outline,
            chapter_model=resolved_chapter_model or None,
            chapter_provider=resolved_chapter_provider or None,
            base_version=base_version,
        )
    else:
        events = generate_note_stream_sse(
            task_folder=resolved_folder,
            model=model,
            language=language,
            max_tokens=max_tokens,
            provider=provider,
            task_id=task.id,
            username=username,
            clerk_user_id=current_user.clerk_user_id,
            base_version=base_version,
        )
    return SyncStreamingResponse(
        events, media_type="text/event-stream", headers=headers, finish_on_disconnect=True
    )


def _waiting_review_task(clerk_user_id: str, short_id: str):
    """The user's newest note task of this folder paused for outline review, or ``None``."""
    waiting = [
        task
        for task in task_manager.get_active_tasks(clerk_user_id).values()
        if task.type == TaskType.NOTE_GENERATION
        and task.short_id == short_id
        and task.status == TaskStatus.AWAITING_OUTLINE_REVIEW
    ]
    return max(waiting, key=lambda task: task.created_at, default=None)


def _awaiting_review_task(task_folder: str, task_id: str, current_user: CurrentUser):
    """Resolve the folder and the user's waiting note task; 404 for another task or 409 when not waiting."""
    resolved_folder = resolve_task_folder_or_raise(current_user.username, task_folder)
    short_id = os.path.basename(resolved_folder)
    task = task_manager.get_task(task_id)
    if (
        not task
        or task.clerk_user_id != current_user.clerk_user_id
        or task.type != TaskType.NOTE_GENERATION
        or task.short_id != short_id
    ):
        raise HTTPException(status_code=404, detail="Task not found")
    if task.status != TaskStatus.AWAITING_OUTLINE_REVIEW:
        raise HTTPException(status_code=409, detail="This note generation is not waiting for outline review")
    return resolved_folder, short_id, task


def _outline_review_target(
    current_user: CurrentUser, task, model: str, provider: str
) -> tuple[str, str, str, dict]:
    """Resolve the chapter Endpoint and the outline source that produced the waiting outline."""
    saved = dict((task.result or {}).get("outline_review") or {})
    saved_provider = saved.get("provider") or ""
    model = model.strip()
    if model and not provider.strip():
        raise HTTPException(status_code=422, detail="Choose both a chapter model and an endpoint")
    if agent_provider_id(saved_provider) is not None:
        if not model:
            model = saved.get("chapter_model") or ""
            provider = saved.get("chapter_provider") or ""
        model, provider = _resolve_chapter_target(current_user, model, provider)
        saved.update(chapter_model=model, chapter_provider=provider)
        return model, provider, saved_provider, saved

    if not model:
        model, provider = task.model, saved_provider
    provider = resolve_endpoint_for_dispatch(
        current_user.clerk_user_id, provider, model, needs=Capability.TOOLS
    )
    validate_user_model_access(current_user.effective_role, model, "note_generation", provider)
    saved["provider"] = provider
    return model, provider, provider, saved


@router.get("/notes/{task_folder}/outline-review")
def get_outline_review(task_folder: str, current_user: CurrentUser = Depends(get_current_user)):
    """The outline a note generation of this task is waiting on (``generate-note-stream`` with ``review_outline``).

    Returns ``{task_id, task_folder, outline}``; 404 when no generation of the folder waits for review.
    """
    resolved_folder = resolve_task_folder_or_raise(current_user.username, task_folder)
    short_id = os.path.basename(resolved_folder)
    task = _waiting_review_task(current_user.clerk_user_id, short_id)
    if task is None:
        raise HTTPException(status_code=404, detail="No note generation is waiting for outline review")
    try:
        outline = load_outline(resolved_folder)
    except OutlineMissing as exc:
        raise HTTPException(status_code=404, detail="The outline of this note generation is missing") from exc
    fallback = load_outline_fallback(resolved_folder)
    return {
        "task_id": task.id,
        "task_folder": short_id,
        "outline": outline.model_dump(mode="json"),
        "fallback": fallback.model_dump(mode="json") if fallback else None,
    }


@router.post("/notes/{task_folder}/outline-review")
def submit_outline_review(
    task_folder: str,
    task_id: str = Form(..., max_length=128),
    outline: str = Form(..., max_length=2_000_000),
    model: str = Form(""),
    provider: str = Form(""),
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    Submit the reviewed outline of a paused chaptered note generation and generate the chapters from it.

    ``outline`` is the ``Outline`` JSON from ``GET /notes/{task_folder}/outline-review`` with the user's edits
    (see ``chaptered.outline.normalize_edited_outline`` for the rules); an invalid outline is 422 and the task
    keeps waiting. The task moves to ``processing`` in one atomic step, so a second submit, a cancelled or a
    deleted task is 409 and starts nothing. The response is the chaptered note SSE stream
    (``start``, ``outline``, chapter events, ``done``), see ``generate-note-stream``.
    """
    resolved_folder, short_id, task = _awaiting_review_task(task_folder, task_id, current_user)
    base_version = (task.result or {}).get("note_base_version")
    if base_version is None:
        base_version = note_base_version(current_user.username, short_id)
    model, provider, outline_provider, saved = _outline_review_target(current_user, task, model, provider)
    try:
        source_index = build_source_index(resolved_folder)
        reviewed = normalize_edited_outline(Outline.model_validate_json(outline), source_index)
    except OutlineEditError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail="The outline is not a valid outline document") from exc

    _require_chapter_endpoint(current_user, model, provider)
    check_negative_balance(current_user.clerk_user_id)
    language = saved.get("language") or "中文"
    plan = plan_reviewed_outline(
        resolved_folder,
        reviewed,
        model=task.model if agent_provider_id(outline_provider) is not None else model,
        provider=outline_provider,
        language=language,
        lecture_name=get_lecture_name(resolved_folder),
        index=source_index,
    )
    original_result = task.result or {}
    generation_mode = saved_note_mode(task.result) or "chaptered"
    if not task_manager.transition_task(
        task.id,
        TaskStatus.AWAITING_OUTLINE_REVIEW,
        TaskStatus.PROCESSING,
        progress=25,
        current_step="chapters",
        model=model,
        result={
            "note_selection": {"model": model, "provider": provider, "mode": generation_mode},
            "outline_review": saved,
        },
    ):
        raise HTTPException(status_code=409, detail="This note generation was already resumed, cancelled or deleted")
    try:
        plan = replace(plan, generation=begin_generation(resolved_folder, task.id, language, model, reviewed=True))
        replace_outline_files(resolved_folder, plan)
    except Exception as exc:
        if plan.generation:
            try:
                pause_generation(resolved_folder, plan.generation)
            except Exception:
                logger.warning("Could not pause generation for task %s", task.id, exc_info=True)
        logger.error("Failed to save reviewed outline", exc_info=True)
        task_manager.transition_task(
            task.id,
            TaskStatus.PROCESSING,
            TaskStatus.AWAITING_OUTLINE_REVIEW,
            progress=20,
            current_step="outline_review",
            model=task.model,
            result={
                "note_selection": original_result.get("note_selection"),
                "outline_review": original_result.get("outline_review"),
            },
        )
        raise HTTPException(
            status_code=503,
            detail="Failed to save the reviewed outline. Please try again.",
            headers={"Retry-After": "1"},
        ) from exc

    logger.info(f"Reviewed outline accepted for folder: {resolved_folder}, task: {task.id}")
    return SyncStreamingResponse(
        generate_chaptered_note_stream_sse(
            task_folder=resolved_folder,
            model=model,
            language=language,
            provider=provider,
            task_id=task.id,
            username=current_user.username,
            clerk_user_id=current_user.clerk_user_id,
            plan=plan,
            base_version=base_version,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Task-Id": task.id,
            "X-Task-Folder": short_id,
        },
        finish_on_disconnect=True,
    )


@router.post("/generate-note-stream/notes/{task_folder}/outline-review/retry")
def retry_outline_review(
    task_folder: str,
    task_id: str = Form(..., max_length=128),
    model: str = Form(""),
    provider: str = Form(""),
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    Ask the model to regenerate the outline of a task waiting at ``awaiting_outline_review``.

    The task keeps waiting while the model runs, so a refresh or another tab can still review it.
    A model-made outline replaces ``note_parts/outline.json`` and clears the fallback marker; the stream
    ends with ``outline_review`` carrying the new outline and ``fallback: null``. A repeated deterministic
    split (``error`` with ``code="outline_fallback"``) or a model error leaves the current outline in place.
    """
    resolved_folder, short_id, task = _awaiting_review_task(task_folder, task_id, current_user)
    model, provider, outline_provider, saved = _outline_review_target(current_user, task, model, provider)
    check_negative_balance(current_user.clerk_user_id)
    cancelled = threading.Event()
    return SyncStreamingResponse(
        retry_outline_review_stream_sse(
            task_folder=resolved_folder,
            model=task.model if agent_provider_id(outline_provider) is not None else model,
            review_result={
                "outline_review": saved,
                "note_selection": {
                    "model": model,
                    "provider": provider,
                    "mode": saved_note_mode(task.result) or "chaptered",
                },
            },
            language=saved.get("language") or "中文",
            provider=outline_provider,
            task_id=task.id,
            username=current_user.username,
            clerk_user_id=current_user.clerk_user_id,
            cancelled=cancelled,
        ),
        on_disconnect=cancelled.set,
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Task-Id": task.id,
            "X-Task-Folder": short_id,
        },
    )


@router.post("/generate-note-stream-v2")
def generate_note_stream_v2(
    task_folder: str = Form(...),
    model: str = Form(...),
    language: str = Form("中文"),
    max_tokens: int = Form(128000, ge=1000, le=200000),
    provider: str = Form(""),
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    Generate markdown note with chunk-based streaming response (v2).

    Uses Server-Sent Events (SSE) with chunk semantics. Content is generated
    via streaming, then split into sections (chunks) by headers.

    SSE Event Types:
    - start: Generation started, includes task_id
    - chunk_start: A new chunk/section begins (chunk_index, total_chunks, title)
    - chunk_content: Content for a chunk
    - chunk_done: A chunk is complete (chunk_index, progress)
    - done: All chunks complete, includes final_content and total_chunks
    - error: Error occurred
    """
    username = current_user.username
    provider = resolve_endpoint_for_dispatch(current_user.clerk_user_id, provider, model)
    validate_user_model_access(current_user.effective_role, model, "note_generation", provider)

    check_negative_balance(current_user.clerk_user_id)

    resolved_folder = _resolve_live_note_folder(current_user, task_folder)

    logger.info(f"Streaming v2 note generation requested for folder: {resolved_folder}")
    logger.info(f"Provider: {provider}, Model: {model}")

    unique_id = os.path.basename(resolved_folder)

    # Cancel any previous FAILED note tasks for this folder so they don't
    # persist in get_active_tasks() after the retry succeeds.
    task_manager.cancel_superseded_note_tasks(unique_id, current_user.clerk_user_id)

    base_version = note_base_version(username, unique_id)
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=model,
        original_filename=f"Streaming v2 Note generation for {unique_id}",
        clerk_user_id=current_user.clerk_user_id,
        short_id=unique_id,
        result={"note_base_version": base_version},
    )
    task_manager.update_task_status(
        task.id,
        TaskStatus.PROCESSING,
        progress=5,
        result={"note_selection": {"model": model, "provider": provider, "mode": "single"}},
    )

    return StreamingResponse(
        generate_note_stream_v2_sse(
            task_folder=resolved_folder,
            model=model,
            language=language,
            max_tokens=max_tokens,
            provider=provider,
            task_id=task.id,
            username=username,
            clerk_user_id=current_user.clerk_user_id,
            base_version=base_version,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Task-Id": task.id,
            "X-Task-Folder": unique_id,
        },
    )


@router.post("/notes/{task_folder}/chapters/regenerate")
def regenerate_note_chapter(
    task_folder: str,
    chapter_title: str = Form(""),
    chapter_index: int | None = Form(None, ge=1),
    headings: str = Form("", max_length=200_000),
    model: str | None = Form(None),
    language: str | None = Form(None),
    provider: str = Form(""),
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    Regenerate one chapter of a chaptered note with a streaming response.

    ``headings`` is the editor's top-level H2 texts as a JSON string array in document order;
    ``chapter_index`` is the 1-based position of the clicked H2 there. The clicked heading resolves
    to one outline chapter only through a unique title or saved H2 match, or through its position
    between anchored headings backed by the saved note body; anything uncertain is 404 before any
    model call.
    ``model`` defaults to the note's chapter model from ``note_parts/run.json``, else
    ``claude-opus-5-5``; ``language`` defaults to the note language recorded there, else ``中文``;
    ``provider`` defaults to the Endpoint recorded by the newest writer task that used ``model``,
    and with no such record the default Endpoint for ``model`` resolves.
    ``note.md`` is unchanged: the editor replaces the section with ``done.markdown`` and autosaves.

    Returns 409 when the note has no ``note_parts/outline.json`` (generated in single mode), 422 when
    ``headings`` is not a JSON array of strings, 404 when the heading matches no chapter, and 503
    when the note lock is busy. Headers ``X-Task-Id``, ``X-Task-Folder`` and ``X-Chapter-Id`` identify
    the rewrite, note and chapter. The stream creates the note step on first iteration and emits
    ``start`` (``task_id``, ``chapter_id``, ``title``, ``max_chars``), ``chapter_text``, ``chapter_done``
    and ``done`` (``chapter_id``, ``title``, ``markdown``) or ``error`` (``message``).
    """
    resolved_folder = resolve_task_folder_or_raise(current_user.username, task_folder)
    try:
        outline = load_outline(resolved_folder)
    except OutlineMissing as exc:
        raise HTTPException(
            status_code=409,
            detail="This note was not generated chapter by chapter, so its chapters cannot be regenerated "
            "individually. Regenerate the whole note instead.",
        ) from exc
    parsed_headings = _parse_chapter_headings(headings)
    short_id = os.path.basename(resolved_folder)
    current_note = _read_current_note(current_user.username, short_id)
    try:
        chapter = resolve_chapter(
            outline,
            resolved_folder,
            chapter_title,
            chapter_index,
            parsed_headings,
            note_markdown=current_note.content if current_note is not None else None,
        )
    except ChapterNotFound as exc:
        raise HTTPException(
            status_code=404,
            detail="This heading does not match a generated chapter of this note, so nothing was regenerated.",
        ) from exc

    model = model or saved_writer_model(resolved_folder)
    language = language or saved_language(resolved_folder)
    provider = provider.strip()
    if not provider:
        provider = next(
            (
                saved_source
                for saved_model, saved_source in saved_writer_selections(short_id, current_user.clerk_user_id)
                if saved_model == model and agent_provider_id(saved_source) is None
            ),
            "",
        )
    provider = resolve_endpoint_for_dispatch(
        current_user.clerk_user_id, provider, model, needs=Capability.TOOLS
    )
    validate_user_model_access(current_user.effective_role, model, "note_generation", provider)
    check_negative_balance(current_user.clerk_user_id)
    logger.info(f"Chapter {chapter.id} regeneration requested for folder: {resolved_folder}, model: {model}")

    task_id = str(uuid.uuid4())
    cancelled = threading.Event()
    return SyncStreamingResponse(
        regenerate_chapter_stream_sse(
            task_folder=resolved_folder,
            task_id=task_id,
            outline=outline,
            chapter=chapter,
            model=model,
            language=language,
            provider=provider,
            clerk_user_id=current_user.clerk_user_id,
            cancelled=cancelled,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Task-Id": task_id,
            "X-Task-Folder": short_id,
            "X-Chapter-Id": str(chapter.id),
        },
        on_disconnect=cancelled.set,
    )


def _clear_source_change_or_log(
    current_user: CurrentUser,
    task_folder: str,
    *,
    phase: str,
    expected_changed_at: str | None | object,
) -> bool:
    try:
        if expected_changed_at is _UNOBSERVED_CHANGED_AT:
            source_materials.clear_source_change(current_user, task_folder)
        else:
            source_materials.clear_source_change(
                current_user,
                task_folder,
                expected_changed_at=expected_changed_at,
            )
        return True
    except Exception:
        logger.warning(
            "Failed to clear source-change state for %s while %s",
            task_folder,
            phase,
            exc_info=True,
        )
        return False


def _read_source_change_or_log(
    current_user: CurrentUser,
    task_folder: str,
    *,
    phase: str,
) -> dict[str, Any] | None:
    try:
        return source_materials.get_source_change(current_user, task_folder)
    except Exception:
        logger.warning(
            "Failed to read source-change state for %s while %s",
            task_folder,
            phase,
            exc_info=True,
        )
        return None


def _on_regeneration_started(
    current_user: CurrentUser,
    task_folder: str,
) -> tuple[bool, str | None | object]:
    """Clear the note's pending source-change prompt once the regeneration task exists.

    The route observes the current ``changed_at`` and passes it to the lock-held compare-and-clear,
    so a source change recorded between the read and the clear stays pending. When the initial
    read fails, the clear runs unconditionally under the folder lock. A read or clear failure is
    logged and does not block the regeneration; the route retries once on done with the same
    observation.
    """
    state = _read_source_change_or_log(current_user, task_folder, phase="starting regeneration")
    changed_at: str | None | object = state.get("changed_at") if state is not None else _UNOBSERVED_CHANGED_AT
    cleared = _clear_source_change_or_log(
        current_user,
        task_folder,
        phase="starting regeneration",
        expected_changed_at=changed_at,
    )
    return cleared, changed_at


def _retry_source_change_clear(
    current_user: CurrentUser,
    task_folder: str,
    changed_at: str | None | object,
) -> None:
    _clear_source_change_or_log(
        current_user,
        task_folder,
        phase="regeneration completed",
        expected_changed_at=changed_at,
    )


def _load_regenerate_context(current_user: CurrentUser, resolved_folder: str) -> RegenerationContext:
    try:
        return load_regeneration_context(resolved_folder, current_user.clerk_user_id, current_user.username)
    except NoteMissing as exc:
        raise HTTPException(status_code=404, detail="This task has no note to regenerate") from exc
    except OutlineUnreadable as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get("/notes/{task_folder}/regenerate")
def get_note_regenerate_steps(
    task_folder: str,
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    Every pipeline step of an existing note with its Keep / Regenerate availability.

    Returns ``{task_folder, mode, note_model, language, writer, steps}``; ``writer`` is the
    model and source of the newest task that wrote the note, or null when no writer task
    recorded them. Each step carries ``reads`` (``slides`` / ``media``), ``depends_on`` and its
    default ``model``. Steps are the note's source parses (slides, transcript, screenshots)
    followed by note generation (outline, each chapter and repair, or the single-mode note).
    404 when the folder has no note.
    """
    resolved_folder = resolve_task_folder_or_raise(current_user.username, task_folder)
    if os.path.basename(resolved_folder) in paper_document_ids(current_user.username):
        raise HTTPException(status_code=404, detail="Note not found")
    return _load_regenerate_context(current_user, resolved_folder).catalog


def _resolve_regeneration_models(
    user: CurrentUser, context: RegenerationContext, plan: RegeneratePlan, model: str, provider: str
) -> str:
    """Check the actual targets of selected steps before any purpose-specific role checks."""
    provider = canonical_endpoint_id(provider)
    steps = {step.id: step for step in context.catalog.steps}
    targets: dict[tuple[str, str, Capability], set[str]] = {}
    for choice in plan.steps:
        step = steps[choice.id]
        purpose = step.model_purpose
        if choice.action == RegenerateStepAction.keep or not purpose:
            continue
        if purpose == "note_generation":
            if not model:
                raise HTTPException(status_code=422, detail="Choose a note generation model")
            needs = (
                Capability.TOOLS if step.kind in ("outline", "chapter", "repair") else Capability.CHAT
            )
            target = (provider, model, needs)
        else:
            source = context.slides if purpose == "slide_parsing" else context.recording
            source.model = choice.model or source.model
            source.provider = canonical_endpoint_id(choice.provider or source.provider or provider)
            if not source.model:
                raise HTTPException(status_code=422, detail=f"Step {step.id} has no parsing model configured")
            target = (source.provider, source.model, Capability.VISION)
        targets.setdefault(target, set()).add(purpose)

    resolved: dict[tuple[str, str, Capability], str] = {}
    for endpoint, selected, needs in targets:
        resolved[(endpoint, selected, needs)] = resolve_endpoint_for_dispatch(
            user.clerk_user_id, endpoint, selected, needs=needs
        )
    for (endpoint, selected, needs), purposes in targets.items():
        resolved_endpoint = resolved[(endpoint, selected, needs)]
        for purpose in purposes:
            validate_user_model_access(
                user.effective_role, selected, purpose, resolved_endpoint
            )
            if purpose != "note_generation":
                source = context.slides if purpose == "slide_parsing" else context.recording
                source.provider = resolved_endpoint
    resolved_by_endpoint = {
        endpoint: value for (endpoint, _, _), value in resolved.items()
    }
    if not targets or (not provider and provider not in resolved_by_endpoint):
        return resolve_endpoint_for_dispatch(user.clerk_user_id, provider, None)
    return resolved_by_endpoint.get(provider, provider)


@router.post("/generate-note-stream/notes/{task_folder}/regenerate")
def regenerate_note_stepwise(
    task_folder: str,
    plan: str = Form(..., max_length=200_000),
    model: str = Form(""),
    language: str | None = Form(None, max_length=32),
    provider: str = Form(""),
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    Regenerate only the steps selected in ``plan`` and keep the rest, streaming progress.

    ``plan`` is ``RegeneratePlan`` JSON: ``{"steps": [{"id": "slides", "action": "regenerate"},
    ...]}`` over the catalog from ``GET /notes/{task_folder}/regenerate``. Unknown, duplicated,
    missing or impossible step choices are 422. Kept steps run nothing and cost nothing; the
    model gateway meters each call of the selected steps.
    A second submit while this note has an active task is 409 and starts nothing.

    SSE events: ``start``; per step ``step_start`` / ``step_progress`` / ``step_done`` (status
    ``kept``, ``done`` or ``skipped``); the chaptered ``outline`` / ``chapter_text`` /
    ``chapter_done`` / ``stage`` events (or single-mode ``content``) for steps that ran;
    ``done`` with ``final_content`` and ``updated``; ``error`` with ``step_id`` and
    ``step_title`` naming the failed step. A failed step leaves the previous ``note.md`` intact.
    """
    username = current_user.username
    resolved_folder = resolve_task_folder_or_raise(username, task_folder)
    short_id = os.path.basename(resolved_folder)
    if short_id in paper_document_ids(username):
        raise HTTPException(status_code=404, detail="Note not found")

    context = _load_regenerate_context(current_user, resolved_folder)
    try:
        parsed = RegeneratePlan.model_validate_json(plan)
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail="The regenerate plan is not valid") from exc
    try:
        validate_plan(parsed, context.catalog.steps)
    except PlanValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    provider = _resolve_regeneration_models(current_user, context, parsed, model, provider)
    regenerating = {
        choice.id for choice in parsed.steps if choice.action == RegenerateStepAction.regenerate
    }
    steps_by_id = {step.id: step for step in context.catalog.steps}
    writes_note = any(
        choice.action == RegenerateStepAction.regenerate
        and steps_by_id[choice.id].model_purpose == "note_generation"
        for choice in parsed.steps
    )
    check_negative_balance(current_user.clerk_user_id)
    transcription = None
    if "transcript" in regenerating and not context.recording.subtitle_key:
        transcription = require_transcription(current_user.clerk_user_id)
    if "transcript" in regenerating:
        context.recording.spec = context.recording.spec.model_copy(update={"transcription": transcription})
    language = language or context.catalog.language

    blocking_types = {
        TaskType.NOTE_GENERATION,
        TaskType.SLIDES,
        TaskType.RECORDING,
        TaskType.NOTE_ENRICHMENT,
        TaskType.NOTE_STEP,
    }
    task_id = str(uuid.uuid4())
    submitted = False
    base_version = 0
    try:
        # Read before the regenerate lock: a nested note lock stays open until this transaction ends,
        # which would block a concurrent note read while this request waits for the folder lock.
        base_version = note_base_version(username, short_id)
        with named_lock(f"note-regenerate:{current_user.clerk_user_id}:{short_id}", timeout=5):
            for in_flight in task_manager.get_incomplete_tasks_by_folder(short_id, current_user.clerk_user_id):
                settle_lost_run(in_flight)
            stepwise_idle = timedelta(seconds=stepwise_pipeline._RUN_TIMEOUT_SECONDS) + _STEPWISE_TASK_IDLE_GRACE
            for stale in task_manager.get_incomplete_tasks_by_folder(
                short_id,
                current_user.clerk_user_id,
                task_types=[TaskType.NOTE_GENERATION],
            ):
                if (
                    stale.status in (TaskStatus.PENDING, TaskStatus.PROCESSING)
                    and isinstance(stale.result, dict)
                    and "regenerate" in stale.result
                ):
                    task_manager.expire_task(
                        stale.id,
                        idle=stepwise_idle,
                        error_message=_STEPWISE_TASK_TIMED_OUT_MESSAGE,
                    )
            active = [
                task
                for task in task_manager.get_active_tasks(current_user.clerk_user_id).values()
                if task.short_id == short_id
                and task.type in blocking_types
                and task.status in ACTIVE_STATUSES
                and not (
                    task.type == TaskType.NOTE_GENERATION
                    and task.status == TaskStatus.AWAITING_OUTLINE_REVIEW
                )
            ]
            if active:
                raise HTTPException(status_code=409, detail="A regeneration of this note is already running")
            task_manager.cancel_superseded_note_tasks(short_id, current_user.clerk_user_id)
            regenerate_result: dict[str, Any] = {
                "note_base_version": base_version,
                "regenerate": {
                    "model": model,
                    "language": language,
                    "provider": provider,
                    "plan": parsed.model_dump(mode="json"),
                    "transcription": transcription.to_dict() if transcription is not None else None,
                },
            }
            if writes_note:
                regenerate_result["note_selection"] = {
                    "model": model,
                    "provider": provider,
                    "mode": context.catalog.mode,
                }
            submitted = True
            task_manager.create_task(
                task_type=TaskType.NOTE_GENERATION,
                model=model,
                original_filename=f"Stepwise regeneration for {short_id}",
                clerk_user_id=current_user.clerk_user_id,
                short_id=short_id,
                task_id=task_id,
                result=regenerate_result,
            )
            task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=1)
            source_change_cleared, source_change_changed_at = _on_regeneration_started(current_user, short_id)
    except Exception as exc:
        # No stream will run this task, so it must not block the next submission. Leaving the lock can
        # fail as well, after the row is already processing.
        if submitted:
            _fail_unstarted_regeneration(task_id)
        if isinstance(exc, NamedLockTimeout):
            raise HTTPException(
                status_code=409, detail="A regeneration of this note is already running"
            ) from exc
        raise

    logger.info(
        f"Stepwise regeneration started for folder: {resolved_folder}, model: {model}, "
        f"steps: {', '.join(sorted(regenerating))}"
    )
    retry_source_change = (
        None
        if source_change_cleared
        else lambda: _retry_source_change_clear(current_user, short_id, source_change_changed_at)
    )
    cancelled = threading.Event()
    return SyncStreamingResponse(
        generate_stepwise_note_stream_sse(
            task_folder=resolved_folder,
            context=context,
            plan=parsed,
            model=model,
            language=language,
            provider=provider,
            task_id=task_id,
            username=username,
            clerk_user_id=current_user.clerk_user_id,
            on_done=retry_source_change,
            cancelled=cancelled,
            base_version=base_version,
        ),
        on_disconnect=cancelled.set,
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Task-Id": task_id,
            "X-Task-Folder": short_id,
        },
    )


@router.post("/notes/{task_folder}/enrich")
def enrich_note_with_recording(
    task_folder: str,
    model: str | None = Form(None),
    language: str | None = Form(None, max_length=32),
    provider: str = Form(""),
    recording_task_id: str | None = Form(None, max_length=128),
    force: bool = Form(False),
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    Enrich an existing note with what the lecturer said in its recording (``note_enrichment`` job).

    Attach the recording first through ``POST /recording`` with this ``task_folder``; this route
    returns 409 while the task has no transcript, when the note was already enriched with the same
    transcript (unless ``force``), or while another enrichment of the task is running. ``model``
    defaults to the note's chapter model from ``note_parts/run.json``, else ``claude-opus-5-5``;
    ``language`` defaults to the note's language. Poll ``GET /task/{task_id}`` for progress.
    """
    short_id = task_folder.strip()
    try:
        job = execute_operation(
            "job.start",
            {
                "operation": "note.enrich",
                "input": {
                    "task_id": short_id,
                    "model": model,
                    "language": language,
                    "provider": provider,
                    "recording_task_id": recording_task_id,
                    "force": force,
                },
            },
            OperationCaller.session(current_user),
        )
    except OperationError as exc:
        if exc.status_code == 404:
            # The REST contract includes the resolved path for a missing folder.
            resolve_task_folder_or_raise(current_user.username, task_folder)
        raise
    return {
        "task_id": job.job_id,
        "task_folder": short_id,
        "status": job.status,
        "message": f"Note enrichment started for folder '{short_id}'",
    }
