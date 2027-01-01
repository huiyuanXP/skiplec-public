"""Select distinct slides and frames and register frame and page analysis artifacts."""

import os
from functools import partial
from typing import Any

from app.document_parsing.description_carryover import has_slide_description
from app.kernel.artifact_legacy import record_frame_files, record_frame_lists
from app.kernel.artifacts import Artifact, best_effort_record
from app.kernel.pending_outputs import Output, register_outputs
from app.media_processing.image_comparator import filter_similar_images, is_image_file
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)


def _task_folder_for_image_folder(image_folder: str) -> str:
    normalized = os.path.abspath(image_folder)
    if os.path.basename(normalized.rstrip(os.sep)) in {"frames", "slides_img"}:
        return os.path.dirname(normalized)
    return normalized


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
