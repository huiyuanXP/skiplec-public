"""
Picture description generation for image folders.

Runs LLM analysis via PictureProcessingAgent. Frame and slide dedup compute the
selected image lists that callers pass to the description stage.
"""

import json
import os
from collections.abc import Callable
from functools import partial
from typing import TYPE_CHECKING, Any

from app.document_parsing.description_carryover import has_slide_description
from app.document_parsing.task_service import task_manager
from app.gateway.billing import CallAttribution
from app.kernel.artifact_legacy import record_frame_files, record_frame_lists
from app.kernel.artifacts import Artifact, best_effort_record
from app.kernel.pending_outputs import Output, register_outputs
from app.kernel.projection_locks import folder_projection_lock, paid_stage_lock
from app.llm.gpt_handler import gpt_handler
from app.media_processing.image_comparator import filter_similar_images, is_image_file
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.task_folders import DRAFT_DIR, note_folder

if TYPE_CHECKING:
    from app.document_parsing.task_service import TaskManager

logger = get_logger(__name__)


def _task_folder_for_image_folder(image_folder: str) -> str:
    normalized = os.path.abspath(image_folder)
    if os.path.basename(normalized.rstrip(os.sep)) in {"frames", "slides_img"}:
        return os.path.dirname(normalized)
    return normalized


def generate_picture_descriptions_for_folder(
    image_folder: str,
    splitter: Callable[[str], tuple[int, str] | None],
    model: str,
    provider: str,
    task_id: str,
    clerk_user_id: str,
    task_mgr: "TaskManager | None" = None,
    username: str | None = None,
    progress_start: int = 30,
    progress_end: int = 85,
    should_cancel: Callable[[], bool] | None = None,
    selected_files: list[str] | None = None,
    page_key_transform: Callable[[str], str] | None = None,
    describe_keys: set[str] | None = None,
) -> tuple[str, int, list[dict[str, str]], Artifact | None]:
    """Run LLM analysis on the folder's selected images.

    Resolves the task owner's LLM config, creates a PictureProcessingAgent,
    and processes the folder.

    Args:
        image_folder: Path to the image folder.
        splitter: Filename splitter function for ordering images.
        model: LLM model name.
        provider: Endpoint id for picture descriptions.
        task_id: Current task identifier.
        clerk_user_id: Owner of the task, used to resolve the endpoint.
        task_mgr: Optional TaskManager instance (defaults to the global singleton).
        username: Optional storage username retained for caller compatibility.
        progress_start: Progress bar start value (default 30%).
        progress_end: Progress bar end value (default 85%).
        should_cancel: Polled between images; when true, queued images are cancelled.
        selected_files: Optional selected image basenames/stems; None describes every image.
        page_key_transform: Optional mapping applied to page keys written to
            all_pages.json and returned by the agent.
        describe_keys: Page keys the model may be called for; other images contribute only
            their checkpoint (image retry). None describes every image without one.

    Returns:
        Tuple of (output_directory_path, total_tokens_consumed, failed_images, page_analysis_artifact).
        failed_images is a list of dicts with 'filename', 'error', 'page_key'.
        page_analysis_artifact is the registered head, or None when registration was best-effort failed.
    """
    from app.note_generation.picture_agent import PictureProcessingAgent

    effective_task_mgr = task_mgr or task_manager

    if not UniversalFileHandler.has_any_files(image_folder, strict=True):
        logger.error(f"No files found in directory (local or S3): {image_folder}")
        raise ValueError(f"No files found in directory: {image_folder}")

    provider_config = gpt_handler.get_endpoint_config(clerk_user_id, provider, model)

    normalized = os.path.normpath(os.path.abspath(image_folder))
    task_folder = _task_folder_for_image_folder(image_folder)
    lock_folder = note_folder(task_folder)
    checkpoint_dir = (
        os.path.join(lock_folder, DRAFT_DIR, os.path.basename(normalized)) if lock_folder != task_folder else None
    )
    # The folder name identifies the source for both the artifact kind and the usage purpose.
    is_slides = os.path.basename(normalized) == "slides_img"
    kind = "slides.page_analysis" if is_slides else "recording.page_analysis"
    agent = PictureProcessingAgent(
        model_name=model,
        clerk_user_id=clerk_user_id,
        provider=provider_config.endpoint_id,
        task_id=task_id,
        task_manager=effective_task_mgr,
        attribution=CallAttribution("slides_parse" if is_slides else "recording_parse", task_id=task_id),
    )
    if should_cancel is not None:
        agent.should_cancel = should_cancel
    page_analysis: Artifact | None = None

    def register_page_analysis() -> None:
        nonlocal page_analysis
        page_analysis = _register_page_analysis(image_folder)

    with paid_stage_lock(kind, lock_folder, should_stop=should_cancel):
        _results, total_tokens, failed_images = agent.process_folder(
            image_folder,
            splitter=splitter,
            selected_files=selected_files,
            progress_start=progress_start,
            progress_end=progress_end,
            commit_lock=lambda: folder_projection_lock(kind, task_folder),
            after_overall_saved=register_page_analysis,
            page_key_transform=page_key_transform,
            describe_keys=describe_keys,
            checkpoint_dir=checkpoint_dir,
        )

    return image_folder, total_tokens, failed_images, page_analysis


def _register_page_analysis(image_folder: str) -> Artifact | None:
    json_path = os.path.join(image_folder, "all_pages.json")
    content = UniversalFileHandler.read_stored(json_path)
    if content is None:
        raise StorageReadError("Could not read all_pages.json for page analysis registration")
    try:
        payload = json.loads(content)
    except json.JSONDecodeError as exc:
        raise ValueError("Could not parse all_pages.json for page analysis registration") from exc
    if not isinstance(payload, dict):
        raise ValueError("Expected a JSON object in all_pages.json")
    task_folder = _task_folder_for_image_folder(image_folder)
    if os.path.basename(os.path.normpath(image_folder)) == "slides_img":
        return record_slide_page_analysis(task_folder, payload)
    return record_recording_page_analysis(task_folder, payload)


def _record_analysis(
    task_folder: str,
    payload: dict[str, Any],
    *,
    source: str,
    image_kind: str,
    group_id: str | None = None,
    images: dict[str, str] | None = None,
) -> Artifact | None:
    # Stepwise commits register image heads after the swap, so capture the copied bytes' hashes.
    inputs = ((f"source.{source}", "*"),)
    return register_outputs(
        task_folder,
        Output(
            f"{source}.page_analysis",
            "all_pages",
            payload,
            producer=f"recipe:{source}",
            inputs=((image_kind, "*"), *inputs) if images is None else inputs,
            extra_inputs=tuple(
                {"kind": image_kind, "key": key, "sha256": sha} for key, sha in sorted((images or {}).items())
            ),
            group_id=group_id,
            stepwise_regeneration=images is not None,
        ),
    )[0]


record_slide_page_analysis = partial(_record_analysis, source="slides", image_kind="slides.pages")
record_recording_page_analysis = partial(_record_analysis, source="recording", image_kind="recording.frame")


def _select_unique_images(
    image_folder: str,
    threshold: int,
    task_id: str,
) -> tuple[list[str], list[str], list[str]]:
    """Download the folder's images, run perceptual-hash dedup, and aggregate hash-failure warnings."""
    # The folder also holds the description checkpoints, which a rerun resumes from.
    all_frames = sorted(
        path for path in UniversalFileHandler.list_files(image_folder, strict=True) if is_image_file(path)
    )
    if not all_frames:
        logger.warning(f"[TASK {task_id}] No frames found in {image_folder}, skipping filter")
        return [], [], []

    os.makedirs(image_folder, exist_ok=True)  # local-ok: ensure local dir exists for S3 downloads
    for frame_path in all_frames:
        UniversalFileHandler.ensure_file(frame_path)

    logger.info(
        f"[TASK {task_id}] Filtering similar images in {image_folder} "
        f"with threshold {threshold} ({len(all_frames)} frames)"
    )
    result = filter_similar_images(image_folder, threshold=threshold)
    warnings: list[str] = []
    if result.failures:
        warnings.append(
            f"frame dedup: {len(result.failures)}/{len(all_frames)} images could not be hashed and were kept "
            f"({_summarize(result.failures)})"
        )
    return all_frames, list(result.keep), warnings


def _upload_kept_images(image_folder: str, keep: list[str], warnings: list[str]) -> None:
    # Re-upload kept files to S3 (ensures S3 has them for checkpoint)
    upload_failures: list[tuple[str, str]] = []
    for image_name in keep:
        try:
            UniversalFileHandler.upload_file(os.path.join(image_folder, image_name))
        except Exception as e:
            upload_failures.append((image_name, f"{type(e).__name__}: {e}"))
    if upload_failures:
        warnings.append(
            f"frame dedup: {len(upload_failures)} kept images could not be re-uploaded ({_summarize(upload_failures)})"
        )


def _log_dedup_summary(
    task_id: str,
    all_frames: list[str],
    keep: list[str],
    unselected_failures: int,
    warnings: list[str],
) -> None:
    logger.info(
        f"[TASK {task_id}] Kept {len(keep)}/{len(all_frames)} unique images, "
        f"removed {len(all_frames) - len(keep) - unselected_failures} duplicates"
    )
    for warning in warnings:
        logger.warning(f"[TASK {task_id}] {warning}")


def dedup_frames(
    frame_dir: str,
    threshold: int,
    task_id: str = "",
    *,
    strict_record: bool = False,
) -> tuple[Artifact | None, list[str], list[str]]:
    """Compute the selected frames for a recording, keep every frame file, and register the selection.

    An image that cannot be hashed is kept and reported. The returned selected artifact is
    None when best-effort registration fails. Warnings go to the task result and
    RunManifest.warnings.
    """
    all_frames, keep, warnings = _select_unique_images(frame_dir, threshold, task_id)
    if not all_frames:
        return None, [], []
    task_folder = _task_folder_for_image_folder(frame_dir)
    selected_names = list(keep)
    params_hash = f"similarity_threshold:{threshold}"

    def record_lists() -> tuple[Artifact | None, Artifact | None]:
        return record_frame_lists(
            task_folder,
            selected_frames=selected_names,
            producer="recipe:recording",
            params_hash=params_hash,
        )

    def record_files() -> list[Artifact]:
        return record_frame_files(
            task_folder,
            all_frames,
            selected_names=selected_names,
            producer="recipe:recording",
        )

    selected_artifact: Artifact | None
    if strict_record:
        selected_artifact = record_lists()[1]
        record_files()
    else:
        recorded = best_effort_record("recording.frames", record_lists, task_folder=task_folder)
        selected_artifact = recorded[1] if recorded is not None else None
        best_effort_record("recording.frame", record_files, task_folder=task_folder)
    _upload_kept_images(frame_dir, keep, warnings)
    _log_dedup_summary(task_id, all_frames, keep, 0, warnings)
    return selected_artifact, selected_names, warnings


def dedup_slides(
    image_folder: str,
    threshold: int,
    task_id: str = "",
) -> tuple[list[str], list[str]]:
    """Compute selected slide pages, delete duplicate page files, and re-upload kept pages."""
    all_frames, keep, warnings = _select_unique_images(image_folder, threshold, task_id)
    if not all_frames:
        return [], []
    # Preserve paid pages after pHash selection so the comparison for the next new page stays the same.
    selected = set(keep)
    keep = []
    remove_failures: list[tuple[str, str]] = []
    for frame_path in all_frames:
        basename = os.path.basename(frame_path)
        if basename in selected or has_slide_description(frame_path):
            keep.append(basename)
            continue
        try:
            UniversalFileHandler.remove(os.path.join(image_folder, basename))
        except Exception as e:
            remove_failures.append((basename, f"{type(e).__name__}: {e}"))
    if remove_failures:
        warnings.append(
            f"frame dedup: {len(remove_failures)} duplicate images could not be removed ({_summarize(remove_failures)})"
        )
    _upload_kept_images(image_folder, keep, warnings)
    _log_dedup_summary(task_id, all_frames, keep, len(remove_failures), warnings)
    return list(keep), warnings


def _summarize(failures: list[tuple[str, str]], limit: int = 5) -> str:
    shown = "; ".join(f"{name}: {reason}" for name, reason in failures[:limit])
    return shown if len(failures) <= limit else f"{shown}; +{len(failures) - limit} more"
