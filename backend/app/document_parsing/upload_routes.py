"""
Upload-related endpoint handlers for document parsing.

Handles file upload for slides and recordings, creating
background tasks for each upload type.
"""

import json
import os
import shutil
import tempfile
from dataclasses import dataclass
from typing import Any, cast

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
    resolve_note_generation_selection,
    validate_user_model_access,
)
from app.document_parsing.presigned_upload import (
    added_material_staging_filename,
    validate_s3_key,
    validate_task_folder,
)
from app.document_parsing.source_files import (
    available_source_name,
    check_upload_type,
    decode_uploaded_subtitle,
)
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import RECORDING_SOURCES, RecordingSource, RecordingSpec, SlidesSpec
from app.document_parsing.unfinished_folders import has_finished_note, task_folder_inventory
from app.gateway.capabilities import Capability
from app.kernel.artifact_legacy import register_source_artifacts, uploaded_source_reference
from app.kernel.artifacts import best_effort_record, pin_source_references, workspace_for_task_folder
from app.llm.endpoint_config_service import canonical_endpoint_id, resolve_endpoint_for_dispatch
from app.note_generation.topic import save_topic
from app.notes import source_materials, trash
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


@dataclass(frozen=True)
class _StoredRecordingInputs:
    media_key: str
    media_name: str
    media_temp_path: str | None = None
    subtitle_key: str | None = None
    subtitle_temp_path: str | None = None


def _spool_upload(upload: UploadFile, filename: str) -> str:
    suffix_name = sanitize_filename(filename) or "upload"
    descriptor, path = tempfile.mkstemp(suffix=f"_{suffix_name}")
    try:
        with os.fdopen(descriptor, "wb") as buffer:
            shutil.copyfileobj(upload.file, buffer)
    except Exception:
        try:
            os.remove(path)
        except OSError:
            pass
        raise
    return path


def _cleanup_stored_recording(stored: _StoredRecordingInputs) -> None:
    if stored.media_temp_path:
        cleanup_temp_file(stored.media_temp_path)
    if stored.subtitle_temp_path:
        cleanup_temp_file(stored.subtitle_temp_path)


def _parse_recording_sources(raw: str | None) -> tuple[RecordingSource, ...]:
    sources = parse_selected_sources(
        raw,
        allowed_sources=set(RECORDING_SOURCES),
        default_sources=list(RECORDING_SOURCES),
        empty_error="At least one recording source must be selected",
    )
    return cast(tuple[RecordingSource, ...], tuple(sources))


def _verify_subtitle_encoding(subtitle_file: UploadFile) -> None:
    try:
        subtitle_file.file.seek(0)
        data = subtitle_file.file.read()
    finally:
        subtitle_file.file.seek(0)
    decode_uploaded_subtitle(data)


def _store_recording_inputs(
    current_user: CurrentUser,
    username: str,
    task_identifier: str,
    *,
    adding: bool,
    uploaded_s3_key: str | None,
    recording_file: UploadFile | None,
    recording_name: str,
    subtitle_file: UploadFile | None,
    subtitle_filename: str | None,
) -> _StoredRecordingInputs:
    """Store the recording and its subtitle and return their keys and temporary files."""
    if adding:
        media_temp: str | None = None
        subtitle_temp: str | None = None
        try:
            if uploaded_s3_key and not S3Service().object_exists(uploaded_s3_key):
                raise Exception(f"Presigned upload S3 key not found: {uploaded_s3_key}")
            if recording_file is not None:
                media_temp = _spool_upload(recording_file, recording_name)
            if subtitle_file is not None:
                subtitle_temp = _spool_upload(
                    subtitle_file, subtitle_filename or subtitle_file.filename or "subtitle"
                )
            added = source_materials.add_recording(
                current_user,
                task_identifier,
                filename=recording_name,
                uploaded_s3_key=uploaded_s3_key,
                media_path=media_temp,
                subtitle_path=subtitle_temp,
                subtitle_filename=subtitle_filename if subtitle_file else None,
            )
        except Exception:
            if media_temp:
                cleanup_temp_file(media_temp)
            if subtitle_temp:
                cleanup_temp_file(subtitle_temp)
            raise
        return _StoredRecordingInputs(
            media_key=added.media_key,
            media_name=added.media_name,
            media_temp_path=media_temp,
            subtitle_key=added.subtitle_key,
            subtitle_temp_path=subtitle_temp,
        )

    media_temp = None
    subtitle_temp = None
    try:
        if uploaded_s3_key:
            file_key = uploaded_s3_key
            if not S3Service().object_exists(file_key):
                raise Exception(f"Presigned upload S3 key not found: {file_key}")
        else:
            if recording_file is None:
                raise Exception("Recording file is missing")
            save_result = save_file(
                recording_file,
                custom_filename=recording_name,
                subdir=f"task/{task_identifier}",
                user=username,
            )
            media_temp = save_result["file_path"]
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
                raise Exception("Failed to upload recording to object storage")

        subtitle_key = None
        if subtitle_file is not None:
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
                custom_filename=subtitle_filename or subtitle_file.filename,
                subdir=f"task/{task_identifier}",
                user=username,
            )
            subtitle_temp = subtitle_save_result["file_path"]
            logger.info(
                "Subtitle upload staged",
                extra={
                    "event_domain": "storage",
                    "event_action": "subtitle_upload_handoff",
                    "event_outcome": "success",
                    "fields": {"file_path": subtitle_save_result["file_path"]},
                },
            )
            subtitle_key = subtitle_save_result["s3_key"]
            if not subtitle_save_result["s3_uploaded"]:
                raise Exception("Failed to upload subtitle to object storage")
    except Exception:
        if media_temp:
            cleanup_temp_file(media_temp)
        if subtitle_temp:
            cleanup_temp_file(subtitle_temp)
        raise
    return _StoredRecordingInputs(
        media_key=file_key,
        media_name=recording_name,
        media_temp_path=media_temp,
        subtitle_key=subtitle_key,
        subtitle_temp_path=subtitle_temp,
    )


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
    mode: str | None = None,
    chapter_model: str = "",
    chapter_provider: str = "",
) -> tuple[str, str, str, str, str]:
    """Check every stage against its own source and capability before storing the upload.

    Returns ``(parse_provider, note_provider, note_mode, chapter_model, chapter_provider)``.
    """
    provider = canonical_endpoint_id(provider)
    parse_endpoint = ""
    if parse_model is not None:
        parse_endpoint = resolve_endpoint_for_dispatch(
            user.clerk_user_id, provider, parse_model, needs=Capability.VISION
        )
        validate_user_model_access(user.effective_role, parse_model, purpose, parse_endpoint)
    if note_model:
        selection = resolve_note_generation_selection(
            user,
            canonical_endpoint_id(note_provider) or provider,
            note_model,
            mode,
            chapter_model,
            chapter_provider,
        )
        if parse_model is None:
            return (
                selection.provider,
                selection.provider,
                selection.mode,
                selection.chapter_model,
                selection.chapter_provider,
            )
        return (
            parse_endpoint,
            selection.provider,
            selection.mode,
            selection.chapter_model,
            selection.chapter_provider,
        )
    if parse_model is None:
        parse_endpoint = resolve_endpoint_for_dispatch(user.clerk_user_id, provider, None)
    return parse_endpoint, "", "", "", ""


def _save_suggestion_choice(user_id: str, task_id: str, suggest_points: bool) -> None:
    """Only persist an opt-out so adding materials preserves the note's existing choice."""
    if not suggest_points:
        from app.learning.suggestion_tasks import disable_suggestions

        try:
            disable_suggestions(user_id, task_id)
        except Exception as exc:
            raise OSError("Could not save the note's suggestion preference") from exc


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
    mode: str | None = Form(None),
    chapter_model: str = Form(""),
    chapter_provider: str = Form(""),
    topic: str | None = Form(None),
    suggest_points: bool = Form(True),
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
    (
        provider,
        resolved_note_provider,
        note_mode,
        resolved_chapter_model,
        resolved_chapter_provider,
    ) = _upload_providers(
        current_user,
        provider,
        model,
        "slide_parsing",
        note_provider,
        note_model,
        mode,
        chapter_model,
        chapter_provider,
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

    checked_names = [sanitize_filename(name or "") for name in original_filenames]
    for filename in checked_names:
        check_upload_type(filename, "slides")
    duplicate_detail = "Two slide files have the same name. Rename one of them, then upload again."
    lowered_names = [name.lower() for name in checked_names]
    if len(set(lowered_names)) != len(lowered_names):
        raise HTTPException(status_code=400, detail=duplicate_detail)
    if use_presigned and len(set(all_presigned_keys)) != len(all_presigned_keys):
        raise HTTPException(status_code=400, detail=duplicate_detail)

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
        workflow_meta["mode"] = note_mode
    if resolved_note_provider:
        workflow_meta["note_provider"] = resolved_note_provider
    if resolved_chapter_model:
        workflow_meta["chapter_model"] = resolved_chapter_model
        workflow_meta["chapter_provider"] = resolved_chapter_provider
    task_manager.update_task_status(
        task.id,
        TaskStatus.UPLOADING,
        result={
            "workflow": workflow_meta,
        },
    )

    saved_files_info: list[dict] = []
    try:
        # A retry can dispatch as soon as inputs exist, so save the note settings first.
        save_topic(resolve_user_task_folder(username, task_identifier), topic)
        _save_suggestion_choice(current_user.clerk_user_id, task_identifier, suggest_points)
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
    model: str = Form(""),
    provider: str = Form(""),
    subtitle_file: UploadFile | None = File(None),
    similarity_threshold: str | None = Form(None),
    selected_sources: str | None = Form(None),
    task_name: str | None = Form(None),  # noqa: ARG001 - kept for API compatibility
    task_folder: str | None = Form(None),
    note_model: str | None = Form(None),
    note_provider: str = Form(""),
    mode: str | None = Form(None),
    chapter_model: str = Form(""),
    chapter_provider: str = Form(""),
    topic: str | None = Form(None),
    suggest_points: bool = Form(True),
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
    recording_sources = _parse_recording_sources(selected_sources)
    if "screenshot" in recording_sources and not model.strip():
        raise HTTPException(status_code=422, detail="Choose a model for recording screenshots.")
    (
        provider,
        resolved_note_provider,
        note_mode,
        resolved_chapter_model,
        resolved_chapter_provider,
    ) = _upload_providers(
        current_user,
        provider,
        model if "screenshot" in recording_sources else None,
        "lecture_parsing",
        note_provider,
        note_model,
        mode,
        chapter_model,
        chapter_provider,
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

    adding = bool(
        task_folder
        and (
            (
                use_presigned
                and added_material_staging_filename(username, task_folder, uploaded_s3_key or "") is not None
            )
            or (
                not use_presigned
                and has_finished_note(task_folder_inventory(username).get(task_folder))
            )
        )
    )

    if uploaded_s3_key:
        validate_s3_key(uploaded_s3_key, username)
        raw_filename = uploaded_filename or uploaded_s3_key.split("/")[-1]
        original_filename = sanitize_filename(raw_filename)
        recording_storage_name = os.path.basename(uploaded_s3_key)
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
        original_filename = (
            sanitize_filename(file.filename or "")
            if adding
            else available_source_name(file.filename or "", ())
        )
        recording_storage_name = original_filename
        logger.info(
            "Recording parsing requested",
            extra={
                "event_domain": "storage",
                "event_action": "recording_upload_handoff",
                "event_outcome": "unknown",
                "fields": {"filename": original_filename},
            },
        )

    subtitle_filename = None
    if subtitle_file:
        subtitle_filename = (
            sanitize_filename(subtitle_file.filename or "") or "subtitle"
            if adding
            else available_source_name(subtitle_file.filename or "", (recording_storage_name,))
        )

    task_identifier = task_folder if task_folder else create_task_identifier()
    logger.info("Recording task identifier generated")

    recording_spec = RecordingSpec(
        sources=recording_sources,
        similarity_threshold=parse_similarity_threshold(similarity_threshold),
        transcription=transcription,
    )

    if subtitle_file and not recording_spec.transcript_enabled:
        raise HTTPException(status_code=400, detail="Subtitle upload requires transcript source to be selected")
    if subtitle_file:
        _verify_subtitle_encoding(subtitle_file)
    if task_folder and not adding:
        if not use_presigned:
            _prepare_source_upload(username, task_identifier, original_filename)
        if subtitle_file and subtitle_filename:
            _prepare_source_upload(username, task_identifier, subtitle_filename)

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
    if adding:
        rec_workflow_meta["enriches_note"] = True
    if note_model:
        rec_workflow_meta["note_model"] = note_model
        rec_workflow_meta["mode"] = note_mode
    if resolved_note_provider:
        rec_workflow_meta["note_provider"] = resolved_note_provider
    if resolved_chapter_model:
        rec_workflow_meta["chapter_model"] = resolved_chapter_model
        rec_workflow_meta["chapter_provider"] = resolved_chapter_provider
    task_manager.update_task_status(
        task.id,
        TaskStatus.UPLOADING,
        result={
            "workflow": rec_workflow_meta,
        },
    )

    stored: _StoredRecordingInputs | None = None
    try:
        # A retry can dispatch as soon as inputs exist, so save the note settings first.
        save_topic(resolve_user_task_folder(username, task_identifier), topic)
        _save_suggestion_choice(current_user.clerk_user_id, task_identifier, suggest_points)
        save_initial_placement(current_user, task_identifier, folder_id, course_id)
        stored = _store_recording_inputs(
            current_user,
            username,
            task_identifier,
            adding=adding,
            uploaded_s3_key=uploaded_s3_key,
            recording_file=file,
            recording_name=original_filename,
            subtitle_file=subtitle_file,
            subtitle_filename=subtitle_filename,
        )
        original_filename = stored.media_name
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
        if stored is not None:
            _cleanup_stored_recording(stored)
        if isinstance(e, (HTTPException, StorageWriteError)):
            raise
        raise HTTPException(status_code=500, detail=error_msg) from e

    recording_specs: list[dict[str, Any]] = [
        {
            "kind": "source.recording",
            "s3_key": stored.media_key,
            "file_path": stored.media_temp_path,
            "filename": os.path.basename(stored.media_key or "recording"),
        }
    ]
    if stored.subtitle_key:
        recording_specs.append(
            {
                "kind": "source.subtitle",
                "s3_key": stored.subtitle_key,
                "file_path": stored.subtitle_temp_path,
                "filename": os.path.basename(stored.subtitle_key or "subtitle"),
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
                "file_key": stored.media_key,
                "subtitle_key": stored.subtitle_key,
            },
        },
    )

    try:
        dispatch_recording_task(
            task_id=task.id,
            file_key=stored.media_key,
            model=model,
            original_filename=original_filename,
            subtitle_key=stored.subtitle_key,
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
        _cleanup_stored_recording(stored)
        raise HTTPException(status_code=500, detail=f"Failed to start recording parsing: {error_msg}") from e

    # Clean up temp files after the task is dispatched
    _cleanup_stored_recording(stored)

    return {
        "task_id": task.id,
        "task_folder": task_identifier,
        "status": "pending",
        "message": f"Recording parsing task started for '{original_filename}'",
    }
