"""
Upload-related endpoint handlers for document parsing.

Handles file upload for slides and recordings, creating
background tasks for each upload type.
"""

import json
import os
from typing import Any

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    UploadFile,
)

from app.auth.dependencies import CurrentUser, get_current_user
from app.document_parsing.execution import (
    dispatch_recording_task,
    dispatch_slides_task,
)
from app.document_parsing.helpers import (
    check_negative_balance,
    create_task_identifier,
    parse_selected_sources,
    parse_similarity_threshold,
    validate_user_model_access,
)
from app.document_parsing.presigned_upload import validate_s3_key, validate_task_folder
from app.document_parsing.screenshot_pipeline import ScreenshotSpec
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import RecordingSpec, SlidesSpec
from app.gateway.capabilities import Capability
from app.gateway.errors import AgentProviderError
from app.kernel.artifact_legacy import register_source_artifacts, uploaded_source_reference
from app.kernel.artifacts import best_effort_record, pin_source_references, workspace_for_task_folder
from app.llm.agent_provider_registry import get_agent_provider
from app.llm.endpoint_config_service import canonical_endpoint_id, resolve_endpoint_for_dispatch
from app.llm.model_source import agent_provider_id
from app.note_generation.chaptered.pipeline import resolve_generation_mode
from app.note_generation.topic import save_topic
from app.notes import trash
from app.notes.placement import save_initial_placement
from app.shared.document_ownership import paper_document_ids
from app.shared.file_saver import cleanup_temp_file, sanitize_filename, save_file
from app.shared.logger import get_logger
from app.shared.path_helper import StorageWriteError, build_s3_key
from app.shared.pdf_manifest import pdf_hash_for_name
from app.shared.s3_service import S3Service
from app.shared.user_paths import resolve_user_task_folder
from app.transcription.stt_service import require_transcription

logger = get_logger(__name__)
router = APIRouter()

def _validate_task_folder(task_folder: str | None, username: str, clerk_user_id: str) -> str | None:
    """Validate an optional task_folder; None passes through."""
    if task_folder is None:
        return None
    validated = validate_task_folder(task_folder)
    trash.ensure_live_note(clerk_user_id, validated)
    if validated in paper_document_ids(username):
        raise HTTPException(status_code=404, detail="Note not found")
    return validated


def _task_relative_path(username: str, task_identifier: str, s3_key: str | None, fallback: str) -> str:
    prefix = f"users/{username}/tasks/{task_identifier}/"
    if s3_key and s3_key.startswith(prefix):
        return s3_key[len(prefix) :]
    return os.path.basename(s3_key or fallback)


def _prepare_source_upload(username: str, task_identifier: str, filename: str) -> None:
    folder = resolve_user_task_folder(username, task_identifier)
    pin_source_references(workspace_for_task_folder(folder), sanitize_filename(filename))


def _register_uploaded_sources(
    username: str,
    task_identifier: str,
    specs: list[dict[str, Any]],
) -> None:
    """Register uploaded inputs as references to their original task keys in one best-effort batch."""
    if not specs:
        return

    def register() -> None:
        task_folder = resolve_user_task_folder(username, task_identifier)
        entries: list[dict[str, Any]] = []
        for spec in specs:
            kind = str(spec["kind"])
            relative = _task_relative_path(
                username,
                task_identifier,
                spec.get("s3_key"),
                str(spec.get("filename") or spec.get("file_path") or kind),
            )
            name = os.path.basename(relative)
            if spec.get("file_path"):
                sha256, size = uploaded_source_reference(
                    task_folder, relative, file_path=spec.get("file_path")
                )
            else:
                metadata = None
                getter = getattr(S3Service(), "get_object_metadata", None)
                if callable(getter) and spec.get("s3_key"):
                    metadata = getter(spec["s3_key"])
                size = (
                    int(metadata["size"])
                    if isinstance(metadata, dict) and isinstance(metadata.get("size"), int)
                    else None
                )
                sha256 = None
            entries.append(
                {
                    "kind": kind,
                    "key": name,
                    "path": relative,
                    "filename": spec.get("filename") or name,
                    "size": size,
                    "sha256": sha256,
                }
            )
        register_source_artifacts(task_folder, entries, producer="user")

    best_effort_record("source", register, task_identifier=task_identifier)



def _rename_pdf_to_hash(
    saved_info: dict,
    task_identifier: str,
    username: str,
) -> tuple[str, str]:
    """Rename a PDF file to its hash-based name in S3.

    Returns (hash_id, hash_filename) tuple.
    The original S3 key is kept as-is; an additional copy is created with the hash name.
    """
    original_filename = saved_info["original_filename"]
    if not original_filename.lower().endswith(".pdf"):
        return "", ""

    hash_id = pdf_hash_for_name(original_filename)
    hash_filename = f"{hash_id}.pdf"

    # Copy the PDF to the hash-named key in S3 (best-effort, non-critical for processing)
    original_key = saved_info.get("s3_key", "")
    if original_key and saved_info.get("s3_uploaded"):
        hash_key = build_s3_key(username, task_identifier, hash_filename)
        _prepare_source_upload(username, task_identifier, hash_filename)
        s3 = S3Service()
        max_copy_attempts = 2
        for attempt in range(1, max_copy_attempts + 1):
            try:
                s3.s3_client.copy_object(
                    Bucket=s3.bucket_name,
                    CopySource={"Bucket": s3.bucket_name, "Key": original_key},
                    Key=hash_key,
                )
                logger.info(
                    "PDF hash object copied",
                    extra={
                        "event_domain": "storage",
                        "event_action": "pdf_hash_copy",
                        "event_outcome": "success",
                        "fields": {"s3_key": original_key},
                    },
                )
                break
            except s3.s3_client.exceptions.NoSuchKey:
                if attempt < max_copy_attempts:
                    import time

                    time.sleep(1)
                    continue
                # Non-critical: citation links may not work but processing continues
                logger.warning(
                    "PDF hash source object not found",
                    extra={
                        "event_domain": "storage",
                        "event_action": "pdf_hash_copy",
                        "event_outcome": "failure",
                        "fields": {"s3_key": original_key, "attempt_count": max_copy_attempts},
                    },
                )
            except Exception:
                # Unexpected error — report but don't fail the request
                logger.warning(
                    "PDF hash object copy failed",
                    exc_info=True,
                    extra={
                        "event_domain": "storage",
                        "event_action": "pdf_hash_copy",
                        "event_outcome": "failure",
                        "fields": {"s3_key": original_key},
                    },
                )
                break

    return hash_id, hash_filename


def _create_pdf_manifest(
    saved_files_info: list[dict],
    task_identifier: str,
    username: str,
) -> None:
    """Create pdf_manifest.json in S3 for the task folder.

    Maps each PDF's hash to its original name and hash filename.
    Page count is set to 0 initially (updated after slide processing).
    """
    manifest = {}
    for info in saved_files_info:
        if not info["original_filename"].lower().endswith(".pdf"):
            continue
        hash_id, hash_filename = _rename_pdf_to_hash(info, task_identifier, username)
        if hash_id:
            manifest[hash_id] = {
                "original_name": info["original_filename"],
                "hash_name": hash_filename,
                "pages": 0,
            }

    if not manifest:
        return

    manifest_json = json.dumps(manifest, ensure_ascii=False, indent=2)
    manifest_key = build_s3_key(username, task_identifier, "pdf_manifest.json")
    try:
        s3 = S3Service()
        s3.s3_client.put_object(
            Bucket=s3.bucket_name,
            Key=manifest_key,
            Body=manifest_json.encode("utf-8"),
            ContentType="application/json",
        )
        logger.info(
            "PDF manifest created",
            extra={
                "event_domain": "storage",
                "event_action": "pdf_manifest_create",
                "event_outcome": "success",
                "fields": {"s3_key": manifest_key, "file_count": len(manifest)},
            },
        )
    except Exception:
        logger.error(
            "PDF manifest creation failed",
            exc_info=True,
            extra={
                "event_domain": "storage",
                "event_action": "pdf_manifest_create",
                "event_outcome": "failure",
                "fields": {"s3_key": manifest_key},
            },
        )


def _upload_providers(
    user: CurrentUser,
    provider: str,
    parse_model: str | None,
    purpose: str,
    note_provider: str,
    note_model: str | None,
) -> tuple[str, str]:
    """Check every stage against its own source and capability before storing the upload."""
    provider = canonical_endpoint_id(provider)
    note_source = canonical_endpoint_id(note_provider) if note_model else ""
    note_needs = (
        Capability.TOOLS if resolve_generation_mode() == "chaptered" else Capability.CHAT
    )
    parse_endpoint = ""
    if parse_model is not None:
        parse_endpoint = resolve_endpoint_for_dispatch(
            user.clerk_user_id, provider, parse_model, needs=Capability.VISION
        )
        validate_user_model_access(user.effective_role, parse_model, purpose, parse_endpoint)
    if note_model:
        note_dispatch = note_source or provider
        try:
            note_endpoint = resolve_endpoint_for_dispatch(
                user.clerk_user_id, note_dispatch, note_model, needs=note_needs
            )
        except AgentProviderError as exc:
            agent_id = agent_provider_id(note_dispatch)
            if (
                exc.code == "capability_unsupported"
                and note_needs == Capability.TOOLS
                and agent_id is not None
            ):
                agent = get_agent_provider(user.clerk_user_id, agent_id)
                label = agent.label if agent is not None else (exc.provider or agent_id)
                raise AgentProviderError(
                    "capability_unsupported",
                    f"{label} runs one-shot tasks in Skiplec, and writing a note by chapters needs "
                    "Skiplec's tool loop. Start the new note again and choose a Pi model as the "
                    "note generation model.",
                    provider=exc.provider or agent_id,
                ) from exc
            raise
        validate_user_model_access(
            user.effective_role, note_model, "note_generation", note_endpoint
        )
        if parse_model is None:
            return note_endpoint, note_endpoint
        return parse_endpoint, note_endpoint
    if parse_model is None:
        parse_endpoint = resolve_endpoint_for_dispatch(user.clerk_user_id, provider, None)
    return parse_endpoint, ""


@router.post("/slides")
def parse_slides(
    files: list[UploadFile] = File(default=[]),
    uploaded_s3_key: str | None = Form(None),
    uploaded_filename: str | None = Form(None),
    uploaded_s3_keys: list[str] = Form(default=[]),
    uploaded_filenames: list[str] = Form(default=[]),
    model: str = Form(...),
    provider: str = Form(""),
    similarity_threshold: str | None = Form(None),
    selected_sources: str | None = Form(None),
    task_name: str | None = Form(None),  # noqa: ARG001 - kept for API compatibility
    task_folder: str | None = Form(None),
    note_model: str | None = Form(None),
    note_provider: str = Form(""),
    topic: str | None = Form(None),
    folder_id: str | None = Form(None),
    course_id: str | None = Form(None),
    current_user: CurrentUser = Depends(get_current_user),
):
    """Parse slides file - starts background task.

    Supports two upload modes:
    1. Inline file upload (traditional): pass files directly via `files` field.
    2. Pre-uploaded via presigned URL: pass `uploaded_s3_key` + `uploaded_filename`
       (single file) or `uploaded_s3_keys` + `uploaded_filenames` (multiple files)
       from completed presigned upload sessions.
    """
    username = current_user.username
    _validate_task_folder(task_folder, username, current_user.clerk_user_id)
    provider, resolved_note_provider = _upload_providers(
        current_user, provider, model, "slide_parsing", note_provider, note_model
    )
    slide_sources = parse_selected_sources(
        selected_sources,
        allowed_sources={"screenshot"},
        default_sources=["screenshot"],
        empty_error="At least one slides source must be selected",
    )

    # Merge singular and plural presigned fields (singular kept for backward compat)
    all_presigned_keys = uploaded_s3_keys or ([uploaded_s3_key] if uploaded_s3_key else [])
    all_presigned_filenames = uploaded_filenames or ([uploaded_filename] if uploaded_filename else [])

    # Determine upload mode
    use_presigned = bool(all_presigned_keys)
    if not use_presigned and not files:
        raise HTTPException(status_code=400, detail="Either files or uploaded_s3_key(s) must be provided")

    if use_presigned:
        for key in all_presigned_keys:
            validate_s3_key(key, username)
        # Build filenames: fall back to key basename if not provided
        original_filenames = [
            sanitize_filename(all_presigned_filenames[i] if i < len(all_presigned_filenames) else key.split("/")[-1])
            for i, key in enumerate(all_presigned_keys)
        ]
        logger.info(
            "Presigned slide parsing requested",
            extra={
                "event_domain": "storage",
                "event_action": "slides_upload_handoff",
                "event_outcome": "success",
                "fields": {"file_count": len(original_filenames)},
            },
        )
    else:
        original_filenames = [f.filename for f in files]
        logger.info(f"Starting slides parsing task for {len(files)} files")

    task_identifier = task_folder if task_folder else create_task_identifier()
    logger.info("Slides task identifier generated")
    if task_folder and not use_presigned:
        for filename in original_filenames:
            _prepare_source_upload(username, task_identifier, filename)

    # Create task FIRST so it exists in DB even if upload fails.
    # This prevents "task disappears on refresh" when uploads are slow or crash.
    task = task_manager.create_task(
        task_type=TaskType.SLIDES,
        model=model,
        original_filename=", ".join(original_filenames),
        clerk_user_id=current_user.clerk_user_id,
        short_id=task_identifier,
    )

    slides_spec = SlidesSpec(similarity_threshold=parse_similarity_threshold(similarity_threshold))
    workflow_meta: dict = {
        "task_folder": task_identifier,
        "selected_sources": slide_sources,
        "provider": provider,
        "slides": slides_spec.to_dict(),
    }
    if note_model:
        workflow_meta["note_model"] = note_model
    if resolved_note_provider:
        workflow_meta["note_provider"] = resolved_note_provider
    task_manager.update_task_status(
        task.id,
        TaskStatus.UPLOADING,
        result={
            "workflow": workflow_meta,
        },
    )

    saved_files_info: list[dict] = []
    try:
        # Stored before the inputs are recorded: a task that retry can dispatch always has its topic.
        save_topic(resolve_user_task_folder(username, task_identifier), topic)
        save_initial_placement(current_user, task_identifier, folder_id, course_id)

        if use_presigned:
            # Files already uploaded to S3 via presigned URLs — verify all exist
            s3 = S3Service()
            for key in all_presigned_keys:
                if not s3.object_exists(key):
                    raise Exception(f"Presigned upload S3 key not found: {key}")
            file_keys = list(all_presigned_keys)

            # Block parse only when balance is already negative
            check_negative_balance(current_user.clerk_user_id)

            # Create PDF manifest for presigned uploads (needed for citation references)
            presigned_files_info = [
                {"original_filename": fname, "s3_key": key, "s3_uploaded": True}
                for fname, key in zip(original_filenames, all_presigned_keys, strict=False)
            ]
            _create_pdf_manifest(presigned_files_info, task_identifier, username)
        else:
            for file in files:
                save_result = save_file(
                    file,
                    custom_filename=file.filename,
                    subdir=f"task/{task_identifier}",
                    user=username,
                )
                logger.info(
                    "Slide upload staged",
                    extra={
                        "event_domain": "storage",
                        "event_action": "slides_upload_handoff",
                        "event_outcome": "success",
                        "fields": {"file_path": save_result["file_path"]},
                    },
                )
                saved_files_info.append(save_result)

            # Create PDF manifest with hash-named copies for citation references
            _create_pdf_manifest(saved_files_info, task_identifier, username)

            # Block parse only when balance is already negative
            check_negative_balance(current_user.clerk_user_id)

            # Verify S3 uploads succeeded (save_file handles upload automatically)
            file_keys = [info["s3_key"] for info in saved_files_info]
            if not all(info["s3_uploaded"] for info in saved_files_info):
                raise Exception("Failed to upload slides to object storage")

    except Exception as e:
        for info in saved_files_info:
            cleanup_temp_file(info["file_path"])
        error_msg = str(e)
        logger.error(
            "Slide upload handoff failed",
            exc_info=True,
            extra={
                "event_domain": "storage",
                "event_action": "slides_upload_handoff",
                "event_outcome": "failure",
            },
        )
        task_manager.update_task_status(
            task.id,
            TaskStatus.FAILED,
            error_message=error_msg,
        )
        if isinstance(e, StorageWriteError):
            raise
        raise HTTPException(status_code=500, detail=error_msg) from e

    slides_specs: list[dict[str, Any]]
    if use_presigned:
        slides_specs = [
            {"kind": "source.slides", "s3_key": s3_key, "filename": os.path.basename(s3_key)}
            for s3_key in file_keys
        ]
    else:
        slides_specs = [
            {
                "kind": "source.slides",
                "s3_key": info.get("s3_key"),
                "file_path": info.get("file_path"),
                "filename": info.get("filename"),
            }
            for info in saved_files_info
        ]
    _register_uploaded_sources(username, task_identifier, slides_specs)

    # Update task with file keys now that upload succeeded
    task_manager.update_task_status(
        task.id,
        TaskStatus.PENDING,
        result={
            "workflow": workflow_meta,
            "inputs": {"keys": file_keys, "selected_sources": slide_sources},
        },
    )

    try:
        dispatch_slides_task(
            task_id=task.id,
            file_keys=file_keys,
            model=model,
            original_filenames=original_filenames,
            username=username,
            task_folder=task_identifier,
            provider=provider,
            spec=slides_spec,
        )
    except Exception as e:
        error_msg = str(e) or type(e).__name__
        logger.error(
            "Slides task dispatch failed",
            exc_info=True,
            extra={
                "event_domain": "execution",
                "event_action": "slides_dispatch",
                "event_outcome": "failure",
            },
        )
        task_manager.update_task_status(
            task.id,
            TaskStatus.FAILED,
            error_message=error_msg,
        )
        if not use_presigned:
            for info in saved_files_info:
                cleanup_temp_file(info["file_path"])
        raise HTTPException(status_code=500, detail=f"Failed to start slides parsing: {error_msg}") from e

    # Clean up temp files after the task is dispatched (only for direct uploads)
    if not use_presigned:
        for info in saved_files_info:
            cleanup_temp_file(info["file_path"])

    return {
        "task_id": task.id,
        "task_folder": task_identifier,
        "status": "pending",
        "message": f"Slides parsing task started for '{', '.join(original_filenames)}'",
    }


@router.post("/recording")
def parse_recording(
    file: UploadFile | None = File(None),
    uploaded_s3_key: str | None = Form(None),
    uploaded_filename: str | None = Form(None),
    model: str = Form(...),
    provider: str = Form(""),
    subtitle_file: UploadFile | None = File(None),
    similarity_threshold: str | None = Form(None),
    selected_sources: str | None = Form(None),
    task_name: str | None = Form(None),  # noqa: ARG001 - kept for API compatibility
    task_folder: str | None = Form(None),
    note_model: str | None = Form(None),
    note_provider: str = Form(""),
    topic: str | None = Form(None),
    folder_id: str | None = Form(None),
    course_id: str | None = Form(None),
    current_user: CurrentUser = Depends(get_current_user),
):
    """Parse recording file - starts background task.

    Supports two upload modes:
    1. Inline file upload (traditional): pass the file directly via `file` field.
    2. Pre-uploaded via presigned URL: pass `uploaded_s3_key` and `uploaded_filename`
       from a confirmed presigned upload.
    """
    username = current_user.username
    _validate_task_folder(task_folder, username, current_user.clerk_user_id)
    recording_sources = parse_selected_sources(
        selected_sources,
        allowed_sources={"screenshot", "transcript"},
        default_sources=["transcript", "screenshot"],
        empty_error="At least one recording source must be selected",
    )
    provider, resolved_note_provider = _upload_providers(
        current_user, provider, model if "screenshot" in recording_sources else None,
        "lecture_parsing", note_provider, note_model,
    )

    # Block parse when balance is already negative
    check_negative_balance(current_user.clerk_user_id)
    transcription = None
    if "transcript" in recording_sources and not subtitle_file:
        transcription = require_transcription(current_user.clerk_user_id)

    # Determine upload mode
    use_presigned = bool(uploaded_s3_key)
    if not use_presigned and not file:
        raise HTTPException(status_code=400, detail="Either file or uploaded_s3_key must be provided")

    if uploaded_s3_key:
        validate_s3_key(uploaded_s3_key, username)
        raw_filename = uploaded_filename or uploaded_s3_key.split("/")[-1]
        original_filename = sanitize_filename(raw_filename)
        logger.info(
            "Presigned recording parsing requested",
            extra={
                "event_domain": "storage",
                "event_action": "recording_upload_handoff",
                "event_outcome": "success",
                "fields": {"filename": original_filename},
            },
        )
    else:
        original_filename = file.filename
        logger.info(
            "Recording parsing requested",
            extra={
                "event_domain": "storage",
                "event_action": "recording_upload_handoff",
                "event_outcome": "unknown",
                "fields": {"filename": original_filename},
            },
        )

    task_identifier = task_folder if task_folder else create_task_identifier()
    logger.info("Recording task identifier generated")

    recording_spec = RecordingSpec(
        sources=tuple(recording_sources),
        screenshot=ScreenshotSpec(similarity_threshold=parse_similarity_threshold(similarity_threshold)),
        transcription=transcription,
    )

    if subtitle_file and not recording_spec.transcript_enabled:
        raise HTTPException(status_code=400, detail="Subtitle upload requires transcript source to be selected")
    if task_folder and not use_presigned:
        _prepare_source_upload(username, task_identifier, original_filename)
    if task_folder and subtitle_file and subtitle_file.filename:
        _prepare_source_upload(username, task_identifier, subtitle_file.filename)

    # Create task FIRST so it exists in DB even if upload fails.
    # This prevents "task disappears on refresh" when uploads are slow or crash.
    task = task_manager.create_task(
        task_type=TaskType.RECORDING,
        model=model,
        original_filename=original_filename,
        clerk_user_id=current_user.clerk_user_id,
        short_id=task_identifier,
    )

    rec_workflow_meta: dict = {
        "task_folder": task_identifier,
        "provider": provider,
        "recording": recording_spec.to_dict(),
    }
    if note_model:
        rec_workflow_meta["note_model"] = note_model
    if resolved_note_provider:
        rec_workflow_meta["note_provider"] = resolved_note_provider
    task_manager.update_task_status(
        task.id,
        TaskStatus.UPLOADING,
        result={
            "workflow": rec_workflow_meta,
        },
    )

    try:
        # Stored before the inputs are recorded: a task that retry can dispatch always has its topic.
        save_topic(resolve_user_task_folder(username, task_identifier), topic)
        save_initial_placement(current_user, task_identifier, folder_id, course_id)

        if use_presigned:
            # File already uploaded to S3 via presigned URL
            file_key = uploaded_s3_key
            # Verify the object actually exists in S3
            s3 = S3Service()
            if not s3.object_exists(file_key):
                raise Exception(f"Presigned upload S3 key not found: {file_key}")
        else:
            save_result = save_file(
                file,
                custom_filename=file.filename,
                subdir=f"task/{task_identifier}",
                user=username,
            )
            logger.info(
                "Recording upload staged",
                extra={
                    "event_domain": "storage",
                    "event_action": "recording_upload_handoff",
                    "event_outcome": "success",
                    "fields": {"file_path": save_result["file_path"]},
                },
            )
            file_key = save_result["s3_key"]
            if not save_result["s3_uploaded"]:
                cleanup_temp_file(save_result["file_path"])
                raise Exception("Failed to upload recording to object storage")

        # Save subtitle file if provided
        subtitle_save_result = None
        if subtitle_file:
            logger.info(
                "Subtitle upload provided",
                extra={
                    "event_domain": "storage",
                    "event_action": "subtitle_upload_handoff",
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
                "Subtitle upload staged",
                extra={
                    "event_domain": "storage",
                    "event_action": "subtitle_upload_handoff",
                    "event_outcome": "success",
                    "fields": {"file_path": subtitle_save_result["file_path"]},
                },
            )

        subtitle_key = None
        if subtitle_save_result:
            subtitle_key = subtitle_save_result["s3_key"]
            if not subtitle_save_result["s3_uploaded"]:
                cleanup_temp_file(subtitle_save_result["file_path"])
                raise Exception("Failed to upload subtitle to object storage")

    except Exception as e:
        error_msg = str(e)
        logger.error(
            "Recording upload handoff failed",
            exc_info=True,
            extra={
                "event_domain": "storage",
                "event_action": "recording_upload_handoff",
                "event_outcome": "failure",
            },
        )
        task_manager.update_task_status(
            task.id,
            TaskStatus.FAILED,
            error_message=error_msg,
        )
        raise HTTPException(status_code=500, detail=error_msg) from e

    recording_specs: list[dict[str, Any]] = [
        {
            "kind": "source.recording",
            "s3_key": file_key,
            "file_path": None if use_presigned else save_result.get("file_path"),
            "filename": os.path.basename(file_key or "recording"),
        }
    ]
    if subtitle_key and subtitle_save_result:
        recording_specs.append(
            {
                "kind": "source.subtitle",
                "s3_key": subtitle_key,
                "file_path": subtitle_save_result.get("file_path"),
                "filename": os.path.basename(subtitle_key or "subtitle"),
            }
        )
    _register_uploaded_sources(username, task_identifier, recording_specs)

    # Update task with file keys now that upload succeeded
    task_manager.update_task_status(
        task.id,
        TaskStatus.PENDING,
        result={
            "workflow": rec_workflow_meta,
            "inputs": {
                "file_key": file_key,
                "subtitle_key": subtitle_key,
            },
        },
    )

    try:
        dispatch_recording_task(
            task_id=task.id,
            file_key=file_key,
            model=model,
            original_filename=original_filename,
            subtitle_key=subtitle_key,
            username=username,
            task_folder=task_identifier,
            provider=provider,
            spec=recording_spec,
        )
    except Exception as e:
        error_msg = str(e) or type(e).__name__
        logger.error(
            "Recording task dispatch failed",
            exc_info=True,
            extra={
                "event_domain": "execution",
                "event_action": "recording_dispatch",
                "event_outcome": "failure",
            },
        )
        task_manager.update_task_status(
            task.id,
            TaskStatus.FAILED,
            error_message=error_msg,
        )
        if not use_presigned:
            cleanup_temp_file(save_result["file_path"])
        if subtitle_save_result:
            cleanup_temp_file(subtitle_save_result["file_path"])
        raise HTTPException(status_code=500, detail=f"Failed to start recording parsing: {error_msg}") from e

    # Clean up temp files after the task is dispatched
    if not use_presigned:
        cleanup_temp_file(save_result["file_path"])
    if subtitle_save_result:
        cleanup_temp_file(subtitle_save_result["file_path"])

    return {
        "task_id": task.id,
        "task_folder": task_identifier,
        "status": "pending",
        "message": f"Recording parsing task started for '{original_filename}'",
    }
