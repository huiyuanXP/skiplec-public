"""
Slides processing background task.

Handles conversion of PDF slides to images and sidenote generation.
"""

import asyncio
import hashlib
import os
import shutil
import tempfile
from collections.abc import Callable

from app.core.errors import capture_error
from app.document_parsing.description_carryover import (
    SLIDES_RENDER_DPI,
    align_slide_descriptions,
    carry_slide_descriptions,
    clear_previous_decks,
    verified_slide_page_count,
)
from app.document_parsing.helpers import (
    count_pdf_pages,
    pdf_to_images,
    slide_splitter,
)
from app.document_parsing.sidenote_handler import dedup_slides, generate_picture_descriptions_for_folder
from app.document_parsing.task_service import TaskManager, TaskStatus
from app.kernel.artifact_legacy import record_slide_pages
from app.kernel.artifacts import Artifact, best_effort_record
from app.media_processing.image_comparator import DEFAULT_SIMILARITY_THRESHOLD
from app.shared.logger import get_logger
from app.shared.path_helper import StorageWriteError, UniversalFileHandler
from app.shared.pdf import RENDERER
from app.shared.stage_inputs import (
    clear_stage_marker,
    file_sha256,
    input_sha256,
    mark_stage_current,
    stage_is_current,
)
from app.shared.task_folders import MEDIA_STAGING_PREFIX

logger = get_logger(__name__)


def _build_hash_page_mappings(original_filenames: list[str], file_paths: list[str]) -> dict[str, str]:
    """Build page key mappings from global page index to {hash}_{local_page}.

    Example:
      page_001 -> {hash_of_pdf1}_001
      page_010 -> {hash_of_pdf3}_002
    """
    mappings: dict[str, str] = {}
    global_page_offset = 0
    multiple = sum(name.lower().endswith(".pdf") for name in original_filenames) > 1

    for file_path, original_name in zip(file_paths, original_filenames, strict=False):
        if not original_name.lower().endswith(".pdf"):
            continue

        hash_id = hashlib.sha256(original_name.encode("utf-8")).hexdigest()[:8]
        try:
            page_count = count_pdf_pages(file_path)
        except Exception as e:
            logger.warning(f"[SLIDES HASH] Failed to count pages for {original_name}: {e}")
            page_count = 0

        if not page_count and multiple:
            page_count = verified_slide_page_count(file_path)
            if not page_count:
                raise ValueError(
                    f"Cannot determine the page count of '{original_name}'. "
                    "Check the PDF and retry to keep slide references accurate."
                )
        for local_page in range(1, page_count + 1):
            global_page = global_page_offset + local_page
            mappings[f"page_{global_page:03d}"] = f"{hash_id}_{local_page:03d}"

        global_page_offset += page_count

    return mappings


def _slides_page_key_transform(
    original_filenames: list[str], file_paths: list[str], *, strict: bool = False
) -> Callable[[str], str]:
    """Map page_NNN image keys to the PDF-hash keys used by citations and all_pages.json."""
    pdf_name = next((name for name in original_filenames if name.lower().endswith(".pdf")), None)
    if pdf_name is None:
        return lambda key: key
    page_mappings = _build_hash_page_mappings(original_filenames, file_paths)
    hash_id = hashlib.sha256(pdf_name.encode("utf-8")).hexdigest()[:8]

    def transform(key: str) -> str:
        if not key.startswith("page_"):
            return key
        mapped = page_mappings.get(key)
        if mapped is not None:
            return mapped
        if strict:
            raise ValueError(f"Cannot map slide page key {key}: no readable PDF page mapping")
        return f"{hash_id}_{key[len('page_') :]}"

    return transform


def render_slide_pages(
    base_dir: str,
    file_paths: list[str],
    *,
    progress: Callable[[int], None] | None = None,
    strict_record: bool = False,
) -> tuple[list[Artifact], bool]:
    """Render the PDFs into current page images, or reuse current pages, and register slides.pages."""
    image_folder = os.path.join(base_dir, "slides_img")
    marker_path = os.path.join(image_folder, "pages.input.json")
    existing_images = UniversalFileHandler.list_files(image_folder, "page_*.png", strict=True)
    input_sha = (
        input_sha256(pdfs=[file_sha256(path) for path in file_paths], dpi=SLIDES_RENDER_DPI) if file_paths else ""
    )
    images_restored = bool(existing_images) and (not file_paths or stage_is_current(marker_path, input_sha))

    if images_restored:
        logger.info(f"[CHECKPOINT] Found {len(existing_images)} existing slide images, verifying availability")
        for img_path in existing_images:
            if not UniversalFileHandler.ensure_file(img_path):
                logger.warning(f"[CHECKPOINT] Image not available: {img_path}, will re-convert PDFs")
                images_restored = False
                break
        if images_restored:
            logger.info(f"[CHECKPOINT] Restored {len(existing_images)} slide images, skipping PDF conversion")

    if not images_restored and file_paths:
        _render_slide_pages_to_staging(base_dir, image_folder, marker_path, file_paths, input_sha, progress)

    if progress is not None:
        progress(30)

    def record() -> list[Artifact]:
        return record_slide_pages(base_dir)

    if strict_record:
        artifacts = record()
    else:
        artifacts = best_effort_record("slides.pages", record, task_folder=base_dir) or []
    return artifacts, images_restored


def _render_slide_pages_to_staging(
    base_dir: str,
    image_folder: str,
    marker_path: str,
    file_paths: list[str],
    input_sha: str,
    progress: Callable[[int], None] | None,
) -> None:
    """Render every PDF into a hidden sibling directory, then publish all pages at once."""
    os.makedirs(base_dir, exist_ok=True)
    staging_dir = tempfile.mkdtemp(prefix=f"{MEDIA_STAGING_PREFIX}slides-", dir=base_dir)
    try:
        total_pages_offset = 0
        num_files = len(file_paths)
        for file_idx, file_path in enumerate(file_paths):
            file_progress_start = 5 + int((file_idx / num_files) * 25)
            file_progress_end = 5 + int(((file_idx + 1) / num_files) * 25)
            total_pages_offset += pdf_to_images(
                file_path,
                out_dir=staging_dir,
                dpi=SLIDES_RENDER_DPI,
                fmt="png",
                page_offset=total_pages_offset,
                progress_callback=progress,
                progress_start=file_progress_start,
                progress_end=file_progress_end,
            )
        staged = sorted(
            os.path.join(staging_dir, name)
            for name in os.listdir(staging_dir)  # local-ok: private rendering directory
            if name.startswith("page_") and name.endswith(".png")
        )
        old_images = UniversalFileHandler.list_files(image_folder, "page_*.png", strict=True)
        new_names = {os.path.basename(path) for path in staged}
        carry_slide_descriptions(base_dir, file_paths)
        align_slide_descriptions(base_dir, staged, file_paths, input_sha)
        clear_stage_marker(marker_path)
        os.makedirs(image_folder, exist_ok=True)
        placed: list[str] = []
        for staged_path in staged:
            page_path = os.path.join(image_folder, os.path.basename(staged_path))
            os.replace(staged_path, page_path)
            placed.append(page_path)
        for page_path in placed:
            if not UniversalFileHandler.upload_file(page_path, content_type="image/png"):
                raise StorageWriteError(f"Could not save {os.path.basename(page_path)}; try again later")
        for old_path in old_images:
            if os.path.basename(old_path) not in new_names:
                if not UniversalFileHandler.remove(old_path, strict=True):
                    raise StorageWriteError(f"Could not remove {os.path.basename(old_path)}; try again later")
        clear_previous_decks(image_folder)
        mark_stage_current(marker_path, input_sha, renderer=RENDERER)
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


async def process_slides_task(
    task_id: str,
    file_paths: list[str],
    model: str,
    original_filenames: list[str],
    task_manager: TaskManager,
    similarity_threshold: int | None = DEFAULT_SIMILARITY_THRESHOLD,
    username: str | None = None,
    provider: str = "",
    defer_completion: bool = False,
    stop_after_cpu: bool = False,
    base_dir: str | None = None,
):
    """Background task for processing multiple slides files.

    Progress distribution:
    - 0-5%: Initialization
    - 5-30%: PDF to images conversion (per page)   ← "CPU phase"
    - 30-85%: Sidenote generation (per image, handled by picture_agent)  ← "IO phase"
    - 85-95%: Finalization
    - 95-100%: Complete

    Args:
        defer_completion: If True, do not set COMPLETED status (caller will handle it after S3 upload).
        stop_after_cpu: If True, return early after the CPU phase (PDF -> PNG conversion) completes.
            Used by the two-stage Lambda pipeline where a lightweight I/O Lambda will pick up
            processing via the checkpoint system and run the LLM work separately.
    """
    try:
        # A redelivered message would pay for the failed images again; only the user retries those.
        task = task_manager.get_task(task_id, strict=True)
        if task is None:
            raise ValueError(f"Task not found: {task_id}")
        if task.status == TaskStatus.COMPLETED:
            logger.info(f"[TASK {task_id}] Slides already completed, nothing to process")
            return

        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=5, current_step="initializing")
        logger.info(
            f"[TASK {task_id}] Processing {len(file_paths)} slides files | Model: {model} | Provider: {provider}"
        )

        if base_dir is None:
            if not file_paths:
                raise ValueError("Slides task has no PDF inputs and no work directory")
            base_dir = os.path.dirname(file_paths[0])
        image_folder = os.path.join(base_dir, "slides_img")

        def report_progress(value: int) -> None:
            task_manager.update_task_status(
                task_id, TaskStatus.PROCESSING, progress=value, current_step="converting_pdf"
            )

        render_slide_pages(base_dir, file_paths, progress=report_progress)

        # CPU phase done. For the two-stage Lambda pipeline, exit here so the I/O
        # Lambda can pick up the work via the checkpoint system above. All PNGs have
        # been uploaded to S3 by pdf_to_images + UniversalFileHandler; the I/O Lambda
        # will re-enter this function, the checkpoint check at the top will flip
        # images_restored=True, and execution will fall through directly to the
        # sidenote/LLM phase below without re-running PDF conversion.
        if stop_after_cpu:
            logger.info(
                f"[TASK {task_id}] CPU phase (slides) complete — stop_after_cpu=True, "
                f"returning for I/O lambda to continue"
            )
            task_manager.update_task_status(
                task_id,
                TaskStatus.PROCESSING,
                progress=30,
                current_step="cpu_done_awaiting_io",
            )
            return

        # Generate sidenotes with progress range 30-85%.
        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=30, current_step="analyzing_slides")

        selected_files: list[str] | None = None
        slides_warnings: list[str] = []
        if similarity_threshold is not None:
            selected_files, slides_warnings = dedup_slides(image_folder, similarity_threshold, task_id)

        _image_folder, slides_total_tokens, slides_failed_images, _artifact = generate_picture_descriptions_for_folder(
            image_folder=image_folder,
            splitter=slide_splitter,
            model=model,
            provider=provider,
            task_id=task_id,
            clerk_user_id=task.clerk_user_id,
            task_mgr=task_manager,
            username=username,
            selected_files=selected_files,
            progress_start=30,
            progress_end=85,
            should_cancel=lambda: task_manager.should_stop(task_id),
            page_key_transform=_slides_page_key_transform(original_filenames, file_paths),
        )
        # Sidenote generation ends at ~85%
        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=85)

        task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=95, current_step="finalizing")

        result = {
            "message": f"Slides files '{', '.join(original_filenames)}' parsed successfully",
            "model": model,
            "files": original_filenames,
            "original_filenames": original_filenames,
            "status": "parsed",
            "image_folder": image_folder,
            "total_tokens": slides_total_tokens,
            # Stored results are merged key by key, so only an empty list replaces an earlier run's failures.
            "failed_images": slides_failed_images,
        }
        if slides_warnings:
            result["warnings"] = slides_warnings
        if defer_completion:
            # Store result but keep PROCESSING status; caller will set COMPLETED after S3 upload
            task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=99, result=result)
            logger.info(f"[TASK {task_id}] Slides processing done, deferring COMPLETED status for S3 upload")
        else:
            task_manager.update_task_status(task_id, TaskStatus.COMPLETED, progress=100, result=result)

    except asyncio.CancelledError:
        task_manager.update_task_status(task_id, TaskStatus.CANCELLED)
    except Exception as e:
        logger.error(f"Slides task {task_id} failed: {e}", exc_info=True)
        capture_error(e, context="slides-processor")
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=str(e))
