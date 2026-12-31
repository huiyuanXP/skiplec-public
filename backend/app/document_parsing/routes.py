"""
Document parsing API endpoints for processing slides and recordings.

Handles file upload, task creation, cancellation, and retry operations.
Sub-routers handle upload and task management endpoints; this module
contains the combined slides-and-recording endpoint and aggregates all
sub-routers into a single router for registration in main.py.
"""

import os
from dataclasses import replace
from typing import Any

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    HTTPException,
    UploadFile,
)

from app.auth.dependencies import CurrentUser, get_current_user
from app.core.celery_app import celery_app  # noqa: F401 - compatibility for existing tests
from app.document_parsing.execution import dispatch_combined_workflow
from app.document_parsing.helpers import (
    check_negative_balance,
    create_task_identifier,
    parse_selected_sources,
    parse_similarity_threshold,
    resolve_note_generation_selection,
    validate_user_model_access,
)
from app.document_parsing.note_routes import note_base_version
from app.document_parsing.presigned_upload import router as presigned_upload_router
from app.document_parsing.screenshot_pipeline import ScreenshotSpec
from app.document_parsing.task_routes import router as task_router
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import (
    RECORDING_SOURCES,
    SOURCE_SCREENSHOT,
    SOURCE_TRANSCRIPT,
    RecordingSpec,
    SlidesSpec,
)
from app.document_parsing.upload_routes import _create_pdf_manifest, _register_uploaded_sources
from app.document_parsing.upload_routes import router as upload_router
from app.gateway.capabilities import Capability
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.note_generation.topic import save_topic
from app.notes.placement import save_initial_placement
from app.shared.file_saver import cleanup_temp_file, save_file
from app.shared.logger import get_logger
from app.shared.user_paths import resolve_user_task_folder
from app.transcription.stt_service import require_transcription

logger = get_logger(__name__)
router = APIRouter()

# Include sub-routers
router.include_router(upload_router)
router.include_router(task_router)
router.include_router(presigned_upload_router)


@router.post("/slides-and-recording")
def parse_slides_and_recording(
    background_tasks: BackgroundTasks,
    slides_files: list[UploadFile] = File(...),
    recording_file: UploadFile = File(...),
    model: str = Form(...),
    slides_model: str | None = Form(None),
    recording_model: str | None = Form(None),
    note_model: str | None = Form(None),
    provider: str = Form(""),
    mode: str | None = Form(None),
    chapter_model: str = Form(""),
    chapter_provider: str = Form(""),
    language: str = Form("中文"),
    subtitle_file: UploadFile | None = File(None),
    similarity_threshold: str | None = Form(None),
    selected_sources: str | None = Form(None),
    task_name: str | None = Form(None),  # noqa: ARG001 - kept for API compatibility
    topic: str | None = Form(None),
    folder_id: str | None = Form(None),
    course_id: str | None = Form(None),
    current_user: CurrentUser = Depends(get_current_user),
):
    """Parse slides and recording together - starts background tasks."""
    task_identifier = create_task_identifier()
    username = current_user.username
    clerk_user_id = current_user.clerk_user_id

    # Validate request parameters before anything is stored.
    recording_sources = parse_selected_sources(
        selected_sources,
        allowed_sources={SOURCE_SCREENSHOT, SOURCE_TRANSCRIPT},
        default_sources=list(RECORDING_SOURCES),
        empty_error="At least one recording source must be selected",
    )
    threshold = parse_similarity_threshold(similarity_threshold)
    slides_spec = SlidesSpec(similarity_threshold=threshold)
    recording_spec = RecordingSpec(
        sources=tuple(recording_sources),
        screenshot=ScreenshotSpec(similarity_threshold=threshold),
    )
    if subtitle_file and not recording_spec.transcript_enabled:
        raise HTTPException(status_code=400, detail="Subtitle upload requires transcript source to be selected")

    effective_slides_model = slides_model or model
    effective_recording_model = recording_model or model
    effective_note_model = note_model or model
    role = current_user.effective_role
    requested_provider = provider
    provider = resolve_endpoint_for_dispatch(
        clerk_user_id, requested_provider, effective_slides_model, needs=Capability.VISION
    )
    validate_user_model_access(role, effective_slides_model, "slide_parsing", provider)
    if recording_spec.screenshot_enabled:
        recording_provider = resolve_endpoint_for_dispatch(
            clerk_user_id, requested_provider, effective_recording_model, needs=Capability.VISION
        )
        validate_user_model_access(
            role, effective_recording_model, "lecture_parsing", recording_provider
        )
    note_selection = resolve_note_generation_selection(
        current_user,
        requested_provider,
        effective_note_model,
        mode,
        chapter_model,
        chapter_provider,
    )
    note_provider = note_selection.provider
    transcription = None
    if SOURCE_TRANSCRIPT in recording_sources and not subtitle_file:
        transcription = require_transcription(clerk_user_id)
    if transcription is not None:
        recording_spec = replace(recording_spec, transcription=transcription)

    note_base = note_base_version(username, task_identifier)

    # Track all temp files for cleanup on early failure
    saved_slides_info = []
    recording_save_result = None
    subtitle_save_result = None

    try:
        # Save slides files
        for slide_file in slides_files:
            save_result = save_file(
                slide_file,
                custom_filename=slide_file.filename,
                subdir=f"task/{task_identifier}",
                user=username,
            )
            saved_slides_info.append(save_result)

        slides_original_filenames = [info["original_filename"] for info in saved_slides_info]

        # Block parse when balance is already negative
        check_negative_balance(clerk_user_id)

        # Save recording file
        recording_save_result = save_file(
            recording_file,
            custom_filename=recording_file.filename,
            subdir=f"task/{task_identifier}",
            user=username,
        )

        # Save subtitle file if provided
        if subtitle_file:
            logger.info(
                "Subtitle file provided",
                extra={
                    "event_domain": "storage",
                    "event_action": "subtitle_upload",
                    "event_outcome": "unknown",
                    "fields": {"filename": subtitle_file.filename},
                },
            )
            subtitle_save_result = save_file(
                subtitle_file,
                custom_filename=subtitle_file.filename,
                subdir=f"task/{task_identifier}",
                user=username,
            )
            logger.info(
                "Subtitle file saved",
                extra={
                    "event_domain": "storage",
                    "event_action": "subtitle_upload",
                    "event_outcome": "success",
                    "fields": {"file_path": subtitle_save_result["file_path"]},
                },
            )

        # Stored before tasks and inputs are recorded: a task that retry can dispatch always has its topic.
        try:
            save_topic(resolve_user_task_folder(username, task_identifier), topic)
            save_initial_placement(current_user, task_identifier, folder_id, course_id)
        except OSError as e:
            raise HTTPException(status_code=500, detail=str(e)) from e
    except Exception:
        # Clean up any temp files created before the failure
        for info in saved_slides_info:
            cleanup_temp_file(info["file_path"])
        if recording_save_result:
            cleanup_temp_file(recording_save_result["file_path"])
        if subtitle_save_result:
            cleanup_temp_file(subtitle_save_result["file_path"])
        raise

    # Verify S3 uploads succeeded (save_file handles upload automatically)
    slides_file_keys = [info["s3_key"] for info in saved_slides_info]
    if not all(info["s3_uploaded"] for info in saved_slides_info):
        for info in saved_slides_info:
            cleanup_temp_file(info["file_path"])
        raise HTTPException(status_code=500, detail="Failed to upload slides to object storage")

    # Hash-named PDF copies + manifest let note citations open the slides PDF
    _create_pdf_manifest(saved_slides_info, task_identifier, username)

    recording_file_key = recording_save_result["s3_key"]
    if not recording_save_result["s3_uploaded"]:
        cleanup_temp_file(recording_save_result["file_path"])
        raise HTTPException(status_code=500, detail="Failed to upload recording to object storage")

    subtitle_key = None
    if subtitle_save_result:
        subtitle_key = subtitle_save_result["s3_key"]
        if not subtitle_save_result["s3_uploaded"]:
            cleanup_temp_file(subtitle_save_result["file_path"])
            raise HTTPException(status_code=500, detail="Failed to upload subtitle to object storage")

    # Create tasks
    slides_task = task_manager.create_task(
        task_type=TaskType.SLIDES,
        model=effective_slides_model,
        original_filename=", ".join(slides_original_filenames),
        clerk_user_id=clerk_user_id,
        short_id=task_identifier,
    )

    recording_task = task_manager.create_task(
        task_type=TaskType.RECORDING,
        model=effective_recording_model,
        original_filename=recording_save_result["original_filename"],
        clerk_user_id=clerk_user_id,
        short_id=task_identifier,
    )

    note_result: dict[str, Any] = {
        "note_base_version": note_base,
        "note_selection": {
            "model": effective_note_model,
            "provider": note_provider,
            "mode": note_selection.mode,
        },
    }
    if note_selection.chapter_model:
        note_result["chapter_selection"] = {
            "model": note_selection.chapter_model,
            "provider": note_selection.chapter_provider,
        }
    note_task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=effective_note_model,
        original_filename=f"HTML Note generation for {task_identifier}",
        clerk_user_id=clerk_user_id,
        short_id=task_identifier,
        result=note_result,
    )

    combined_specs: list[dict[str, Any]] = [
        {
            "kind": "source.slides",
            "s3_key": info.get("s3_key"),
            "file_path": info.get("file_path"),
            "filename": info.get("filename"),
        }
        for info in saved_slides_info
    ]
    combined_specs.append(
        {
            "kind": "source.recording",
            "s3_key": recording_file_key,
            "file_path": recording_save_result.get("file_path"),
            "filename": os.path.basename(recording_file_key or "recording"),
        }
    )
    if subtitle_key and subtitle_save_result:
        combined_specs.append(
            {
                "kind": "source.subtitle",
                "s3_key": subtitle_key,
                "file_path": subtitle_save_result.get("file_path"),
                "filename": os.path.basename(subtitle_key or "subtitle"),
            }
        )
    _register_uploaded_sources(username, task_identifier, combined_specs)
    workflow: dict[str, Any] = {
        "task_folder": task_identifier,
        "slides_task_id": slides_task.id,
        "recording_task_id": recording_task.id,
        "note_task_id": note_task.id,
        "note_model": effective_note_model,
        "note_provider": note_provider,
        "mode": note_selection.mode,
        "slides_model": effective_slides_model,
        "recording_model": effective_recording_model,
        "language": language,
        "provider": provider,
        "slides": slides_spec.to_dict(),
        "recording": recording_spec.to_dict(),
    }
    if note_selection.chapter_model:
        workflow["chapter_model"] = note_selection.chapter_model
        workflow["chapter_provider"] = note_selection.chapter_provider

    workflow_result = {
        "workflow": workflow,
        "inputs": {
            "keys": slides_file_keys,
            "file_key": recording_file_key,
            "subtitle_key": subtitle_key,
        },
    }

    for tid in (slides_task.id, recording_task.id, note_task.id):
        task_manager.update_task_status(tid, TaskStatus.PENDING, result=workflow_result)

    logger.info(f"Using provider '{provider}' for combined slides-and-recording task")

    try:
        dispatch_combined_workflow(
            slides_task_id=slides_task.id,
            recording_task_id=recording_task.id,
            note_task_id=note_task.id,
            slides_file_keys=slides_file_keys,
            recording_file_key=recording_file_key,
            subtitle_key=subtitle_key,
            model=model,
            username=username,
            language=language,
            task_folder=task_identifier,
            provider=provider,
            note_provider=note_provider,
            slides_model=effective_slides_model,
            recording_model=effective_recording_model,
            note_model=effective_note_model,
            mode=note_selection.mode,
            chapter_model=note_selection.chapter_model,
            chapter_provider=note_selection.chapter_provider,
            slides_spec=slides_spec,
            recording_spec=recording_spec,
        )
    except Exception as e:
        error_msg = str(e) or type(e).__name__
        logger.error(
            "Combined task dispatch failed",
            exc_info=True,
            extra={
                "event_domain": "execution",
                "event_action": "combined_dispatch",
                "event_outcome": "failure",
            },
        )
        for tid in (slides_task.id, recording_task.id, note_task.id):
            task_manager.update_task_status(
                tid,
                TaskStatus.FAILED,
                error_message=error_msg,
            )
        for info in saved_slides_info:
            cleanup_temp_file(info["file_path"])
        cleanup_temp_file(recording_save_result["file_path"])
        if subtitle_save_result:
            cleanup_temp_file(subtitle_save_result["file_path"])
        raise HTTPException(status_code=500, detail=f"Failed to start combined parsing: {error_msg}") from e

    # Clean up temp files after the task is dispatched
    for info in saved_slides_info:
        cleanup_temp_file(info["file_path"])
    cleanup_temp_file(recording_save_result["file_path"])
    if subtitle_save_result:
        cleanup_temp_file(subtitle_save_result["file_path"])

    return {
        "slides_task_id": slides_task.id,
        "recording_task_id": recording_task.id,
        "note_task_id": note_task.id,
        "task_folder": task_identifier,
        "status": "pending",
        "message": f"Combined parsing tasks started for '{', '.join(slides_original_filenames)}' and '{recording_file.filename}'",
    }
