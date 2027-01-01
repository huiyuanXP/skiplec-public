"""Retry failed slide and recording image descriptions on the original job."""

import json
import os
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel

from app.document_parsing.helpers import frame_splitter, slide_splitter, validate_user_model_access
from app.document_parsing.image_descriptions import Selection, image_options, image_progress
from app.document_parsing.job_operations import JobRequest, _resolve_job
from app.document_parsing.task_service import API_PROCESS_BACKEND, TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import ScreenshotSpec, SlidesSpec
from app.gateway.capabilities import Capability
from app.kernel.operations import OperationCall, operation
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.shared.path_helper import UniversalFileHandler


class RetryImages(JobRequest):
    image_keys: list[str]
    model: str
    provider: str = ""


class ImageRetryResult(BaseModel):
    message: str
    failed_images: list[dict[str, Any]]
    retried_count: int


def _retry_selected_frames(task_folder: str, image_folder: str, image_keys: list[str], file_handler) -> list[str]:
    """Selected frame names for a retry: recorded selection, else all_pages keys plus failed keys."""
    try:
        from app.kernel.artifacts import read_json_artifact

        loaded = read_json_artifact(task_folder, "recording.frames", "selected")
    except Exception:
        loaded = None
    if loaded is not None and isinstance(loaded[1], dict):
        selected = [str(name) for name in loaded[1].get("frames", []) if isinstance(name, str)]
        if selected:
            return selected
    keys = {str(key) for key in image_keys}
    try:
        content = file_handler.read_current_file(os.path.join(image_folder, "all_pages.json"))
        payload = json.loads(content) if content else None
    except (UnicodeDecodeError, json.JSONDecodeError):
        payload = None
    if isinstance(payload, dict):
        keys.update(str(key) for key in payload)
    return sorted(keys)


@operation(
    "job.retry_images",
    description=(
        "Retry only images listed as failed on a completed job. "
        "Use page_key values from job.get's result.failed_images as image_keys."
    ),
    input=RetryImages,
    output=ImageRetryResult,
    scope="sources:write",
    side_effect="write",
    idempotent=False,
    undo="none",
    mode="sync",
    resolve=_resolve_job,
)
def retry_images(request: RetryImages, call: OperationCall) -> ImageRetryResult:
    task = call.target
    current_user = call.caller.user
    task_id = request.job_id
    image_keys = request.image_keys
    model = request.model
    if task.status != TaskStatus.COMPLETED:
        raise HTTPException(status_code=400, detail="Only completed tasks with partial failures can retry images")

    result = task.result if isinstance(task.result, dict) else {}
    failed_images = result.get("failed_images", [])
    if not failed_images:
        raise HTTPException(status_code=400, detail="No failed images to retry")

    failed_keys = {img["page_key"] for img in failed_images}
    invalid_keys = [k for k in image_keys if k not in failed_keys]
    if invalid_keys:
        raise HTTPException(status_code=400, detail=f"Image keys not in failed list: {invalid_keys}")

    slides = task.type in (TaskType.SLIDES, TaskType.SLIDES_AND_RECORDING)
    # The image retry always runs the description model, so the dispatch gate applies.
    provider = resolve_endpoint_for_dispatch(
        current_user.clerk_user_id, request.provider, model, needs=Capability.VISION
    )
    validate_user_model_access(
        current_user.effective_role,
        model,
        "slide_parsing" if slides else "lecture_parsing",
        provider,
    )

    image_folder = result.get("image_folder") or result.get("frame_dir")
    if not image_folder:
        raise HTTPException(status_code=400, detail="Cannot determine image folder from task result")

    keys = frozenset(image_keys)
    task_folder = os.path.dirname(os.path.abspath(image_folder))
    if slides:
        from app.document_parsing.helpers import count_pdf_pages
        from app.document_parsing.slides_processor import _slides_page_key_transform
        from app.document_parsing.slides_recipe import SlidesInputs, run_slides

        original_filenames = result.get("original_filenames") or result.get("files") or []
        if not original_filenames and task.original_filename:
            original_filenames = [name.strip() for name in task.original_filename.split(",") if name.strip()]
        original_filenames = [str(name) for name in original_filenames]
        inputs = result.get("inputs")
        file_keys = None
        if isinstance(inputs, dict):
            file_keys = inputs.get("keys")
        if not file_keys:
            raise HTTPException(status_code=400, detail="Cannot retry images: original slide files not found")
        stored_names = [Path(str(key)).name for key in file_keys]
        if len(stored_names) != len(original_filenames):
            raise HTTPException(
                status_code=400,
                detail="Cannot retry images: slide input files do not match task result",
            )
        file_paths = [os.path.join(task_folder, name) for name in stored_names]
        for original_name, file_path in zip(original_filenames, file_paths, strict=True):
            if not original_name.lower().endswith(".pdf"):
                continue
            if not UniversalFileHandler.ensure_file(file_path, strict=True):
                raise HTTPException(
                    status_code=400,
                    detail=f"Cannot retry images: source PDF is not available: {original_name}",
                )
            if count_pdf_pages(file_path) <= 0:
                raise HTTPException(
                    status_code=400,
                    detail=f"Cannot retry images: source PDF could not be read: {original_name}",
                )
        page_key_transform = _slides_page_key_transform(original_filenames, file_paths, strict=True)
        try:
            for page_key in image_keys:
                page_key_transform(page_key)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=f"Cannot retry images: {exc}") from exc

        selection = Selection(image_folder, slide_splitter, page_key=page_key_transform, describe_keys=keys)
        run = partial(run_slides, SlidesInputs(task_folder, file_paths, original_filenames, SlidesSpec(), strict=True))
    else:
        from app.document_parsing.recording_recipes import RecordingInputs, run_screenshots

        names = _retry_selected_frames(task_folder, image_folder, image_keys, UniversalFileHandler)
        selection = Selection(image_folder, frame_splitter, names, describe_keys=keys)
        run = partial(run_screenshots, RecordingInputs(os.path.join(task_folder, "recording"), ScreenshotSpec()))

    # Each model call is billed, so one request claims the task and any concurrent one gets 409. PROCESSING
    # makes the progress visible; the work runs inside this request, so it is recorded as API-process work,
    # and the task returns to COMPLETED if the retry cannot run.
    if not task_manager.transition_task(
        task_id,
        TaskStatus.COMPLETED,
        TaskStatus.PROCESSING,
        progress=30,
        result={"execution": {"backend": API_PROCESS_BACKEND}},
    ):
        raise HTTPException(status_code=409, detail="This task is already being retried")
    try:
        # Another retry may have finished during the checks above, so the failure list is read under the claim.
        claimed = task_manager.get_task(task_id, strict=True)
        if claimed is None:
            raise HTTPException(status_code=404, detail="Task not found")
        result = claimed.result if isinstance(claimed.result, dict) else {}
        failed_images = result.get("failed_images", [])
        options = image_options(
            model=model,
            provider=provider,
            task_id=task_id,
            clerk_user_id=current_user.clerk_user_id,
            on_progress=image_progress(
                30,
                85,
                lambda percent: task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=percent),
            ),
        )
        new_failed = run(options, given={"select": selection}).failed_images
    except Exception as e:
        task_manager.reopen_task(task_id, status=TaskStatus.COMPLETED, progress=100)
        if isinstance(e, RuntimeError):
            raise HTTPException(status_code=500, detail=str(e)) from e
        raise

    remaining_failed = [img for img in failed_images if img["page_key"] not in image_keys]
    updated_failed = remaining_failed + new_failed

    # Stored results are merged key by key, so an emptied failure list is written as [] to replace the old one.
    task_manager.update_task_status(
        task_id, TaskStatus.COMPLETED, progress=100, result={**result, "failed_images": updated_failed}
    )

    retried_count = len(image_keys) - len(new_failed)
    return ImageRetryResult(
        message=f"Retried {len(image_keys)} images: {retried_count} succeeded, {len(new_failed)} still failed",
        failed_images=updated_failed,
        retried_count=retried_count,
    )
