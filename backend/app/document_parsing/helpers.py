"""
Helper functions for document parsing operations.

Includes model permissions, PDF conversion, S3 upload helpers,
the negative-balance request guard, and filename splitters.
"""

import os
import re
import secrets
from collections.abc import Callable, Mapping
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from fastapi import HTTPException
from sqlmodel import Session, select

from app.core.db import engine
from app.core.db_models import AuthUser
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.capabilities import Capability
from app.llm.endpoint_config_service import (
    canonical_endpoint_id,
    list_endpoint_configs,
    resolve_endpoint_for_dispatch,
)
from app.llm.model_source import agent_provider_id


def get_user_id_by_username(username: str) -> str | None:
    """Get clerk_user_id from username."""
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        from app.auth import runtime as auth_runtime

        account = auth_runtime.get_account_store().get_by_storage_owner_key(
            settings.CLERK_ISSUER,
            username,
        )
        return account.subject if account else None
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.username == username)).first()
        return user.clerk_user_id if user else None


def get_username_by_clerk_id(clerk_user_id: str) -> str | None:
    """Get username from clerk_user_id."""
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        from app.auth import runtime as auth_runtime

        account = auth_runtime.get_account_store().get(settings.CLERK_ISSUER, clerk_user_id)
        return account.storage_owner_key if account else None
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id)).first()
        return user.username if user else None


from app.billing.token_service import TokenService
from app.core.config import settings
from app.document_parsing.source_files import AUDIO_EXTENSIONS, VIDEO_EXTENSIONS, decode_subtitle  # noqa: F401
from app.media_processing.frame_names import FRAME_PATTERN
from app.media_processing.image_comparator import DEFAULT_SIMILARITY_THRESHOLD
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.pdf import PdfError, PdfPasswordError, open_pdf
from app.shared.s3_service import S3Service
from app.shared.user_paths import resolve_user_task_folder

logger = get_logger(__name__)

def validate_user_model_access(role: str, model: str, purpose: str, provider: str) -> None:
    """Validate that a user is allowed to use the given model.

    Admin users have no restrictions. An agent source is already validated by
    require_agent_model during dispatch resolution. In the self-hosted edition
    dispatch validation already checked the model against the endpoint catalog.
    In the hosted edition every purpose draws from the administrator's built-in
    provider model list.

    Args:
        role: User role ("admin" or "user")
        model: Model ID being requested
        purpose: The generation or parsing stage.
        provider: Resolved dispatch source (Endpoint id or `agent:<provider_id>`).

    Raises:
        HTTPException 403 if model is not allowed for the user's role
    """
    from app.llm.model_source import agent_provider_id

    if agent_provider_id(provider) is not None:
        return
    if role == "admin":
        return
    if not settings.is_hosted_mode:
        return

    from app.llm.endpoint_config_service import ENDPOINT_NOT_CONFIGURED_DETAIL, platform_model_ids

    allowed = frozenset(platform_model_ids())
    if not allowed:
        raise HTTPException(status_code=503, detail=ENDPOINT_NOT_CONFIGURED_DETAIL)
    if model not in allowed:
        raise HTTPException(
            status_code=403,
            detail="The requested model is not available for your account. Please select from the allowed models.",
        )


@dataclass(frozen=True)
class NoteGenerationSelection:
    """The validated source, writing mode and chapter source of one note generation request."""

    provider: str
    mode: str
    chapter_model: str = ""
    chapter_provider: str = ""


def resolve_generation_mode(requested: str | None = None) -> str:
    """Resolve the note writing mode through the chaptered pipeline."""
    from app.note_generation.chaptered.pipeline import resolve_generation_mode as resolve

    return resolve(requested)


def note_generation_mode(provider: str, mode: str | None = None) -> str:
    """The writing mode of ``provider``: an external Agent defaults to single, an Endpoint to the setting."""
    requested = (mode or "").strip()
    if agent_provider_id(provider) is not None:
        return resolve_generation_mode(requested) if requested else "single"
    return resolve_generation_mode(requested or None)


def _requested_note_mode(provider: str, mode: str | None) -> str:
    try:
        return note_generation_mode(provider, mode)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def resolve_chapter_target(user: Any, chapter_model: str, chapter_provider: str) -> tuple[str, str]:
    """Validate the tool-capable Endpoint that writes chapters after an external outline Agent."""
    model = (chapter_model or "").strip()
    if not model:
        raise HTTPException(
            status_code=400,
            detail="External Agent Providers generate the outline only; pass chapter_model with a Pi model for the chapter stage.",
        )
    provider = (chapter_provider or "").strip()
    resolved_provider = resolve_endpoint_for_dispatch(
        user.clerk_user_id,
        provider,
        model,
        needs=Capability.TOOLS,
    )
    validate_user_model_access(user.effective_role, model, "note_generation", resolved_provider)
    return model, resolved_provider


def resolve_note_generation_selection(
    user: Any,
    provider: str,
    model: str,
    mode: str | None = None,
    chapter_model: str | None = None,
    chapter_provider: str | None = None,
) -> NoteGenerationSelection:
    """Validate a note request's source, writing mode and chapter source against the user's models.

    An external Agent source defaults to whole-note mode so it uses its own login quota; chaptered
    Agent generation writes the outline on the Agent and the chapters on a tool-capable Endpoint.
    An Endpoint source takes ``mode`` or ``NOTE_GENERATION_MODE`` and needs ``CHAT`` for a whole
    note and ``TOOLS`` for chapters. Chapter fields apply to external Agent chaptered generation only.
    """
    source = (provider or "").strip()
    if agent_provider_id(source) is not None:
        generation_mode = _requested_note_mode(source, mode)
        resolved_provider = resolve_endpoint_for_dispatch(
            user.clerk_user_id, source, model, needs=Capability.CHAT
        )
        validate_user_model_access(user.effective_role, model, "note_generation", resolved_provider)
        chapter_model_name, chapter_provider_name = (
            resolve_chapter_target(user, chapter_model or "", chapter_provider or "")
            if generation_mode == "chaptered"
            else ("", "")
        )
        return NoteGenerationSelection(
            resolved_provider, generation_mode, chapter_model_name, chapter_provider_name
        )
    generation_mode = _requested_note_mode(source, mode)
    needs = Capability.TOOLS if generation_mode == "chaptered" else Capability.CHAT
    resolved_provider = resolve_endpoint_for_dispatch(
        user.clerk_user_id, source, model, needs=needs
    )
    validate_user_model_access(user.effective_role, model, "note_generation", resolved_provider)
    return NoteGenerationSelection(resolved_provider, generation_mode)


def saved_note_mode(task_result: Any) -> str | None:
    """The writing mode recorded on a note task result, or None for a record written before modes were saved."""
    if not isinstance(task_result, dict):
        return None
    for record in (task_result.get("note_selection"), task_result.get("outline_review"), task_result.get("workflow")):
        if not isinstance(record, dict):
            continue
        mode = record.get("mode")
        if isinstance(mode, str) and mode.strip():
            return mode.strip()
    return None


def _selection_pair(
    record: Any, model_key: str = "model", provider_key: str = "provider"
) -> tuple[str, str] | None:
    if not isinstance(record, Mapping):
        return None
    model = record.get(model_key)
    provider = record.get(provider_key)
    if not isinstance(model, str) or not isinstance(provider, str):
        return None
    model, provider = model.strip(), provider.strip()
    if not model or not provider:
        return None
    return model, provider


def saved_writer_selections(task_folder: str, clerk_user_id: str) -> list[tuple[str, str]]:
    """Every (model, source) that wrote this note, from the newest writer task to the oldest.

    Writer tasks are note generation (including stepwise regeneration that reran a note step)
    and enrichment; failed and cancelled tasks are skipped. When an external Agent writes only
    the outline, the chapter Endpoint is the source: it is recorded in
    ``outline_review.chapter_model`` / ``chapter_provider`` or ``chapter_selection``.
    """
    tasks = [
        task
        for task_type in (TaskType.NOTE_GENERATION, TaskType.NOTE_ENRICHMENT)
        for task in task_manager.get_tasks_by_folder(task_folder, clerk_user_id, task_type)
    ]
    tasks.sort(key=lambda task: task.created_at, reverse=True)
    selections: list[tuple[str, str]] = []
    for task in tasks:
        if task.status in (TaskStatus.FAILED, TaskStatus.CANCELLED):
            continue
        result = task.result or {}
        if task.type is TaskType.NOTE_ENRICHMENT:
            selection = _selection_pair(result.get("workflow"))
        else:
            selection = (
                _selection_pair(result.get("outline_review"), "chapter_model", "chapter_provider")
                or _selection_pair(result.get("chapter_selection"))
                or _selection_pair(result.get("note_selection"))
            )
        if selection is not None:
            selections.append(selection)
    return selections


def _source_serves(source: str, needs: Capability) -> bool:
    return not (needs == Capability.TOOLS and agent_provider_id(source) is not None)


def _same_source(left: str, right: str) -> bool:
    if agent_provider_id(left) is not None or agent_provider_id(right) is not None:
        return left == right
    return canonical_endpoint_id(left) == canonical_endpoint_id(right)


def writer_choice(
    user: Any,
    short_id: str,
    model: str | None,
    provider: str | None,
    *,
    needs: Capability,
    legacy_model: str = "",
) -> tuple[str, str]:
    """The model and source for writing this note again.

    Both given are returned unchanged. A model alone takes the newest writer source that used
    it and can serve ``needs``; a source alone takes the newest model it wrote with, or its
    default model for an Endpoint. With neither, it takes the newest writer pair that serves
    ``needs``, then the legacy ``note_parts/run.json`` model when no writer task was recorded,
    then the ``note_generation`` purpose default. An external Agent source needs an explicit or
    previously written model.
    """
    model = (model or "").strip()
    provider = (provider or "").strip()
    if model and provider:
        return model, provider
    selections = saved_writer_selections(short_id, user.clerk_user_id)
    if model:
        source = next(
            (
                saved_source
                for saved_model, saved_source in selections
                if saved_model == model and _source_serves(saved_source, needs)
            ),
            "",
        )
        return model, source
    if provider:
        saved = next(
            (
                saved_model
                for saved_model, saved_source in selections
                if _same_source(saved_source, provider)
            ),
            "",
        )
        if saved:
            return saved, provider
        if agent_provider_id(provider) is not None:
            raise HTTPException(
                status_code=422,
                detail=f"Choose a model for Agent Provider '{provider}'.",
            )
        target = canonical_endpoint_id(provider)
        config = next(
            (item for item in list_endpoint_configs(user.clerk_user_id) if item.endpoint_id == target),
            None,
        )
        return (config.default_model.strip() if config is not None else ""), provider
    selection = next(
        (
            (saved_model, saved_source)
            for saved_model, saved_source in selections
            if _source_serves(saved_source, needs)
        ),
        None,
    )
    if selection is not None:
        return selection
    legacy = (legacy_model or "").strip()
    if legacy and not selections:
        return legacy, ""
    from app.llm.model_defaults_service import require_model_default

    resolved = require_model_default(
        user.clerk_user_id, user.username, "note_generation", role=user.effective_role
    )
    return resolved.model, resolved.endpoint_id


def saved_note_chapter(task_result: Any) -> tuple[str, str]:
    """The chapter Endpoint recorded for an external Agent outline, from the task's saved selections."""
    if not isinstance(task_result, dict):
        return "", ""
    for record, model_key, provider_key in (
        (task_result.get("outline_review"), "chapter_model", "chapter_provider"),
        (task_result.get("chapter_selection"), "model", "provider"),
        (task_result.get("workflow"), "chapter_model", "chapter_provider"),
    ):
        if not isinstance(record, dict):
            continue
        model = (record.get(model_key) or "").strip()
        provider = (record.get(provider_key) or "").strip()
        if model and provider:
            return model, provider
    return "", ""


# Pre-compiled regex patterns for splitters
SLIDE_PATTERN = re.compile(r"page_(\d+)\.png", re.IGNORECASE)


def create_task_identifier() -> str:
    """Create a date + time + random hex identifier (e.g. 26-02-14-15-30-a3b7f2)."""
    date_time_part = datetime.now().strftime("%y-%m-%d-%H-%M")
    random_part = secrets.token_hex(3)
    return f"{date_time_part}-{random_part}"


def format_task_response(task) -> dict:
    """Format a task object into a response dictionary."""
    return {
        "task_id": task.id,
        "type": task.type,
        "status": task.status,
        "progress": task.progress,
        "created_at": task.created_at,
        "updated_at": task.updated_at,
        "model": task.model,
        "original_filename": task.original_filename,
        "short_id": task.short_id,
        "display_name": task.display_name,
        "result": task.result,
        "error_message": task.error_message,
        "current_step": task.current_step,
    }


def pdf_to_images(
    input_pdf: str,
    out_dir: str = "out_pages",
    dpi: int = 300,
    fmt: str = "png",
    page_offset: int = 0,
    progress_callback: Callable | None = None,
    progress_start: int = 0,
    progress_end: int = 100,
) -> int:
    """Convert PDF pages to images with optional progress callback.

    Args:
        input_pdf: Path to the PDF file
        out_dir: Output directory for images
        dpi: Resolution for rendering
        fmt: Image format (png, jpg, etc.)
        page_offset: Offset for page numbering
        progress_callback: Optional callback(progress_value) for progress updates
        progress_start: Starting progress value for this operation
        progress_end: Ending progress value for this operation

    Returns:
        Number of pages converted
    """
    os.makedirs(out_dir, exist_ok=True)
    name = os.path.basename(input_pdf)
    try:
        doc = open_pdf(input_pdf)
    except (FileNotFoundError, PermissionError) as e:
        raise ValueError(f"Cannot access PDF file '{name}': {e}") from e
    except PdfPasswordError as e:
        raise ValueError(
            f"Cannot open PDF file '{name}': the file is password-protected. Remove the password and upload it again."
        ) from e
    except PdfError as e:
        raise ValueError(f"Cannot open PDF file '{name}': the file may be corrupted or not a valid PDF.") from e

    with doc:
        total_pages = doc.page_count
        progress_range = progress_end - progress_start
        for index in range(total_pages):
            number = index + 1
            path = f"{out_dir}/page_{number + page_offset:03d}.{fmt}"
            with closing(doc.render(index, scale=dpi / 72)) as image:
                if fmt.lower() == "png":
                    image.save(path, compress_level=1)
                else:
                    image.save(path)
            if progress_callback:
                progress_callback(progress_start + int((number / total_pages) * progress_range))
        return total_pages


def read_subtitle_file(subtitle_file_path: str) -> str:
    """Read a subtitle file through the shared encoding rules with uniform newlines."""
    if not os.path.exists(subtitle_file_path):  # local-ok: subtitle file is uploaded to local disk before processing
        raise FileNotFoundError(f"Subtitle file not found: {subtitle_file_path}")

    with open(subtitle_file_path, "rb") as handle:
        data = handle.read()
    return decode_subtitle(data).replace("\r\n", "\n").replace("\r", "\n")


def upload_to_s3_or_raise(file_path: str, key: str, error_context: str) -> None:
    """Upload file to S3, raising HTTPException on failure."""
    s3 = S3Service()
    if not s3.upload_file(file_path, key):
        raise HTTPException(
            status_code=500,
            detail=f"Failed to upload {error_context} to object storage",
        )


def parse_similarity_threshold(raw: str | None) -> int:
    """Parse the optional ``similarity_threshold`` form field; omitted means the default."""
    if raw is None or not raw.strip():
        return DEFAULT_SIMILARITY_THRESHOLD
    try:
        value = int(raw)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="similarity_threshold must be an integer") from exc
    if value < 0:
        raise HTTPException(status_code=400, detail="similarity_threshold must not be negative")
    return value


def parse_selected_sources(
    raw_sources: str | None,
    *,
    allowed_sources: set[str],
    default_sources: list[str],
    empty_error: str,
) -> list[str]:
    """Parse and validate comma-separated source selections from form input."""
    if raw_sources is None:
        selected_sources = list(default_sources)
    else:
        selected_sources = []
        for source in raw_sources.split(","):
            normalized = source.strip().lower()
            if normalized and normalized not in selected_sources:
                selected_sources.append(normalized)

    invalid_sources = [source for source in selected_sources if source not in allowed_sources]
    if invalid_sources:
        raise HTTPException(status_code=400, detail=f"Invalid selected_sources: {', '.join(invalid_sources)}")

    if not selected_sources:
        raise HTTPException(status_code=400, detail=empty_error)

    return selected_sources


def resolve_task_folder_or_raise(username: str, task_folder: str) -> str:
    """Resolve task folder path, raising HTTPException on error."""
    try:
        resolved = resolve_user_task_folder(username, task_folder)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e

    if not UniversalFileHandler.has_any_files(resolved):
        raise HTTPException(status_code=404, detail=f"Task folder not found: {resolved}")
    return resolved


def count_pdf_pages(file_path: str) -> int:
    """Count the number of pages in a PDF file."""
    try:
        with open_pdf(file_path) as doc:
            return doc.page_count
    except (OSError, PdfError) as e:
        logger.warning(f"Failed to count pages in {file_path}: {e}")
        return 0


def check_negative_balance(clerk_user_id: str) -> None:
    """Reject a new parse request up front while the account balance is negative.

    Call this at the start of every parse endpoint (slides, recording, translation)
    so the request fails before any upload or task work. The gateway repeats the
    check before each model call, which covers work already in flight.

    Raises:
        HTTPException 402 if balance < 0
        HTTPException 401 if user not found
    """
    if settings.is_local_mode:
        return
    current_balance = TokenService().get_account_balance(clerk_user_id)
    if current_balance is None:
        raise HTTPException(status_code=401, detail="User not found")
    if current_balance >= 0:
        return
    raise HTTPException(
        status_code=402,
        detail={
            "type": "insufficient_balance",
            "code": "NEGATIVE_BALANCE",
            "message": f"Insufficient balance: {current_balance} tokens. Please top up.",
            "details": {
                "required": 0,
                "current": current_balance,
                "action_type": "parse",
            },
        },
    )


def slide_splitter(filename: str) -> tuple[int, str] | None:
    """Split slide image filenames to extract page number."""
    match = SLIDE_PATTERN.match(filename)
    return (int(match.group(1)), filename) if match else None


def frame_splitter(filename: str) -> tuple[int, str] | None:
    """Split frame image filenames to extract timestamp in seconds."""
    match = FRAME_PATTERN.match(filename)
    if match:
        total_seconds = int(match.group(1)) * 60 + int(match.group(2))
        return (total_seconds, filename)
    return None


def get_storage_info_from_tasks(*tasks) -> dict | None:
    """Extract storage info from completed tasks."""
    for t in tasks:
        if t and isinstance(t.result, dict):
            storage = t.result.get("storage")
            if storage and storage.get("prefix"):
                return storage
    return None


def download_artifacts_from_s3(storage_info: dict, dest_dir: str) -> None:
    """Download task artifacts from S3 to local directory.

    A partial copy would feed the paid note generation, so a failed listing or
    download raises StorageReadError. This machine's ``note_parts`` files stay: after
    a failed upload they are the only copy of a paid result.
    """
    s3_prefix = storage_info.get("prefix", "").rstrip("/")
    s3 = S3Service(bucket_name=storage_info.get("bucket"))

    logger.info(f"Downloading artifacts from {s3_prefix}/ to {dest_dir}")
    try:
        for obj in s3.list_files_strict(prefix=f"{s3_prefix}/"):
            key = obj.get("name") or ""
            if not key.startswith(s3_prefix):
                continue
            rel_path = key[len(s3_prefix) :].lstrip("/")
            if not rel_path:
                continue
            dest_path = os.path.join(dest_dir, rel_path)
            if rel_path.startswith("note_parts/") and os.path.isfile(dest_path):  # local-ok: this machine's copy
                continue
            os.makedirs(os.path.dirname(dest_path), exist_ok=True)
            if not s3.download_file(key, dest_path, strict=True):
                raise FileNotFoundError(key)
    except Exception as exc:
        logger.error("Could not download artifacts from %s: %s", s3_prefix, exc)
        raise StorageReadError("Could not read the processed materials; try again later") from exc


def needs_s3_download(task_folder: str) -> bool:
    """Check if task folder needs artifacts downloaded from S3."""
    if not UniversalFileHandler.has_any_files(task_folder, strict=True):
        return True
    slides_json = os.path.join(task_folder, "slides_img", "all_pages.json")
    frames_json = os.path.join(task_folder, "frames", "all_pages.json")
    transcription = UniversalFileHandler.list_files(task_folder, "transcription.*", strict=True)
    has_transcription = any(UniversalFileHandler.ensure_file(path, strict=True) for path in transcription)
    return not (
        UniversalFileHandler.ensure_file(slides_json, strict=True)
        and UniversalFileHandler.ensure_file(frames_json, strict=True)
        and has_transcription
    )


def read_picture_info_from_folder(folder: str) -> tuple[str | None, str | None]:
    """Read slides and frames picture info from task folder."""
    from app.note_generation.generate_note import read_all_pages_json

    slides_json = os.path.join(folder, "slides_img", "all_pages.json")
    slides_result = read_all_pages_json(slides_json)
    picture_info = slides_result[0] if slides_result and slides_result[0] else None

    frames_json = os.path.join(folder, "frames", "all_pages.json")
    frames_result = read_all_pages_json(frames_json)
    frames_info = frames_result[0] if frames_result and frames_result[0] else None

    return picture_info, frames_info
